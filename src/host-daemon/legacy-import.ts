import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { CodexAppServer, CodexRpcError, verifyCodexBinary } from "./codex.js";

const relationship = z.object({
  version: z.literal(2),
  state: z.literal("active"),
  relationship: z.object({
    daemonId: z.uuid(),
    permissions: z.array(z.string()),
  }),
  credential: z.object({ secret: z.string().min(32) }),
});

const oldAgent = z.object({
  id: z.string(),
  provider: z.string(),
  cwd: z.string(),
  owner: z.object({ kind: z.string(), daemonId: z.string().optional() }).optional(),
  persistence: z
    .object({
      provider: z.string(),
      sessionId: z.string(),
      nativeHandle: z.string().optional(),
    })
    .nullish(),
});

interface NativeSession {
  threadId: string;
  cwd: string;
}

const nativeThread = z.object({
  thread: z.object({ id: z.string(), cwd: z.string(), status: z.object({ type: z.string() }) }),
});

export async function verifyLegacyCodexSessions(
  binary: string,
  sessions: ReadonlyMap<string, NativeSession>,
): Promise<Set<string>> {
  await verifyCodexBinary(binary);
  const server = await CodexAppServer.open({ binary });
  const unavailable = new Set<string>();
  try {
    for (const [agentId, { threadId, cwd }] of sessions) {
      try {
        const { thread } = nativeThread.parse(
          await server.request("thread/read", { threadId, includeTurns: false }),
        );
        if (
          thread.id !== threadId ||
          thread.status.type === "active" ||
          (await realpath(thread.cwd).catch(() => undefined)) !== (await realpath(cwd))
        ) {
          unavailable.add(agentId);
        }
      } catch (error) {
        if (!(error instanceof CodexRpcError)) throw error;
        unavailable.add(agentId);
      }
    }
    return unavailable;
  } finally {
    await server.close();
  }
}

const executionIndex = z.array(
  z.object({
    executionId: z.uuid(),
    agentId: z.string().min(1),
    promptSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .nullish(),
    requiresExecutionPrefix: z.boolean().optional(),
  }),
);

async function agentFiles(oldDirectory: string): Promise<string[]> {
  const agentDirectory = join(oldDirectory, "agents");
  const entries = await readdir(agentDirectory, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => join(agentDirectory, entry.name));
  for (const project of entries.filter((entry) => entry.isDirectory())) {
    const directory = join(agentDirectory, project.name);
    const children = await readdir(directory, { withFileTypes: true });
    files.push(
      ...children
        .filter((child) => child.isFile() && child.name.endsWith(".json"))
        .map((child) => join(directory, child.name)),
    );
  }
  return files.sort();
}

async function scanSessions(oldDirectory: string, daemonId: string) {
  const sessions = new Map<string, NativeSession>();
  const ambiguous = new Set<string>();
  let unreadable = 0;
  for (const file of await agentFiles(oldDirectory)) {
    try {
      const agent = oldAgent.parse(JSON.parse(await readFile(file, "utf8")));
      if (
        agent.owner?.kind !== "daemon" ||
        agent.owner.daemonId !== daemonId ||
        agent.provider !== "codex" ||
        agent.persistence?.provider !== "codex" ||
        ambiguous.has(agent.id)
      )
        continue;
      const threadId = agent.persistence.nativeHandle ?? agent.persistence.sessionId;
      if (!z.uuid().safeParse(threadId).success || !isAbsolute(agent.cwd)) continue;
      if (!(await stat(agent.cwd)).isDirectory()) continue;
      const cwd = await realpath(agent.cwd);
      const existing = sessions.get(agent.id);
      if (existing && (existing.threadId !== threadId || existing.cwd !== cwd)) {
        ambiguous.add(agent.id);
        sessions.delete(agent.id);
        continue;
      }
      sessions.set(agent.id, { threadId, cwd });
    } catch {
      unreadable++;
    }
  }
  return { sessions, unreadable };
}

export async function prepareLegacyImport(
  oldDirectory: string,
  indexFile: string,
  verify?: (sessions: ReadonlyMap<string, NativeSession>) => Promise<Set<string>>,
) {
  const oldIdentity = relationship.parse(
    JSON.parse(await readFile(join(oldDirectory, "hub-relationship.json"), "utf8")),
  );
  if (!oldIdentity.relationship.permissions.includes("hub.execute")) {
    throw new Error("The existing daemon enrollment does not permit workflow execution");
  }
  const { sessions, unreadable } = await scanSessions(
    oldDirectory,
    oldIdentity.relationship.daemonId,
  );
  if (verify && sessions.size > 0) {
    for (const agentId of await verify(sessions)) sessions.delete(agentId);
  }
  const indexed = executionIndex.parse(JSON.parse(await readFile(indexFile, "utf8")));
  const executions = new Map<
    string,
    NativeSession & {
      promptSha256?: string;
      requiresExecutionPrefix?: true;
    }
  >();
  const missing: string[] = [];
  for (const { executionId, agentId, promptSha256, requiresExecutionPrefix } of indexed) {
    const session = sessions.get(agentId);
    if (!session) missing.push(executionId);
    else
      executions.set(executionId, {
        ...session,
        ...(promptSha256 ? { promptSha256 } : {}),
        ...(requiresExecutionPrefix ? { requiresExecutionPrefix: true } : {}),
      });
  }
  return {
    daemonId: oldIdentity.relationship.daemonId,
    credential: oldIdentity.credential.secret,
    sessions: Object.fromEntries(sessions),
    executions: Object.fromEntries(executions),
    missing,
    unreadable,
  };
}
