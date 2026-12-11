import { closeSync, openSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  DaemonCreateAgentOptionsSchema,
  type DaemonCreateAgentOptions,
} from "../daemons/protocol.js";

export interface HostDispatch {
  executionId: string;
  sessionId: string;
  prompt: string;
  options: DaemonCreateAgentOptions;
  migrated?: { threadId: string; cwd: string };
}

const sessionMetadataSchema = z.object({
  options: DaemonCreateAgentOptionsSchema,
  fingerprint: z.string(),
  archivedAt: z.string().nullable(),
});
export type HostSessionMetadata = z.infer<typeof sessionMetadataSchema>;

const receiptSchema = z.object({
  executionId: z.string(),
  sessionId: z.string(),
  status: z.enum([
    "accepted",
    "submitting",
    "running",
    "completed",
    "failed",
    "interrupted",
    "unknown",
  ]),
  threadId: z.string().nullable(),
  turnId: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  error: z.string().nullable(),
});

export type HostRun = z.infer<typeof receiptSchema>;

const eventSchema = z.object({
  cursor: z.number(),
  executionId: z.string(),
  turnId: z.string().nullable(),
  timestamp: z.string(),
  type: z.enum(["prompt", "message", "tool", "result"]),
  text: z.string(),
  source: z.enum(["host", "codex"]),
});

export type HostTimelineEvent = z.infer<typeof eventSchema>;
export interface HostTimelinePage {
  status: "available" | "expired";
  events: HostTimelineEvent[];
  cursor: number;
  hasMore: boolean;
  live: boolean;
}

const columns = "executionId, sessionId, status, threadId, turnId, startedAt, updatedAt, error";

export class HostState {
  private constructor(
    readonly directory: string,
    private readonly db: DatabaseSync,
    private readonly unlock: () => void,
  ) {}

  static async open(directory: string): Promise<HostState> {
    const absolute = resolve(directory);
    await mkdir(absolute, { recursive: true, mode: 0o700 });
    const path = await realpath(absolute);
    const { tryLock, unlock } = await import("fs-native-extensions");
    const fd = openSync(join(path, "runner.lock"), "a+", 0o600);
    let db: DatabaseSync | undefined;
    try {
      if (!tryLock(fd)) throw new Error("This Carniceria host state is already in use");
      const file = join(path, "runner.sqlite");
      closeSync(openSync(file, "a", 0o600));
      db = new DatabaseSync(file);
      db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS host_identity (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          daemonId TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_metadata (
          sessionId TEXT PRIMARY KEY,
          payload TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS threads (
          sessionId TEXT PRIMARY KEY,
          threadId TEXT NOT NULL UNIQUE,
          cwd TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS runs (
          executionId TEXT PRIMARY KEY,
          sessionId TEXT NOT NULL,
          status TEXT NOT NULL,
          threadId TEXT,
          turnId TEXT,
          startedAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL,
          error TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS runs_session_turn ON runs (sessionId, turnId, status);
        CREATE TABLE IF NOT EXISTS events (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT,
          executionId TEXT NOT NULL REFERENCES runs (executionId),
          turnId TEXT,
          type TEXT NOT NULL,
          text TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          source TEXT NOT NULL,
          eventKey TEXT NOT NULL,
          UNIQUE (executionId, eventKey)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS events_replay ON events (executionId, cursor);
      `);
      return new HostState(path, db, () => {
        try {
          unlock(fd);
        } finally {
          closeSync(fd);
        }
      });
    } catch (error) {
      db?.close();
      closeSync(fd);
      throw error;
    }
  }

  bindDaemon(daemonId: string): void {
    this.transaction(() => {
      const identity = this.db.prepare("SELECT daemonId FROM host_identity WHERE slot = 1").get();
      if (!identity) {
        this.db.prepare("INSERT INTO host_identity (slot, daemonId) VALUES (1, ?)").run(daemonId);
      } else if (identity["daemonId"] !== daemonId) {
        throw new Error("This state directory belongs to another Carniceria daemon enrollment");
      }
    });
  }

  getSessionMetadata(sessionId: string): HostSessionMetadata | undefined {
    const row = this.db
      .prepare("SELECT payload FROM session_metadata WHERE sessionId = ?")
      .get(sessionId);
    const payload = row?.["payload"];
    if (typeof payload !== "string") return undefined;
    return sessionMetadataSchema.parse(JSON.parse(payload));
  }

  saveSessionMetadata(sessionId: string, metadata: HostSessionMetadata): void {
    this.db
      .prepare(`
      INSERT INTO session_metadata (sessionId, payload) VALUES (?, ?)
      ON CONFLICT (sessionId) DO UPDATE SET payload = excluded.payload
    `)
      .run(sessionId, JSON.stringify(metadata));
  }

  transaction<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  bindThread(sessionId: string, threadId: string, cwd: string): void {
    const existing = this.thread(sessionId);
    if (existing !== undefined) {
      if (existing.threadId !== threadId || existing.cwd !== cwd)
        throw new Error("Codex thread identity changed for the existing session");
      return;
    }
    this.db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(sessionId, threadId, cwd);
  }

  thread(sessionId: string): { threadId: string; cwd: string } | undefined {
    const row = this.db
      .prepare("SELECT threadId, cwd FROM threads WHERE sessionId = ?")
      .get(sessionId);
    return row && z.object({ threadId: z.string(), cwd: z.string() }).parse(row);
  }

  run(executionId: string): HostRun | undefined {
    const row = this.db
      .prepare(`SELECT ${columns} FROM runs WHERE executionId = ?`)
      .get(executionId);
    return row && receiptSchema.parse(row);
  }

  active(sessionId?: string, turnId?: string): HostRun[] {
    if (sessionId !== undefined && turnId !== undefined) {
      return this.db
        .prepare(`
        SELECT ${columns} FROM runs WHERE sessionId = ? AND turnId = ? AND status = 'running'
      `)
        .all(sessionId, turnId)
        .map((row) => receiptSchema.parse(row));
    }
    if (sessionId !== undefined) {
      return this.db
        .prepare(`
        SELECT ${columns} FROM runs WHERE sessionId = ? AND status IN ('submitting', 'running')
      `)
        .all(sessionId)
        .map((row) => receiptSchema.parse(row));
    }
    return this.db
      .prepare(`
      SELECT ${columns} FROM runs WHERE status IN ('submitting', 'running')
    `)
      .all()
      .map((row) => receiptSchema.parse(row));
  }

  accept(input: HostDispatch, now: string): HostRun {
    return this.transaction(() => {
      const existing = this.run(input.executionId);
      if (existing) {
        const prompt = this.db
          .prepare("SELECT text FROM events WHERE executionId = ? AND eventKey = 'prompt'")
          .get(input.executionId);
        if (existing.sessionId !== input.sessionId || prompt?.["text"] !== input.prompt) {
          throw new Error("Execution id is already bound to a different dispatch");
        }
        return existing;
      }
      this.db
        .prepare("INSERT INTO runs VALUES (?, ?, 'accepted', NULL, NULL, ?, ?, NULL)")
        .run(input.executionId, input.sessionId, now, now);
      this.event(
        {
          executionId: input.executionId,
          turnId: null,
          timestamp: now,
          type: "prompt",
          text: input.prompt,
          source: "host",
        },
        "prompt",
      );
      return this.requireRun(input.executionId);
    });
  }

  update(
    executionId: string,
    status: HostRun["status"],
    now: string,
    binding: { threadId: string; turnId?: string } | undefined,
    error: string | null,
  ): HostRun {
    this.db
      .prepare(`
      UPDATE runs SET status = ?, updatedAt = ?, error = ?,
        threadId = COALESCE(?, threadId), turnId = COALESCE(?, turnId)
      WHERE executionId = ?
    `)
      .run(status, now, error, binding?.threadId ?? null, binding?.turnId ?? null, executionId);
    if (binding?.turnId !== undefined)
      this.db
        .prepare("UPDATE events SET turnId = ? WHERE executionId = ? AND eventKey = 'prompt'")
        .run(binding.turnId, executionId);
    return this.requireRun(executionId);
  }

  event(event: Omit<HostTimelineEvent, "cursor">, key: string): void {
    const { executionId, turnId, type, text, timestamp, source } = event;
    this.db
      .prepare("INSERT OR IGNORE INTO events VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)")
      .run(executionId, turnId, type, text, timestamp, source, key);
  }

  timeline(executionId: string, after: number, limit: number): HostTimelinePage {
    const run = this.db
      .prepare(`SELECT status FROM runs WHERE executionId = ?
        AND EXISTS (SELECT 1 FROM events WHERE events.executionId = runs.executionId)`)
      .get(executionId);
    if (!run) return { status: "expired", events: [], cursor: after, hasMore: false, live: false };
    const status = run["status"];
    const live = status === "accepted" || status === "submitting" || status === "running";
    const events = this.db
      .prepare(`
      SELECT cursor, executionId, turnId, timestamp, type, text, source FROM events
      WHERE executionId = ? AND cursor > ? ORDER BY cursor LIMIT ?
    `)
      .all(executionId, after, limit + 1)
      .map((row) => eventSchema.parse(row));
    const hasMore = events.length > limit;
    if (hasMore) events.pop();
    return { status: "available", events, hasMore, live, cursor: events.at(-1)?.cursor ?? after };
  }

  close(): void {
    try {
      this.db.close();
    } finally {
      this.unlock();
    }
  }

  private requireRun(executionId: string): HostRun {
    const run = this.run(executionId);
    if (!run) throw new Error("Host run state is unavailable");
    return run;
  }
}
