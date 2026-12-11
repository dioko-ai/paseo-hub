import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage } from "node:http";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import type { DaemonRecord } from "../db/types.js";
import { runHostConnection } from "../host-daemon/connection.js";
import { HostRunner } from "../host-daemon/runner.js";
import { createLogger } from "../logger.js";
import { FailureLogStream } from "../test-utils/failure-logs.js";
import { DaemonResponseLostError } from "./protocol.js";
import { ActiveDaemonRegistry, createDaemonUpgradeHandler } from "./registry.js";
import { DAEMON_ID_HEADER, DAEMON_PROTOCOL_HEADER, DaemonRequestSchema } from "./wire.js";

const secret = "daemon-secret";
function daemonRecord(): DaemonRecord {
  const now = new Date();
  return {
    id: randomUUID(),
    slug: "daemon",
    machineId: randomUUID(),
    serverId: randomUUID(),
    daemonPublicKey: "public-key",
    credentialVerifier: createHash("sha256").update(secret).digest("base64url"),
    permissions: ["hub.execute"],
    registeredByApiKeyId: null,
    registeredByCliCredentialId: null,
    status: "active",
    presence: "offline",
    connectedAt: null,
    disconnectedAt: null,
    lastSeenAt: now,
    createdAt: now,
  };
}

let daemon: DaemonRecord;
let registry: ActiveDaemonRegistry;
let server: ReturnType<typeof createServer>;
let url: string;
let sockets: WebSocket[];
let logs: FailureLogStream;
let setPresence: (status: string) => Promise<void>;
let lookup: () => Promise<DaemonRecord | undefined>;

beforeEach(async () => {
  daemon = daemonRecord();
  setPresence = async () => {};
  lookup = async () => daemon;
  sockets = [];
  logs = new FailureLogStream();
  registry = new ActiveDaemonRegistry(
    { touchDaemon: async () => {}, setDaemonPresence: async (_id, value) => setPresence(value) },
    undefined,
    createLogger(logs),
    15,
  );
  const upgrade = createDaemonUpgradeHandler({ findDaemonById: () => lookup() }, registry);
  server = createServer();
  server.on("upgrade", (request, socket, head) => void upgrade(request, socket, head));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  url = `ws://127.0.0.1:${address.port}/api/daemons/socket`;
});

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  await registry.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function open(credential = secret, version = "1"): WebSocket {
  const socket = new WebSocket(url, {
    headers: {
      authorization: `Bearer ${credential}`,
      [DAEMON_ID_HEADER]: daemon.id,
      [DAEMON_PROTOCOL_HEADER]: version,
    },
  });
  sockets.push(socket);
  socket.on("error", () => {});
  return socket;
}

function rejectedUpgrade(socket: WebSocket): Promise<IncomingMessage> {
  return new Promise((resolve) => {
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response);
    });
  });
}

async function nextRequest(socket: WebSocket) {
  const raw = await new Promise<unknown>((resolve) => socket.once("message", resolve));
  if (!Buffer.isBuffer(raw)) throw new Error("Expected text frame");
  return DaemonRequestSchema.parse(JSON.parse(raw.toString("utf8")));
}

function send(socket: WebSocket, value: Record<string, unknown>): void {
  socket.send(JSON.stringify({ v: 1, ...value }));
}

async function ready(socket = open()) {
  await once(socket, "open");
  send(socket, { type: "ready" });
  await vi.waitFor(() => expect(registry.connection(daemon.id)).toBeDefined());
  return socket;
}

test.each([
  ["wrong", "1", 403],
  [secret, "2", 426],
])("rejects a credential or protocol mismatch", async (credential, version, status) => {
  const response = await rejectedUpgrade(open(credential, version));
  expect(response.statusCode).toBe(status);
  expect(registry.connection(daemon.id)).toBeUndefined();
});

test("an enrolled host without execution authority cannot reconnect", async () => {
  daemon = { ...daemon, permissions: [] };
  const result = await rejectedUpgrade(open());
  expect(result.statusCode).toBe(403);
  expect(registry.dispatchableDaemonIds()).toEqual([]);
});

test("waits for the versioned readiness message after authentication", async () => {
  const socket = open();
  const upgrade = new Promise<IncomingMessage>((resolve) => socket.once("upgrade", resolve));
  await once(socket, "open");
  expect((await upgrade).headers[DAEMON_PROTOCOL_HEADER]).toBe("1");
  expect(registry.connection(daemon.id)).toBeUndefined();
  send(socket, { type: "ready" });
  await vi.waitFor(() => expect(registry.dispatchableDaemonIds()).toEqual([daemon.id]));
});

test("rejects requests on a replaced connection and does not expose the old socket", async () => {
  const first = await ready();
  const old = registry.connection(daemon.id)!;
  const request = nextRequest(first);
  const pending = expect(old.listProjects()).rejects.toBeInstanceOf(DaemonResponseLostError);
  await request;
  const replacement = open();
  await once(replacement, "open");
  await pending;
  expect(registry.connection(daemon.id)).toBeUndefined();
  send(replacement, { type: "ready" });
  await vi.waitFor(() => expect(registry.connection(daemon.id)?.agents).toBeDefined());
  const fresh = registry.connection(daemon.id)!;
  expect(fresh.agents).not.toBe(old.agents);
  await expect(old.listProjects()).rejects.toBeInstanceOf(DaemonResponseLostError);
});

test("revocation immediately removes dispatch authority and invalidates pending reads", async () => {
  const socket = await ready();
  const connection = registry.connection(daemon.id)!;
  const closed = once(socket, "close");
  const request = nextRequest(socket);
  const pending = expect(connection.readTimeline!(randomUUID(), {})).rejects.toBeInstanceOf(
    DaemonResponseLostError,
  );
  await request;
  await registry.revoke(daemon);
  expect(registry.dispatchableDaemonIds()).toEqual([]);
  await pending;
  expect((await closed)[0]).toBe(4403);
});

test("timed-out requests release their slots", async () => {
  const socket = await ready();
  const connection = registry.connection(daemon.id)!;
  const first = nextRequest(socket);
  await expect(connection.listProjects()).rejects.toBeInstanceOf(DaemonResponseLostError);
  await first;
  const second = nextRequest(socket);
  const projects = connection.listProjects();
  const { requestId } = await second;
  send(socket, { type: "response", requestId, result: { ok: true, value: [] } });
  await expect(projects).resolves.toEqual([]);
});

test("rejects a replay frame scoped to another execution", async () => {
  const socket = await ready();
  const connection = registry.connection(daemon.id)!;
  const request = nextRequest(socket);
  const page = connection.readTimeline!(randomUUID(), { after: 2 });
  const result = expect(page).rejects.toThrow("invalid_daemon_timeline");
  const { requestId } = await request;
  send(socket, {
    type: "response",
    requestId,
    result: {
      ok: true,
      value: {
        status: "available",
        cursor: 3,
        hasMore: false,
        live: false,
        events: [
          {
            cursor: 3,
            executionId: randomUUID(),
            timestamp: "2026-01-01T00:00:00Z",
            turnId: null,
            type: "prompt",
            text: "canary",
            source: "host",
          },
        ],
      },
    },
  });
  await result;
});

test("closes malformed messages without logging their payload", async () => {
  const socket = await ready();
  const closed = once(socket, "close");
  socket.send("invalid-json-with-transcript-canary");
  expect((await closed)[0]).toBe(4400);
  expect(logs.text()).not.toContain("transcript-canary");
});

test("awaits offline presence on shutdown and refuses late socket admission", async () => {
  await ready();
  const states: string[] = [];
  setPresence = async (state) => {
    states.push(state);
  };
  let resumeLookup: () => void = () => {};
  let markStarted: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    resumeLookup = resolve;
  });
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  lookup = async () => {
    markStarted();
    await gate;
    return daemon;
  };
  const late = rejectedUpgrade(open());
  await started;
  await registry.stop();
  resumeLookup();
  expect((await late).statusCode).toBe(503);
  expect(states).toEqual(["offline"]);
});

test("enrolled native host dispatches, replays a bounded page, and stops on revocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "carniceria-transport-"));
  const codexBinary = fileURLToPath(new URL("../test-utils/fake-codex.mjs", import.meta.url));
  const runner = await HostRunner.open({ directory, codexBinary });
  const controller = new AbortController();
  const peer = runHostConnection({
    url,
    directory,
    daemonId: daemon.id,
    credential: secret,
    runner,
    signal: controller.signal,
  });
  try {
    await vi.waitFor(() => expect(registry.connection(daemon.id)).toBeDefined());
    const connection = registry.connection(daemon.id)!;
    const sessionId = randomUUID();
    const executionId = randomUUID();
    const prompt = "transport prompt canary";
    const session = await connection.agents.create(sessionId, {
      provider: "codex",
      cwd: directory,
      env: {},
    });
    expect(session.id).toBe(sessionId);
    const listener = vi.fn();
    const unwatch = await connection.agents.watch(sessionId, listener, executionId);
    await connection.agents.send(sessionId, executionId, prompt);
    await vi.waitFor(() => expect(runner.status(executionId)?.status).toBe("completed"));
    const page = await connection.readTimeline!(executionId, { limit: 1 });
    expect(page).toMatchObject({
      status: "available",
      hasMore: true,
      events: [{ type: "prompt", text: prompt }],
    });
    expect(
      (await connection.readTimeline!(executionId, { after: page.cursor })).events.map(
        ({ type }) => type,
      ),
    ).toEqual(["tool", "message", "result"]);
    unwatch();
    const revoked = expect(peer).rejects.toThrow(
      "Daemon enrollment no longer authorizes this host",
    );
    await registry.revoke(daemon);
    await revoked;
    expect(() => runner.state.bindDaemon(randomUUID())).toThrow("belongs to another");
    expect(logs.text()).not.toContain(prompt);
  } finally {
    controller.abort();
    await peer.catch(() => undefined);
    await runner.close();
    await rm(directory, { recursive: true, force: true });
  }
});
