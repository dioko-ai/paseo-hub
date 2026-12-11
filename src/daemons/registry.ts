import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import type { Logger } from "pino";
import type { Database, DaemonRecord } from "../db/types.js";
import { reportFailure, type FailureKind } from "../failures/index.js";
import { logger as defaultLogger } from "../logger.js";
import { GetProvidersSnapshotResponseSchema } from "../hub/protocol.js";
import { DaemonAgentError, DaemonAgents } from "./agents/index.js";
import {
  DaemonResponseLostError,
  type DaemonConnection,
  type DaemonConnections,
} from "./protocol.js";
import {
  DAEMON_ID_HEADER,
  DAEMON_MAX_FRAME_BYTES,
  DAEMON_MAX_PENDING_REQUESTS,
  DAEMON_PROTOCOL_HEADER,
  DAEMON_PROTOCOL_VERSION,
  DaemonInboundSchema,
  DaemonRequestSchema,
  type DaemonOperation,
} from "./wire.js";
import { DAEMON_TIMELINE_PAGE_SIZE, DaemonTimelinePageSchema } from "./timeline-contract.js";
import { matchesDaemonCredential } from "./registration.js";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const BACKPRESSURE_RETRY_MS = 50;
const TIMELINE_RPC_TIMEOUT_MS = 5_000;
const HEARTBEAT_MS = 20_000;
const SHUTDOWN_CLOSE_TIMEOUT_MS = 1_000;

const ProjectsSchema = z.array(
  z.object({ id: z.string(), name: z.string(), rootPath: z.string() }),
);
const AgentValidationSchema = z.discriminatedUnion("valid", [
  z.object({ valid: z.literal(true) }),
  z.object({
    valid: z.literal(false),
    issues: z.array(
      z.object({
        path: z.array(z.union([z.string(), z.number()])),
        message: z.string(),
      }),
    ),
  }),
]);

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface ActiveSocket {
  daemon: DaemonRecord;
  socket: WebSocket;
  agents: DaemonAgents;
  requests: Map<string, PendingRequest>;
  ready: boolean;
  sawPong: boolean;
}

type DaemonHandler = (daemon: DaemonRecord) => void | Promise<void>;

export class ActiveDaemonRegistry implements DaemonConnections {
  private readonly active = new Map<string, ActiveSocket>();
  private readonly connectedHandlers = new Set<DaemonHandler>();
  private readonly revokedHandlers = new Set<DaemonHandler>();
  private readonly presenceWrites = new Map<string, Promise<void>>();
  private stopping = false;

  constructor(
    private readonly database: Pick<Database, "setDaemonPresence" | "touchDaemon">,
    private readonly clock: DaemonClock = { nowDate: () => new Date() },
    private readonly failureLogger: Pick<Logger, "warn" | "error"> = defaultLogger,
    private readonly projectListTimeoutMs = 15_000,
  ) {}

  accept(daemon: DaemonRecord, socket: WebSocket): void {
    const previous = this.active.get(daemon.id);
    const active: ActiveSocket = {
      daemon,
      socket,
      requests: new Map(),
      ready: false,
      sawPong: true,
      agents: new DaemonAgents(
        (operation, timeout) => this.request(active, operation, timeout),
        () => this.clock.nowDate(),
      ),
    };
    this.active.set(daemon.id, active);
    if (previous !== undefined) {
      this.disconnect(previous);
      previous.socket.close(4001, "replaced");
    }

    const readyTimeout = setTimeout(() => {
      if (!active.ready) socket.close(4400, "daemon ready timeout");
    }, 5_000);
    const heartbeat = setInterval(() => {
      if (!active.sawPong) {
        socket.terminate();
        return;
      }
      active.sawPong = false;
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, HEARTBEAT_MS);
    readyTimeout.unref();
    heartbeat.unref();
    socket.on("pong", () => {
      active.sawPong = true;
    });
    socket.on("message", (data, binary) => {
      if (this.active.get(daemon.id) !== active) return;
      if (binary || !Buffer.isBuffer(data)) {
        socket.close(4400, "invalid daemon message");
        return;
      }
      this.receive(active, data.toString("utf8"));
    });
    socket.on("error", () => {
      this.report(new Error("daemon socket error"), "daemon.socket.error", daemon.id, "network");
    });
    socket.on("close", () => {
      clearTimeout(readyTimeout);
      clearInterval(heartbeat);
      this.disconnect(active);
      if (this.active.get(daemon.id) !== active) return;
      this.active.delete(daemon.id);
      void this.writePresence(daemon.id, "offline");
    });
  }

  onConnected(handler: DaemonHandler): () => void {
    this.connectedHandlers.add(handler);
    return () => this.connectedHandlers.delete(handler);
  }

  onRevoked(handler: DaemonHandler): () => void {
    this.revokedHandlers.add(handler);
    return () => this.revokedHandlers.delete(handler);
  }

  connection(daemonId: string): DaemonConnection | undefined {
    const active = this.active.get(daemonId);
    if (!active || !this.isDispatchable(active)) return undefined;

    return {
      agents: active.agents,
      getProviderSnapshot: async ({ cwd }) =>
        GetProvidersSnapshotResponseSchema.shape.payload.parse(
          await this.request(active, { op: "catalog.providers", cwd }),
        ),
      refreshProviderSnapshot: async ({ cwd, providers }) => {
        if (providers === undefined || providers.includes("codex")) {
          await this.request(active, { op: "catalog.providers", cwd, refresh: true });
        }
      },
      listProjects: async () =>
        ProjectsSchema.parse(
          await this.request(active, { op: "catalog.projects" }, this.projectListTimeoutMs),
        ),
      validateAgentConfiguration: async (agent, { cwd }) =>
        AgentValidationSchema.parse(
          await this.request(active, {
            op: "catalog.validate",
            cwd,
            provider: agent.provider,
            model: agent.model,
            mode: agent.mode,
            thinkingOptionId: agent.thinkingOptionId,
            options: agent.options,
          }),
        ),
      readTimeline: async (
        executionId,
        { after = 0, limit = DAEMON_TIMELINE_PAGE_SIZE, signal },
      ) => {
        const result = DaemonTimelinePageSchema.parse(
          await this.request(
            active,
            {
              op: "execution.timeline",
              executionId,
              after,
              limit,
            },
            TIMELINE_RPC_TIMEOUT_MS,
            signal,
          ),
        );
        if (
          result.events.length > limit ||
          (result.status === "expired" && result.events.length > 0)
        ) {
          throw new DaemonAgentError("invalid_daemon_timeline");
        }
        let cursor = after;
        for (const event of result.events) {
          if (event.executionId !== executionId || event.cursor <= cursor) {
            throw new DaemonAgentError("invalid_daemon_timeline");
          }
          cursor = event.cursor;
        }
        if (result.cursor !== cursor || (result.hasMore && result.events.length === 0)) {
          throw new DaemonAgentError("invalid_daemon_timeline");
        }
        return result;
      },
    };
  }

  dispatchableDaemonIds(): readonly string[] {
    return Array.from(this.active.values())
      .filter((active) => this.isDispatchable(active))
      .map((active) => active.daemon.id);
  }

  updatePermissions(daemon: DaemonRecord): void {
    const active = this.active.get(daemon.id);
    if (!active) return;
    const hadExecution = active.daemon.permissions.includes("hub.execute");
    active.daemon = daemon;
    if (hadExecution && !daemon.permissions.includes("hub.execute")) {
      this.disconnect(active);
      active.socket.close(4403, "execution permission removed");
    }
  }

  async revoke(daemon: DaemonRecord): Promise<void> {
    const active = this.active.get(daemon.id);
    if (active !== undefined) {
      this.active.delete(daemon.id);
      this.disconnect(active);
      active.socket.close(4403, "revoked");
      void this.writePresence(daemon.id, "offline");
    }
    await Promise.all(Array.from(this.revokedHandlers, async (handler) => handler(daemon)));
  }

  accepting(): boolean {
    return !this.stopping;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all(Array.from(this.active.values(), ({ socket }) => closeForShutdown(socket)));
    await Promise.all(this.presenceWrites.values());
  }

  private isDispatchable(active: ActiveSocket): boolean {
    return (
      !this.stopping &&
      active.ready &&
      active.socket.readyState === WebSocket.OPEN &&
      this.active.get(active.daemon.id) === active &&
      active.daemon.status === "active" &&
      active.daemon.permissions.includes("hub.execute")
    );
  }

  private request(
    active: ActiveSocket,
    operation: DaemonOperation,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.isDispatchable(active)) return Promise.reject(new DaemonResponseLostError());
    if (active.requests.size >= DAEMON_MAX_PENDING_REQUESTS) {
      return Promise.reject(new DaemonResponseLostError(BACKPRESSURE_RETRY_MS));
    }

    const requestId = randomUUID();
    const request = DaemonRequestSchema.safeParse({
      v: DAEMON_PROTOCOL_VERSION,
      type: "request",
      requestId,
      operation,
    });
    if (!request.success) {
      return Promise.reject(new DaemonAgentError("invalid_daemon_request"));
    }
    const payload = JSON.stringify(request.data);
    const maxBytes =
      operation.op === "execution.dispatch"
        ? DAEMON_MAX_FRAME_BYTES - 1024
        : DAEMON_MAX_FRAME_BYTES;
    if (Buffer.byteLength(payload) > maxBytes) {
      return Promise.reject(new DaemonAgentError("daemon_request_too_large"));
    }
    const abort = () => active.requests.get(requestId)?.reject(new DaemonResponseLostError());
    const timeout = setTimeout(abort, timeoutMs);
    timeout.unref();
    return new Promise<unknown>((resolve, reject) => {
      active.requests.set(requestId, { resolve, reject });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      if (active.socket.bufferedAmount + Buffer.byteLength(payload) > DAEMON_MAX_FRAME_BYTES) {
        reject(new DaemonResponseLostError(BACKPRESSURE_RETRY_MS));
        return;
      }
      active.socket.send(payload, (error) => {
        if (error) abort();
      });
    }).finally(() => {
      clearTimeout(timeout);
      active.requests.delete(requestId);
      signal?.removeEventListener("abort", abort);
    });
  }

  private disconnect(active: ActiveSocket): void {
    active.agents.close();
    for (const request of active.requests.values()) request.reject(new DaemonResponseLostError());
    active.requests.clear();
  }

  private receive(active: ActiveSocket, raw: string): void {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      this.rejectMessage(active);
      return;
    }
    const parsed = DaemonInboundSchema.safeParse(value);
    if (!parsed.success) {
      this.rejectMessage(active);
      return;
    }
    const message = parsed.data;
    if (message.type === "ready") {
      if (active.ready) return;
      active.ready = true;
      void this.writePresence(active.daemon.id, "connected").then(() => {
        if (this.active.get(active.daemon.id) !== active) return undefined;
        return Promise.allSettled(
          Array.from(this.connectedHandlers, async (handler) => {
            try {
              await handler(active.daemon);
            } catch (error) {
              this.report(error, "daemon.connected.handler", active.daemon.id);
            }
          }),
        );
      });
      return;
    }
    if (!this.isDispatchable(active)) return;
    if (message.type === "execution.status") {
      active.agents.receiveRun(message.run);
      return;
    }
    if (message.type === "execution.activity") {
      active.agents.receiveActivity(message.executionId, message.sessionId);
      return;
    }
    const request = active.requests.get(message.requestId);
    if (!request) return;
    if (message.result.ok) request.resolve(message.result.value);
    else if (message.result.code === "request_limit_exceeded")
      request.reject(new DaemonResponseLostError(BACKPRESSURE_RETRY_MS));
    else request.reject(new DaemonAgentError(message.result.code));
  }

  private rejectMessage(active: ActiveSocket): void {
    this.report(
      new Error("invalid daemon message"),
      "daemon.websocket.message.parse",
      active.daemon.id,
      "validation",
    );
    active.socket.close(4400, "invalid daemon message");
  }

  private writePresence(daemonId: string, status: "connected" | "offline"): Promise<void> {
    const previous = this.presenceWrites.get(daemonId) ?? Promise.resolve();
    const write = previous
      .then(async () => {
        if (status === "connected") await this.database.touchDaemon(daemonId);
        return this.database.setDaemonPresence(daemonId, status);
      })
      .catch((error: unknown) => this.report(error, `daemon.presence.${status}`, daemonId));
    this.presenceWrites.set(daemonId, write);
    void write.then(() => {
      if (this.presenceWrites.get(daemonId) === write) this.presenceWrites.delete(daemonId);
      return undefined;
    });
    return write;
  }

  private report(error: unknown, operation: string, daemonId: string, kind?: FailureKind): void {
    reportFailure(
      error,
      { operation, component: "daemons", daemonId },
      { logger: this.failureLogger, ...(kind === undefined ? {} : { kind }) },
    );
  }
}

async function closeForShutdown(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  const unanswered = setTimeout(() => socket.terminate(), SHUTDOWN_CLOSE_TIMEOUT_MS);
  await new Promise<void>((resolve) => {
    socket.once("close", resolve);
    socket.close(1001, "server shutting down");
  });
  clearTimeout(unanswered);
}

export function createDaemonUpgradeHandler(
  database: Pick<Database, "findDaemonById">,
  registry: ActiveDaemonRegistry,
) {
  const server = new WebSocketServer({ noServer: true, maxPayload: DAEMON_MAX_FRAME_BYTES });
  const version = String(DAEMON_PROTOCOL_VERSION);
  server.on("headers", (headers) => headers.push(`${DAEMON_PROTOCOL_HEADER}: ${version}`));
  return async function upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/daemons/socket") {
      socket.destroy();
      return;
    }
    const daemonId = z.uuid().safeParse(request.headers[DAEMON_ID_HEADER]);
    const authorization = request.headers.authorization;
    const credential = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (!daemonId.success || !credential) return rejectUpgrade(socket, 401);
    if (request.headers[DAEMON_PROTOCOL_HEADER] !== version) return rejectUpgrade(socket, 426);
    const daemon = await database.findDaemonById(daemonId.data);
    if (
      !daemon ||
      daemon.status !== "active" ||
      !daemon.permissions.includes("hub.execute") ||
      !matchesDaemonCredential(credential, daemon.credentialVerifier)
    )
      return rejectUpgrade(socket, 403);
    if (!registry.accepting()) return rejectUpgrade(socket, 503);
    server.handleUpgrade(request, socket, head, (webSocket) => registry.accept(daemon, webSocket));
  };
}

function rejectUpgrade(socket: Duplex, status: 401 | 403 | 426 | 503): void {
  socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
}

export interface DaemonClock {
  nowDate(): Date;
}
