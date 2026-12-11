import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import type { DaemonCreateAgentOptions } from "../daemons/protocol.js";

const execute = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execute("git", ["-C", cwd, ...args], { timeout: 60_000 })).stdout.trimEnd();
}

export async function existingDirectory(cwd: string): Promise<string> {
  if (!isAbsolute(cwd)) throw new Error("The host workspace path must be absolute");
  try {
    const path = await realpath(cwd);
    if (!(await stat(path)).isDirectory()) throw new Error();
    return path;
  } catch {
    throw new Error("The host workspace directory does not exist");
  }
}

/** The path is stable across retry and must be a worktree registered to the selected repository. */
export async function prepareWorkspace(
  directory: string,
  sessionId: string,
  options: DaemonCreateAgentOptions,
): Promise<string> {
  const cwd = await existingDirectory(options.cwd);
  const target = options.worktree;
  if (!target) return cwd;

  const workspaceKey = createHash("sha256").update(sessionId).digest("hex");
  const worktrees = join(directory, "worktrees");
  const path = join(worktrees, workspaceKey);
  await mkdir(worktrees, { recursive: true, mode: 0o700 });

  try {
    const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
    const nestedPath = relative(await realpath(root), cwd);
    const checkoutCwd = join(path, nestedPath);
    const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const worktreeRecords = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
    if (worktreeRecords.split("\0").includes(`worktree ${path}`)) {
      if ((await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !== common)
        throw new Error();
      return await existingDirectory(checkoutCwd);
    }
    switch (target.mode) {
      case "branch-off": {
        await git(cwd, ["check-ref-format", "refs/heads/" + target.newBranch]);
        const branch = `refs/heads/${target.newBranch}`;
        const existing = await resolveCommit(cwd, branch).catch(() => undefined);
        // Resolve the base to an object before passing it to worktree add.
        const commit =
          existing ?? (await resolveCommit(cwd, target.base ?? (await defaultBase(cwd))));
        const name =
          existing === undefined ? target.newBranch : branchAlias(target.newBranch, workspaceKey);
        try {
          await git(cwd, ["worktree", "add", "-b", name, "--", path, commit]);
        } catch (error) {
          if (existing !== undefined) throw error;
          const concurrent = await resolveCommit(cwd, branch).catch(() => undefined);
          if (concurrent === undefined) throw error;
          await git(cwd, [
            "worktree",
            "add",
            "-b",
            branchAlias(name, workspaceKey),
            "--",
            path,
            concurrent,
          ]);
        }
        break;
      }
      case "checkout-branch": {
        await git(cwd, ["check-ref-format", "refs/heads/" + target.branch]);
        try {
          await git(cwd, ["worktree", "add", "--", path, target.branch]);
        } catch (error) {
          const occupied = (await git(cwd, ["worktree", "list", "--porcelain", "-z"]))
            .split("\0")
            .includes(`branch refs/heads/${target.branch}`);
          if (!occupied) throw error;
          const commit = await resolveCommit(cwd, `refs/heads/${target.branch}`);
          await git(cwd, [
            "worktree",
            "add",
            "-b",
            branchAlias(target.branch, workspaceKey),
            "--",
            path,
            commit,
          ]);
        }
        break;
      }
      case "checkout-pr": {
        if (!Number.isSafeInteger(target.prNumber) || target.prNumber <= 0) throw new Error();
        const branch = `carniceria/pr-${target.prNumber}-${workspaceKey.slice(0, 12)}`;
        const ref = `refs/carniceria/pull/${workspaceKey}`;
        await git(cwd, [
          "fetch",
          "--no-tags",
          "origin",
          `+refs/pull/${target.prNumber}/head:${ref}`,
        ]);
        try {
          await git(cwd, ["worktree", "add", "-b", branch, "--", path, ref]);
        } finally {
          await git(cwd, ["update-ref", "-d", ref]).catch(() => {});
        }
        break;
      }
    }
    return await existingDirectory(checkoutCwd);
  } catch {
    throw new Error("Could not prepare the requested Git worktree");
  }
}

async function defaultBase(cwd: string): Promise<string> {
  // A clone with no origin (for example a local-only repository) can use its current commit.
  return git(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(() => "HEAD");
}

function resolveCommit(cwd: string, ref: string): Promise<string> {
  return git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
}

function branchAlias(branch: string, sessionKey: string): string {
  return `${branch}-carniceria-${sessionKey.slice(0, 12)}`;
}
