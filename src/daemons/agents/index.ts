import type {
  AgentConfigApply,
  DaemonAgentStreamEvent,
  DaemonCreateAgentOptions,
} from "../protocol.js";
import {
  AgentSnapshotSchema,
  DaemonRunSchema,
  type DaemonOperation,
  type DaemonRun,
} from "../wire.js";
import type { z } from "zod";

export type AgentSnapshot = z.infer<typeof AgentSnapshotSchema>;
export type AgentEvent =
  | {
      type: "agent_update" | "agent_snapshot";
      agent: AgentSnapshot;
      timestamp: string;
      turnCompleted?: true;
    }
  | { type: "agent_stream"; agentId: string; event: DaemonAgentStreamEvent; timestamp: string }
  | { type: "submission_unknown"; agentId: string; timestamp: string };

export interface AgentConnection {
  executionScopedControl?: true;
  create(
    key: string,
    options: DaemonCreateAgentOptions,
    timeoutMs?: number,
  ): Promise<AgentSnapshot>;
  get(agentId: string): Promise<AgentSnapshot>;
  resume?(agentId: string, options: DaemonCreateAgentOptions, timeoutMs?: number): Promise<void>;
  configure(agentId: string, config: AgentConfigApply, timeoutMs?: number): Promise<void>;
  send(agentId: string, messageId: string, text: string, timeoutMs?: number): Promise<void>;
  restore(workspaceId: string, timeoutMs?: number, agentId?: string): Promise<boolean>;
  control(
    agentId: string,
    workspaceId: string,
    action: "interrupt" | "archive",
    executionId?: string,
    finalOwner?: boolean,
  ): Promise<void>;
  watch(
    agentId: string,
    listener: (event: AgentEvent) => void,
    executionId?: string,
  ): Promise<() => void>;
}

export class DaemonAgentError extends Error {}

interface ExecutionWatch {
  sessionId: string;
  listeners: Set<(event: AgentEvent) => void>;
  run?: DaemonRun;
  activityAt?: number;
}

export class DaemonAgents implements AgentConnection {
  readonly executionScopedControl = true;
  private readonly watches = new Map<string, ExecutionWatch>();

  constructor(
    private readonly request: (operation: DaemonOperation, timeoutMs?: number) => Promise<unknown>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  close(): void {
    this.watches.clear();
  }

  receiveRun(run: DaemonRun): void {
    const watch = this.watches.get(run.executionId);
    if (watch?.sessionId !== run.sessionId) return;
    const previous = watch.run;
    if (
      previous !== undefined &&
      (previous.updatedAt > run.updatedAt ||
        (previous.updatedAt === run.updatedAt && previous.status === run.status) ||
        ["completed", "failed", "interrupted", "unknown"].includes(previous.status))
    )
      return;
    watch.run = run;
    const event = this.eventForRun(run);
    for (const listener of watch.listeners) listener(event);
  }

  receiveActivity(executionId: string, sessionId: string): void {
    const watch = this.watches.get(executionId);
    if (watch?.sessionId !== sessionId) return;
    const now = this.now();
    if (watch.activityAt !== undefined && now.getTime() - watch.activityAt < 1_000) return;
    watch.activityAt = now.getTime();
    for (const listener of watch.listeners) {
      listener({
        type: "agent_stream",
        agentId: sessionId,
        event: { type: "timeline", provider: "codex", item: { type: "activity" } },
        timestamp: now.toISOString(),
      });
    }
  }

  private eventForRun(run: DaemonRun): AgentEvent {
    const timestamp = this.now().toISOString();
    if (run.status === "unknown") {
      return { type: "submission_unknown", agentId: run.sessionId, timestamp };
    }
    const statuses = {
      accepted: "initializing",
      submitting: "initializing",
      completed: "idle",
      failed: "error",
      interrupted: "closed",
      running: "running",
    } as const;
    const status = statuses[run.status];
    return {
      type: "agent_update",
      timestamp,
      agent: { id: run.sessionId, workspaceId: run.sessionId, status },
      ...(run.status === "completed" ? { turnCompleted: true } : {}),
    };
  }

  async create(
    sessionId: string,
    options: DaemonCreateAgentOptions,
    timeoutMs?: number,
  ): Promise<AgentSnapshot> {
    return AgentSnapshotSchema.parse(
      await this.request({ op: "session.create", sessionId, options }, timeoutMs),
    );
  }

  async get(sessionId: string): Promise<AgentSnapshot> {
    return AgentSnapshotSchema.parse(await this.request({ op: "session.get", sessionId }));
  }

  async resume(
    sessionId: string,
    options: DaemonCreateAgentOptions,
    timeoutMs?: number,
  ): Promise<void> {
    await this.request({ op: "session.resume", sessionId, options }, timeoutMs);
  }

  async configure(sessionId: string, config: AgentConfigApply, timeoutMs?: number): Promise<void> {
    await this.request({ op: "session.configure", sessionId, config }, timeoutMs);
  }

  async send(
    sessionId: string,
    executionId: string,
    prompt: string,
    timeoutMs?: number,
  ): Promise<void> {
    const stored = this.watches.get(executionId)?.run;
    const run =
      stored && stored.status !== "accepted"
        ? stored
        : DaemonRunSchema.parse(
            await this.request(
              {
                op: "execution.dispatch",
                sessionId,
                executionId,
                prompt,
              },
              timeoutMs,
            ),
          );
    if (run.executionId !== executionId || run.sessionId !== sessionId) {
      throw new DaemonAgentError("daemon_execution_mismatch");
    }
    if (run.status === "unknown") throw new DaemonAgentError("provider_submission_unknown");
    if (run.status === "failed" || run.status === "interrupted")
      throw new DaemonAgentError("agent_interrupted");
    this.receiveRun(run);
  }

  async restore(
    workspaceId: string,
    timeoutMs?: number,
    sessionId = workspaceId,
  ): Promise<boolean> {
    return zBoolean(await this.request({ op: "session.restore", sessionId }, timeoutMs));
  }

  async control(
    sessionId: string,
    _workspaceId: string,
    action: "interrupt" | "archive",
    executionId?: string,
    finalOwner = false,
  ): Promise<void> {
    if (action === "archive") {
      await this.request({ op: "session.archive", sessionId, executionId });
      return;
    }
    if (executionId !== undefined) {
      await this.request({ op: "execution.interrupt", sessionId, executionId, finalOwner });
    }
  }

  async watch(
    sessionId: string,
    listener: (event: AgentEvent) => void,
    executionId?: string,
  ): Promise<() => void> {
    if (executionId === undefined) throw new DaemonAgentError("execution_watch_requires_id");
    const watch = this.watches.get(executionId) ?? { sessionId, listeners: new Set() };
    if (watch.sessionId !== sessionId) throw new DaemonAgentError("daemon_execution_mismatch");
    this.watches.set(executionId, watch);
    watch.listeners.add(listener);
    const unsubscribe = () => {
      watch.listeners.delete(listener);
      if (watch.listeners.size === 0) this.watches.delete(executionId);
    };
    try {
      if (watch.run) listener(this.eventForRun(watch.run));
      const result = await this.request({ op: "execution.status", sessionId, executionId });
      if (result !== null) {
        const run = DaemonRunSchema.parse(result);
        if (run.executionId !== executionId || run.sessionId !== sessionId)
          throw new DaemonAgentError("daemon_execution_mismatch");
        this.receiveRun(run);
      }
      return unsubscribe;
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }
}

function zBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new DaemonAgentError("invalid_daemon_response");
  return value;
}
