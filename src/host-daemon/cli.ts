import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { runHostConnection } from "./connection.js";
import { HostRunner } from "./runner.js";
import { HostState } from "./state.js";
import { prepareLegacyImport, verifyLegacyCodexSessions } from "./legacy-import.js";

const daemonIdentity = z.object({
  daemonId: z.uuid(),
  credential: z.string().min(32),
  origin: z.url(),
  webSocketUrl: z.url(),
});
const deviceAuthorization = z.object({
  deviceCode: z.string(),
  verificationUriComplete: z.url(),
  interval: z.number().positive(),
  expiresAt: z.iso.datetime(),
});
const devicePoll = z.object({
  status: z.string(),
  interval: z.number().positive(),
  credential: z.string().optional(),
});
const enrollmentToken = z.object({ token: z.string().min(32) });
const enrolledDaemon = z.object({ daemonId: z.uuid(), webSocketUrl: z.url() });
const enrollmentRequest = z.object({
  daemonId: z.uuid(),
  credential: z.string().min(32),
  idempotencyKey: z.uuid(),
  daemonPublicKey: z.string(),
  origin: z.url(),
  token: z.string().min(32).optional(),
});

type DaemonIdentity = z.infer<typeof daemonIdentity>;

class HttpRejection extends Error {
  constructor(
    path: string,
    readonly status: number,
  ) {
    super("Carniceria rejected " + path + " (HTTP " + status + ")");
  }
}

async function post(
  origin: string,
  path: string,
  body: unknown,
  credential?: string,
): Promise<unknown> {
  const response = await fetch(new URL(path, origin), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(credential === undefined ? {} : { Authorization: `Bearer ${credential}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new HttpRejection(path, response.status);
  const payload: unknown = await response.json();
  return payload;
}

async function readRecord<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  try {
    return schema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function parseOrigin(value: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]", "dko-box"].includes(url.hostname);
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use an HTTPS origin, or HTTP on localhost or dko-box for development");
  }
  return url.origin;
}

function checkSocket(origin: string, address: string): string {
  const expected = new URL("/api/daemons/socket", origin);
  expected.protocol = expected.protocol === "https:" ? "wss:" : "ws:";
  if (new URL(address).href !== expected.href) {
    throw new Error("Carniceria returned a WebSocket on an unexpected address");
  }
  return expected.href;
}

async function authorize(origin: string): Promise<string> {
  const device = deviceAuthorization.parse(await post(origin, "/api/v1/cli-authorizations", {}));
  const approvalUrl = new URL(device.verificationUriComplete);
  if (approvalUrl.origin !== origin || approvalUrl.pathname !== "/cli-login") {
    throw new Error("Carniceria returned an unexpected approval URL");
  }
  process.stdout.write(`Approve enrollment at ${approvalUrl.href}\n`);
  let interval = device.interval;
  while (Date.now() < Date.parse(device.expiresAt)) {
    await setTimeout(interval * 1_000);
    const result = devicePoll.parse(
      await post(origin, "/api/v1/cli-authorizations/poll", { deviceCode: device.deviceCode }),
    );
    if (result.status === "authorized" && result.credential) return result.credential;
    if (result.status !== "pending" && result.status !== "slow_down") {
      throw new Error(`Enrollment authorization ended with ${result.status}`);
    }
    interval = result.interval;
  }
  throw new Error("Enrollment authorization expired");
}

async function enroll(directory: string, origin: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const identityPath = join(directory, "identity.json");
  if (await readRecord(identityPath, daemonIdentity)) {
    throw new Error("This daemon is already enrolled");
  }
  const pendingPath = join(directory, "enrollment.json");
  let enrollment = await readRecord(pendingPath, enrollmentRequest);
  if (enrollment && enrollment.origin !== origin) {
    throw new Error("This state directory has a pending enrollment for a different origin");
  }
  if (!enrollment) {
    const { publicKey } = generateKeyPairSync("ed25519");
    enrollment = {
      daemonId: randomUUID(),
      credential: randomBytes(32).toString("base64url"),
      idempotencyKey: randomUUID(),
      daemonPublicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      origin,
    };
    await writeFile(pendingPath, JSON.stringify(enrollment), { mode: 0o600, flag: "wx" });
  }
  if (!enrollment.token) {
    const authorization = await authorize(origin);
    const { token } = enrollmentToken.parse(
      await post(origin, "/api/v1/daemons/enrollment-tokens", undefined, authorization),
    );
    enrollment = { ...enrollment, token };
    await writePrivateRecord(pendingPath, enrollment);
  }
  const { token, ...resume } = enrollment;
  let result: z.infer<typeof enrolledDaemon>;
  try {
    result = enrolledDaemon.parse(
      await post(
        origin,
        "/api/daemons/enroll",
        {
          daemonId: enrollment.daemonId,
          serverId: enrollment.daemonId,
          idempotencyKey: enrollment.idempotencyKey,
          daemonPublicKey: enrollment.daemonPublicKey,
          credentialVerifier: createHash("sha256")
            .update(enrollment.credential)
            .digest("base64url"),
          hostname: hostname(),
          permissions: ["hub.execute"],
        },
        token,
      ),
    );
  } catch (error) {
    if (error instanceof HttpRejection && error.status === 401) {
      await writePrivateRecord(pendingPath, resume);
      throw new Error(
        "Enrollment token expired. Run the same command to request a fresh approval",
        { cause: error },
      );
    }
    throw error;
  }
  if (result.daemonId !== enrollment.daemonId) throw new Error("Daemon identity mismatch");
  const identity: DaemonIdentity = {
    daemonId: result.daemonId,
    credential: enrollment.credential,
    origin,
    webSocketUrl: checkSocket(origin, result.webSocketUrl),
  };
  await writePrivateRecord(identityPath, identity);
  await unlink(pendingPath);
  process.stdout.write("Daemon enrolled. Start it with carniceria-daemon run.\n");
}

async function loadIdentity(directory: string): Promise<DaemonIdentity> {
  const identity = await readRecord(join(directory, "identity.json"), daemonIdentity);
  if (!identity) throw new Error("Enroll this daemon first with carniceria-daemon enroll <origin>");
  return identity;
}

async function grantExecution(directory: string): Promise<void> {
  const identity = await loadIdentity(directory);
  const url = new URL(
    "/api/daemons/" + encodeURIComponent(identity.daemonId),
    parseOrigin(identity.origin),
  );
  const response = await fetch(url, {
    method: "PATCH",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + identity.credential,
    },
    body: JSON.stringify({ permissions: ["hub.execute"] }),
  });
  if (!response.ok)
    throw new Error("Could not grant daemon execution access (HTTP " + response.status + ")");
  process.stdout.write("Daemon execution access granted.\n");
}

async function run(directory: string): Promise<void> {
  const identity = await loadIdentity(directory);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const codexBinary = process.env["CARNICERIA_CODEX_BINARY"];
  const runner = await HostRunner.open({ directory, ...(codexBinary ? { codexBinary } : {}) });
  try {
    await runHostConnection({
      url: checkSocket(parseOrigin(identity.origin), identity.webSocketUrl),
      daemonId: identity.daemonId,
      credential: identity.credential,
      runner,
      directory,
      signal: controller.signal,
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await runner.close();
  }
}

async function writePrivateRecord(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

async function importLegacy(
  directory: string,
  origin: string,
  source: string,
  index: string,
  apply: boolean,
): Promise<void> {
  const binary = process.env["CARNICERIA_CODEX_BINARY"] ?? "codex";
  const legacy = await prepareLegacyImport(source, index, (sessions) =>
    verifyLegacyCodexSessions(binary, sessions),
  );
  const report = [
    "Found " +
      Object.keys(legacy.sessions).length +
      " Codex sessions and " +
      Object.keys(legacy.executions).length +
      " linked executions.",
    "Unreadable agent records: " + legacy.unreadable,
    ...legacy.missing.map((id) => "Missing session for execution " + id),
  ];
  process.stdout.write(report.join("\n") + "\n");
  if (!apply) return;
  const identityPath = join(directory, "identity.json");
  const socket = new URL("/api/daemons/socket", origin);
  socket.protocol = socket.protocol === "https:" ? "wss:" : "ws:";
  const identity = {
    origin,
    webSocketUrl: socket.href,
    daemonId: legacy.daemonId,
    credential: legacy.credential,
  };
  const state = await HostState.open(directory);
  try {
    const current = await readRecord(identityPath, daemonIdentity);
    if (
      current &&
      (current.daemonId !== identity.daemonId ||
        current.origin !== origin ||
        current.credential !== identity.credential)
    ) {
      throw new Error("State directory contains a different daemon enrollment");
    }
    await writePrivateRecord(join(directory, "legacy-sessions.json"), legacy.sessions);
    await writePrivateRecord(join(directory, "legacy-executions.json"), legacy.executions);
    await writePrivateRecord(identityPath, identity);
  } finally {
    state.close();
  }
  process.stdout.write("Imported existing daemon enrollment and native session mappings.\n");
}

export async function runDaemonCommandLine(args: string[]): Promise<void> {
  const directory =
    process.env["CARNICERIA_DAEMON_DATA_DIR"] ??
    join(process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "carniceria-daemon");
  if (args[0] === "enroll" && args.length === 2 && args[1]) {
    const origin = parseOrigin(args[1]);
    const state = await HostState.open(directory);
    try {
      await enroll(directory, origin);
    } finally {
      state.close();
    }
    return;
  }
  if (args[0] === "grant-execution" && args.length === 1) {
    await grantExecution(directory);
    return;
  }
  if (args[0] === "run" && args.length === 1) {
    await run(directory);
    return;
  }
  if (
    args[0] === "import" &&
    args[1] &&
    args[2] &&
    args[3] &&
    (args.length === 4 || (args.length === 5 && args[4] === "--apply"))
  ) {
    await importLegacy(directory, parseOrigin(args[1]), args[2], args[3], args[4] === "--apply");
    return;
  }
  throw new Error(
    "Usage: carniceria-daemon enroll <origin> | run | import <origin> <old-state-directory> <execution-index.json> [--apply]",
  );
}
