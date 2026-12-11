import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";

type Command = { child: ChildProcess; exited: Promise<number | null>; output: () => string };

export class TestHost {
  private enrollment: Command | undefined;
  private service: Command | undefined;

  private constructor(
    readonly directory: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  static async create(realCodex: boolean): Promise<TestHost> {
    const directory = await mkdtemp(join(tmpdir(), "carniceria-e2e-host-"));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, CARNICERIA_DAEMON_DATA_DIR: directory };
      if (!realCodex) {
        const bin = join(directory, "bin");
        await mkdir(bin);
        await symlink(resolve("src/test-utils/fake-codex.mjs"), join(bin, "codex"));
        env["PATH"] = `${bin}${delimiter}${process.env["PATH"] ?? ""}`;
        env["CARNICERIA_TEST_CODEX_AFTER_FINISH_MS"] = "2000";
      }
      return new TestHost(directory, env);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async beginEnrollment(origin: string): Promise<URL> {
    const enrollment = this.command("enroll", origin);
    this.enrollment = enrollment;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const link = /^Approve enrollment at (\S+)$/mu.exec(enrollment.output())?.[1];
      if (link !== undefined) return new URL(link);
      if (enrollment.child.exitCode !== null) break;
      await setTimeout(100);
    }
    throw new Error(`Daemon enrollment did not reach browser approval. ${enrollment.output()}`);
  }

  async completeEnrollment(): Promise<string> {
    const enrollment = this.enrollment;
    if (enrollment === undefined) throw new Error("Daemon enrollment has not started");
    if ((await enrollment.exited) !== 0) {
      throw new Error(`Daemon enrollment failed. ${enrollment.output()}`);
    }
    const identity = z
      .object({ daemonId: z.uuid() })
      .parse(JSON.parse(await readFile(join(this.directory, "identity.json"), "utf8")));
    return identity.daemonId;
  }

  start(): void {
    if (this.service !== undefined && this.service.child.exitCode === null) {
      throw new Error("Daemon process is already running");
    }
    this.service = this.command("run");
  }

  async stopService(): Promise<void> {
    await stopCommand(this.service);
    this.service = undefined;
  }

  async expectRevoked(): Promise<void> {
    const service = this.service;
    if (service === undefined) throw new Error("Daemon process has not started");
    if (
      (await service.exited) !== 1 ||
      !service.output().includes("enrollment no longer authorizes this host")
    ) {
      throw new Error(`Daemon did not report revocation. ${service.output()}`);
    }
  }

  async stop(): Promise<void> {
    await Promise.all([stopCommand(this.enrollment), this.stopService()]);
    await rm(this.directory, { recursive: true, force: true });
  }

  private command(...args: string[]): Command {
    const child = spawn(process.execPath, ["bin/carniceria-daemon.js", ...args], {
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolveExit) => {
      child.once("error", () => resolveExit(null));
      child.once("close", resolveExit);
    });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    return { child, exited, output: () => output };
  }
}

async function stopCommand(command: Command | undefined): Promise<void> {
  if (command === undefined || command.child.exitCode !== null) return;
  command.child.kill("SIGTERM");
  await Promise.race([command.exited, setTimeout(3_000, undefined, { ref: false })]);
  if (command.child.exitCode === null) command.child.kill("SIGKILL");
  await command.exited;
}
