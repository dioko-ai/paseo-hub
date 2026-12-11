import { setTimeout as delay } from "node:timers/promises";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { WebSocket } from "ws";
import {
  DAEMON_ID_HEADER,
  DAEMON_MAX_FRAME_BYTES,
  DAEMON_MAX_PENDING_REQUESTS,
  DAEMON_PROTOCOL_HEADER,
  DAEMON_PROTOCOL_VERSION,
  DaemonRequestSchema,
  type DaemonOperation,
  type DaemonRequest,
  type DaemonResponseSchema,
} from "../daemons/wire.js";
import type { DaemonTimelinePage } from "../daemons/timeline-contract.js";
import { validateCodexOptions } from "./codex.js";
import { HostSessions, HostSessionError } from "./sessions.js";
import type { HostRunner } from "./runner.js";
import type { z } from "zod";

interface HostConnectionOptions {
  url: string;
  daemonId: string;
  credential: string;
  directory: string;
  runner: HostRunner;
  signal: AbortSignal;
}

const version = String(DAEMON_PROTOCOL_VERSION);
const FRAME_HEADROOM_BYTES = 1024;
const HEARTBEAT_TIMEOUT_MS = 45_000;

export async function runHostConnection(options: HostConnectionOptions): Promise<void> {
  const url = new URL(options.url);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("The enrollment URL must use ws or wss");
  }
  options.runner.state.bindDaemon(options.daemonId);
  const sessions = await HostSessions.open(options.directory, options.runner);
  let backoff = 250;
  while (!options.signal.aborted) {
    const startedAt = Date.now();
    const outcome = await connect(url, options, sessions);
    if (outcome === "revoked") {
      await options.runner.interruptAll();
      throw new Error("Daemon enrollment no longer authorizes this host");
    }
    if (outcome === "incompatible") {
      throw new Error("Carniceria WebSocket protocol version was rejected");
    }
    if (options.signal.aborted) return;
    if (Date.now() - startedAt > HEARTBEAT_TIMEOUT_MS) backoff = 250;
    await delay(backoff + Math.random() * 250, undefined, { signal: options.signal }).catch(
      (error: unknown) => {
        if (!options.signal.aborted) throw error;
      },
    );
    backoff = Math.min(15_000, backoff * 2);
  }
}

function connect(
  url: URL,
  { daemonId, credential, runner, signal }: HostConnectionOptions,
  sessions: HostSessions,
): Promise<"disconnected" | "revoked" | "incompatible"> {
  const socket = new WebSocket(url, {
    headers: {
      [DAEMON_ID_HEADER]: daemonId,
      [DAEMON_PROTOCOL_HEADER]: version,
      authorization: `Bearer ${credential}`,
    },
    followRedirects: false,
    maxPayload: DAEMON_MAX_FRAME_BYTES,
    handshakeTimeout: 10_000,
  });
  let compatible = false;
  let handshakeOutcome: "revoked" | "incompatible" | undefined;
  let unsubscribe = () => {};
  let unsubscribeActivity = () => {};
  let heartbeatTimeout: ReturnType<typeof setTimeout> | undefined;
  const requests = new Set<string>();
  const stop = () => socket.terminate();
  const armHeartbeat = () => {
    clearTimeout(heartbeatTimeout);
    heartbeatTimeout = setTimeout(stop, HEARTBEAT_TIMEOUT_MS);
    heartbeatTimeout.unref();
  };
  const send = (frame: Record<string, unknown>, bestEffort = false) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, ...frame });
    if (socket.bufferedAmount + Buffer.byteLength(payload) > DAEMON_MAX_FRAME_BYTES) {
      if (!bestEffort) socket.terminate();
      return;
    }
    socket.send(payload);
  };
  socket.on("upgrade", (response) => {
    compatible = response.headers[DAEMON_PROTOCOL_HEADER] === version;
  });
  socket.on("unexpected-response", (_request, response) => {
    if (response.statusCode === 401 || response.statusCode === 403) handshakeOutcome = "revoked";
    if (response.statusCode === 426) handshakeOutcome = "incompatible";
    response.resume();
    socket.terminate();
  });
  socket.on("open", () => {
    if (!compatible) {
      handshakeOutcome = "incompatible";
      socket.terminate();
      return;
    }
    armHeartbeat();
    unsubscribe = runner.subscribe((run) =>
      send({ type: "execution.status", run: { ...run, error: null } }),
    );
    unsubscribeActivity = runner.subscribeActivity(({ executionId, sessionId }) =>
      send({ type: "execution.activity", executionId, sessionId }, true),
    );
    send({ type: "ready" });
  });
  socket.on("ping", armHeartbeat);
  socket.on("error", () => {});
  const closed = new Promise<number>((resolve) => socket.once("close", resolve));
  socket.on("message", (raw, binary) => {
    const request =
      !binary && Buffer.isBuffer(raw) ? parseRequest(raw.toString("utf8")) : undefined;
    if (!request || requests.has(request.requestId) || !compatible) {
      socket.close(4400, "invalid server message");
      return;
    }
    const { requestId, operation } = request;
    const respond = (result: z.infer<typeof DaemonResponseSchema>["result"]) =>
      send({ type: "response", requestId, result });
    if (requests.size >= DAEMON_MAX_PENDING_REQUESTS) {
      respond({ ok: false, code: "request_limit_exceeded" });
      return;
    }
    requests.add(requestId);
    void handleOperation(runner, sessions, operation)
      .then(
        (value) => respond({ ok: true, value }),
        (error: unknown) =>
          respond({
            ok: false,
            code: error instanceof HostSessionError ? error.code : "request_failed",
          }),
      )
      .finally(() => requests.delete(requestId));
  });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  return closed.then((code) => {
    clearTimeout(heartbeatTimeout);
    signal.removeEventListener("abort", stop);
    unsubscribeActivity();
    unsubscribe();
    return handshakeOutcome ?? (code === 4403 ? "revoked" : "disconnected");
  });
}

function parseRequest(raw: string): DaemonRequest | undefined {
  try {
    const result = DaemonRequestSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

async function handleOperation(
  runner: HostRunner,
  sessions: HostSessions,
  operation: DaemonOperation,
): Promise<unknown> {
  switch (operation.op) {
    case "session.create":
      return sessions.create(operation.sessionId, operation.options);
    case "session.get":
      return sessions.snapshot(operation.sessionId);
    case "session.resume":
      sessions.resume(operation.sessionId, operation.options);
      return null;
    case "session.configure":
      sessions.configure(operation.sessionId, operation.config);
      return null;
    case "session.restore":
      return sessions.restore(operation.sessionId);
    case "session.archive":
      if (operation.executionId !== undefined)
        await interrupt(runner, operation.sessionId, operation.executionId, true);
      sessions.archive(operation.sessionId);
      return null;
    case "execution.dispatch": {
      const { options, migrated } = sessions.launch(operation.sessionId);
      const run = await runner.dispatch({
        executionId: operation.executionId,
        sessionId: operation.sessionId,
        prompt: operation.prompt,
        options,
        ...(migrated === undefined ? {} : { migrated }),
      });
      return { ...run, error: null };
    }
    case "execution.status": {
      const run = runner.status(operation.executionId);
      return run?.sessionId === operation.sessionId ? { ...run, error: null } : null;
    }
    case "execution.interrupt":
      await interrupt(runner, operation.sessionId, operation.executionId, operation.finalOwner);
      return null;
    case "execution.timeline":
      return fitTimeline(
        await sessions.timeline(operation.executionId, operation.after, operation.limit),
        operation.after,
      );
    case "catalog.projects":
      return [];
    case "catalog.providers":
      return {
        requestId: "catalog",
        cwd: operation.cwd,
        generatedAt: new Date().toISOString(),
        entries: [
          {
            provider: "codex",
            label: "Codex",
            status: "ready",
            enabled: true,
            source: "builtin",
            models: await sessions.models(operation.refresh),
          },
        ],
      };
    case "catalog.validate":
      return validateConfiguration(operation);
    default:
      throw new Error("Unsupported daemon operation");
  }
}

async function validateConfiguration(
  operation: Extract<DaemonOperation, { op: "catalog.validate" }>,
) {
  const verdict = validateCodexOptions({ ...operation, providerOptions: operation.options });
  if (!verdict.valid) return verdict;
  const cwd = isAbsolute(operation.cwd)
    ? await stat(operation.cwd).catch(() => undefined)
    : undefined;
  if (cwd?.isDirectory()) return verdict;
  return {
    valid: false,
    issues: [{ path: ["cwd"], message: "Choose an existing absolute directory on this host" }],
  };
}

async function interrupt(
  runner: HostRunner,
  sessionId: string,
  executionId: string,
  finalOwner = false,
): Promise<void> {
  await runner.interrupt(executionId, { sessionId, finalOwner });
}

/** Fit a complete page prefix into one frame, leaving the unread tail available by cursor. */
function fitTimeline(page: DaemonTimelinePage, after: number): DaemonTimelinePage {
  const events = [];
  let size = FRAME_HEADROOM_BYTES;
  for (const event of page.events) {
    const eventBytes = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (size + eventBytes > DAEMON_MAX_FRAME_BYTES) {
      if (events.length === 0) throw new HostSessionError("response_limit_exceeded");
      return { ...page, events, cursor: events.at(-1)?.cursor ?? after, hasMore: true };
    }
    events.push(event);
    size += eventBytes;
  }
  return page;
}
