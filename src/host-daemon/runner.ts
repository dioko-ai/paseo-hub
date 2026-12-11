import { createHash } from "node:crypto";
import { z } from "zod";
import {
  CodexAppServer,
  CodexRpcError,
  codexModels,
  codexThreadSettings,
  validateCodexEnvironment,
  validateCodexOptions,
  verifyCodexBinary,
} from "./codex.js";
import {
  HostState,
  type HostDispatch,
  type HostRun,
  type HostTimelineEvent,
  type HostTimelinePage,
} from "./state.js";
import { existingDirectory, prepareWorkspace } from "./worktree.js";

export type { HostDispatch, HostRun, HostTimelineEvent, HostTimelinePage } from "./state.js";

const turnSchema = z.object({
  id: z.string(),
  status: z.enum(["completed", "interrupted", "failed", "inProgress"]),
});
const statusSchema = z.object({ type: z.string() });
const threadSchema = z.object({
  thread: z.object({ id: z.string(), cwd: z.string(), status: statusSchema }),
});
const turnNotice = z.object({ threadId: z.string(), turn: turnSchema });
const itemSchema = z.looseObject({ id: z.string(), type: z.string() });
const itemNotice = z.object({ threadId: z.string(), turnId: z.string(), item: itemSchema });
type Item = z.infer<typeof itemNotice>["item"];
const savedTurnSchema = turnSchema.extend({
  items: z.array(itemSchema),
  startedAt: z.number().nullable(),
  completedAt: z.number().nullable(),
});
type SavedTurn = z.infer<typeof savedTurnSchema>;
const savedPageSchema = z.object({
  data: z.array(savedTurnSchema),
  nextCursor: z.string().nullable(),
});

interface HistoricalBinding {
  threadId: string;
  cwd: string;
  turnId?: string;
  promptSha256?: string;
  requiresExecutionPrefix?: boolean;
}

interface SessionRuntime {
  server: CodexAppServer;
  threadId: string;
  cwd: string;
  turnId: string | null;
  lastActivityAt: number;
  submitting?: { executionId: string; steer: boolean };
}

type Listener = (run: HostRun) => void;

const terminalStatuses = {
  completed: "completed",
  interrupted: "interrupted",
  failed: "failed",
} as const;

const resultText: Partial<Record<HostRun["status"], string>> = {
  completed: "Codex turn completed",
  interrupted: "Execution interrupted",
  failed: "Codex could not complete the execution",
  unknown: "Codex did not confirm the execution outcome. Review its saved history before retrying.",
};

export class HostRunner {
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<Listener>();
  private readonly activityListeners = new Set<Listener>();
  private revoked = false;
  private closing: Promise<void> | undefined;

  private constructor(
    readonly state: HostState,
    private readonly binary: string,
  ) {}

  static async open(options: { directory: string; codexBinary?: string }): Promise<HostRunner> {
    const binary = options.codexBinary ?? "codex";
    await verifyCodexBinary(binary);
    const state = await HostState.open(options.directory);
    const runner = new HostRunner(state, binary);
    try {
      // The RPC may have reached Codex before the process died. Only a strictly pre-submission
      // receipt remains eligible for a retry.
      for (const run of state.active()) runner.update(run.executionId, "unknown");
      return runner;
    } catch (error) {
      state.close();
      throw error;
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeActivity(listener: Listener): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  status(executionId: string): HostRun | undefined {
    return this.state.run(executionId);
  }

  sessionStatus(sessionId: string): "running" | "idle" {
    return this.state.active(sessionId).length === 0 ? "idle" : "running";
  }

  models() {
    return codexModels(this.binary);
  }

  dispatch(input: HostDispatch): Promise<HostRun> {
    if (this.revoked || this.closing)
      return Promise.reject(new Error("Host execution is disabled"));
    const receipt = this.state.accept(input, now());
    if (receipt.status !== "accepted") return Promise.resolve(receipt);
    return this.serial(input.sessionId, async () => {
      const run = this.requireRun(input.executionId);
      if (run.status !== "accepted") return run;
      if (this.revoked || this.closing) return this.update(input.executionId, "interrupted");
      return this.submit(input);
    });
  }

  async timeline(executionId: string, after: number, limit = 50): Promise<HostTimelinePage> {
    return this.state.timeline(executionId, after, timelineLimit(after, limit));
  }

  async historicalTimeline(
    executionId: string,
    binding: HistoricalBinding,
    after: number,
    pageSize = 50,
  ): Promise<HostTimelinePage> {
    const limit = timelineLimit(after, pageSize);
    const expired: HostTimelinePage = {
      status: "expired",
      events: [],
      cursor: after,
      hasMore: false,
      live: false,
    };
    const server = await CodexAppServer.open({ binary: this.binary });
    try {
      const response = threadSchema.parse(
        await server.request("thread/read", { threadId: binding.threadId, includeTurns: false }),
      );
      const thread = response.thread;
      const workspace = await existingDirectory(binding.cwd).catch(() => undefined);
      const threadWorkspace = await existingDirectory(thread.cwd).catch(() => undefined);
      if (
        thread.id !== binding.threadId ||
        workspace === undefined ||
        threadWorkspace !== workspace
      )
        return expired;
      const selected = await readSavedTurn(server, executionId, binding);
      if (!selected) return expired;
      const { turn, from } = selected;
      const events: HostTimelineEvent[] = [];
      const append = (type: HostTimelineEvent["type"], content: string, timestamp: number | null) =>
        events.push({
          executionId,
          turnId: turn.id,
          cursor: events.length + 1,
          type,
          text: content,
          timestamp: new Date(timestamp ?? (turn.startedAt ?? 0) * 1000).toISOString(),
          source: "codex",
        });
      const item = turn.items[from];
      if (item?.type === "userMessage") append("prompt", savedPrompt(item), itemTime(item));
      let containsLaterInput = false;
      for (const visible of turn.items.slice(from + 1)) {
        if (visible.type === "userMessage") {
          containsLaterInput = true;
          break;
        }
        const entry = visibleItem(visible, true);
        if (entry) append(entry.type, entry.text, itemTime(visible));
      }
      if (!containsLaterInput && turn.status !== "inProgress") {
        const result = resultText[turn.status];
        if (result)
          append("result", result, turn.completedAt === null ? null : turn.completedAt * 1000);
      }
      const page = events.slice(after, after + limit);
      return {
        status: "available",
        events: page,
        cursor: page.at(-1)?.cursor ?? after,
        hasMore: after + page.length < events.length,
        live: false,
      };
    } catch (error) {
      if (error instanceof CodexRpcError) return expired;
      throw error;
    } finally {
      await server.close();
    }
  }

  async interrupt(
    executionId: string,
    { finalOwner = false, sessionId }: { finalOwner?: boolean; sessionId?: string } = {},
  ): Promise<HostRun | undefined> {
    const receipt = this.status(executionId);
    const owner = receipt?.sessionId ?? sessionId;
    if (owner === undefined || (sessionId !== undefined && owner !== sessionId)) return undefined;
    if (receipt === undefined && !finalOwner) return undefined;
    return this.serial(owner, () => this.interruptSession(owner, executionId, finalOwner));
  }

  private async interruptSession(
    sessionId: string,
    executionId: string,
    finalOwner: boolean,
  ): Promise<HostRun | undefined> {
    let run = this.status(executionId);
    if (run !== undefined && run.sessionId !== sessionId) return undefined;
    if (run?.status === "accepted") run = this.update(executionId, "interrupted");
    // A final web owner may be canceled before sending its prompt. The web service authorizes
    // stopping any remaining native work in this session only after all web invocations settle.
    if (!finalOwner && (run?.status !== "running" || run.turnId === null)) return run;
    if (!finalOwner && run?.turnId && this.state.active(sessionId, run.turnId).length > 1)
      return this.update(executionId, "interrupted");

    const runtime = this.runtimes.get(sessionId);
    if (!runtime || runtime.turnId === null || (run?.turnId && run.turnId !== runtime.turnId)) {
      return run?.status === "running" ? this.update(executionId, "unknown") : run;
    }
    await this.interruptNativeTurn(runtime, runtime.turnId);
    return this.status(executionId);
  }

  private async interruptNativeTurn(runtime: SessionRuntime, turnId: string): Promise<void> {
    try {
      await runtime.server.request("turn/interrupt", { threadId: runtime.threadId, turnId }, 8_000);
    } catch {
      if (runtime.turnId === turnId) await runtime.server.close();
    }
  }

  async interruptAll(): Promise<void> {
    this.revoked = true;
    await Promise.all(
      [...this.runtimes.keys()].map((sessionId) =>
        this.serial(sessionId, async () => {
          const runtime = this.runtimes.get(sessionId);
          if (!runtime) return;
          if (runtime.turnId !== null) {
            await runtime.server
              .request(
                "turn/interrupt",
                {
                  threadId: runtime.threadId,
                  turnId: runtime.turnId,
                },
                8_000,
              )
              .catch(() => {});
          }
          for (const run of this.state.active(sessionId))
            this.update(run.executionId, "interrupted");
          await runtime.server.close();
        }),
      ),
    );
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    // Closing stdio bounds shutdown even if a provider response is pending. Await all queued
    // operations so a late callback cannot access the closed state store.
    this.revoked = true;
    const providers = [...this.runtimes.values()];
    await Promise.all(providers.map(({ server }) => server.close()));
    await Promise.allSettled(this.queues.values());
    this.state.close();
  }

  private async submit(input: HostDispatch): Promise<HostRun> {
    const validation = validateCodexOptions(input.options);
    if (!validation.valid) {
      return this.update(input.executionId, "failed", undefined, validation.issues[0]?.message);
    }
    if (!validateCodexEnvironment(input.options.env)) {
      return this.update(
        input.executionId,
        "failed",
        undefined,
        "Workflow environment overrides a host launcher variable",
      );
    }

    let runtime = this.runtimes.get(input.sessionId);
    if (!runtime || runtime.turnId === null) {
      await runtime?.server.close();
      try {
        runtime = await this.openSession(input);
      } catch (error) {
        const message =
          error instanceof WorkspaceUnavailable
            ? error.message
            : "Could not open the Codex thread on its owning host";
        return this.update(input.executionId, "failed", undefined, message);
      }
    }
    if (this.revoked || this.closing) {
      await runtime.server.close();
      return this.update(input.executionId, "interrupted");
    }

    const activeTurn = runtime.turnId;
    runtime.submitting = { executionId: input.executionId, steer: activeTurn !== null };
    // Persist the precise send boundary, thread identity, and expected existing turn before
    // writing to Codex's stdin. The response and matching notifications can both confirm receipt.
    this.state.transaction(() => {
      this.state.bindThread(input.sessionId, runtime.threadId, runtime.cwd);
      this.state.update(
        input.executionId,
        "submitting",
        now(),
        { threadId: runtime.threadId },
        null,
      );
    });
    this.emit(this.requireRun(input.executionId));
    return this.submitTurn(input, runtime, activeTurn);
  }

  private async submitTurn(
    input: HostDispatch,
    runtime: SessionRuntime,
    activeTurn: string | null,
  ): Promise<HostRun> {
    const params = {
      threadId: runtime.threadId,
      clientUserMessageId: input.executionId,
      input: [{ type: "text", text: input.prompt, text_elements: [] }],
    };
    try {
      if (activeTurn !== null) {
        try {
          const response = z
            .object({ turnId: z.literal(activeTurn) })
            .parse(
              await runtime.server.request("turn/steer", { ...params, expectedTurnId: activeTurn }),
            );
          return this.confirm(input.executionId, runtime, response.turnId);
        } catch (error) {
          // App Server checks this precondition before queuing input. We can start a new
          // turn only after the original terminal notification has also established idle state.
          if (
            !(
              error instanceof CodexRpcError &&
              error.code === -32600 &&
              error.message === "no active turn to steer" &&
              runtime.turnId === null
            )
          )
            throw error;
          runtime.submitting = { executionId: input.executionId, steer: false };
        }
      }
      const response = z.object({ turn: turnSchema }).parse(
        await runtime.server.request("turn/start", {
          ...params,
          ...(input.options.model === undefined ? {} : { model: input.options.model }),
          ...(input.options.thinkingOptionId === undefined ||
          input.options.thinkingOptionId === "default"
            ? {}
            : { effort: input.options.thinkingOptionId }),
        }),
      );
      const run = this.confirm(input.executionId, runtime, response.turn.id);
      if (response.turn.status !== "inProgress")
        this.complete(input.sessionId, runtime, response.turn);
      return this.status(input.executionId) ?? run;
    } catch (error) {
      const run = this.requireRun(input.executionId);
      if (run.status !== "submitting") return run;
      if (error instanceof CodexRpcError && error.code === -32602) {
        return this.update(
          input.executionId,
          "failed",
          undefined,
          "Codex rejected the submitted input",
        );
      }
      return this.update(input.executionId, "unknown");
    } finally {
      if (runtime.submitting?.executionId === input.executionId) delete runtime.submitting;
      this.closeIdle(input.sessionId, runtime);
    }
  }

  private async openSession(input: HostDispatch): Promise<SessionRuntime> {
    const existingThread = this.state.thread(input.sessionId);
    const binding = existingThread ?? input.migrated;
    let cwd: string;
    try {
      cwd = binding
        ? await existingDirectory(binding.cwd)
        : await prepareWorkspace(this.state.directory, input.sessionId, input.options);
    } catch (error) {
      throw new WorkspaceUnavailable(
        error instanceof Error ? error.message : "Workspace unavailable",
      );
    }
    if (binding && cwd !== binding.cwd)
      throw new WorkspaceUnavailable("The recorded Codex workspace path changed");

    let runtime: SessionRuntime | undefined;
    const server = await CodexAppServer.open({
      binary: this.binary,
      cwd,
      env: input.options.env,
      onNotification: (method, params) => {
        if (runtime) this.receive(input.sessionId, runtime, method, params);
      },
      onClose: () => {
        if (runtime) this.disconnected(input.sessionId, runtime);
      },
    });
    try {
      if (input.migrated && !existingThread) {
        const saved = threadSchema.parse(
          await server.request("thread/read", {
            threadId: input.migrated.threadId,
            includeTurns: false,
          }),
        ).thread;
        if (saved.id !== input.migrated.threadId || (await existingDirectory(saved.cwd)) !== cwd)
          throw new WorkspaceUnavailable(
            "The migrated Codex thread does not match its saved workspace",
          );
      }
      const settings = codexThreadSettings(input.options, cwd);
      const response = threadSchema.parse(
        binding
          ? await server.request("thread/resume", {
              threadId: binding.threadId,
              excludeTurns: true,
              ...settings,
            })
          : await server.request("thread/start", { ...settings, ephemeral: false }),
      );
      if (binding && response.thread.id !== binding.threadId)
        throw new WorkspaceUnavailable("Codex returned a different thread");
      if (response.thread.status.type === "active")
        throw new WorkspaceUnavailable(
          "The saved Codex thread is already active outside this daemon",
        );
      if ((await existingDirectory(response.thread.cwd)) !== cwd)
        throw new WorkspaceUnavailable("Codex returned a different workspace");
      runtime = { server, cwd, threadId: response.thread.id, turnId: null, lastActivityAt: 0 };
      this.runtimes.set(input.sessionId, runtime);
      return runtime;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  private receive(
    sessionId: string,
    runtime: SessionRuntime,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (this.runtimes.get(sessionId) !== runtime || params["threadId"] !== runtime.threadId) return;
    if (method === "turn/started" || method === "turn/completed") {
      const parsed = turnNotice.safeParse(params);
      if (!parsed.success) return;
      const { turn } = parsed.data;
      if (runtime.submitting && !runtime.submitting.steer)
        this.confirm(runtime.submitting.executionId, runtime, turn.id);
      if (method === "turn/completed") this.complete(sessionId, runtime, turn);
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const parsed = itemNotice.safeParse(params);
      if (parsed.success)
        this.receiveItem(sessionId, runtime, parsed.data, method === "item/completed");
    } else if (
      method === "item/agentMessage/delta" ||
      method === "item/commandExecution/outputDelta" ||
      method === "item/reasoning/textDelta" ||
      method === "item/reasoning/summaryTextDelta"
    ) {
      const turnId = params["turnId"];
      if (typeof turnId === "string" && Date.now() - runtime.lastActivityAt >= 1000)
        this.reportActivity(runtime, this.state.active(sessionId, turnId));
    }
  }

  private receiveItem(
    sessionId: string,
    runtime: SessionRuntime,
    { turnId, item }: z.infer<typeof itemNotice>,
    complete: boolean,
  ): void {
    const pending = runtime.submitting;
    if (pending && item.type === "userMessage" && item["clientId"] === pending.executionId)
      this.confirm(pending.executionId, runtime, turnId);
    const runs = this.state.active(sessionId, turnId);
    const entry = visibleItem(item, complete);
    if (entry && runs.length > 0) {
      const timestamp = now();
      this.state.transaction(() => {
        for (const run of runs) {
          this.state.event(
            { executionId: run.executionId, turnId, timestamp, source: "codex", ...entry },
            `${turnId}:${item.id}:${complete ? "completed" : "started"}`,
          );
        }
      });
    }
    this.reportActivity(runtime, runs);
  }

  private reportActivity(runtime: SessionRuntime, runs: HostRun[]): void {
    const timestamp = Date.now();
    if (runs.length === 0 || timestamp - runtime.lastActivityAt < 1000) return;
    runtime.lastActivityAt = timestamp;
    for (const run of runs) this.emit(run, this.activityListeners);
  }

  private complete(
    sessionId: string,
    runtime: SessionRuntime,
    turn: z.infer<typeof turnSchema>,
  ): void {
    if (turn.status === "inProgress") return;
    if (runtime.turnId === turn.id) runtime.turnId = null;
    for (const run of this.state.active(sessionId, turn.id))
      this.update(run.executionId, terminalStatuses[turn.status]);
    this.closeIdle(sessionId, runtime);
  }

  private confirm(executionId: string, runtime: SessionRuntime, turnId: string): HostRun {
    const receipt = this.requireRun(executionId);
    if (receipt.status !== "submitting") return receipt;
    runtime.turnId = turnId;
    return this.update(executionId, "running", { threadId: runtime.threadId, turnId });
  }

  private disconnected(sessionId: string, runtime: SessionRuntime): void {
    if (this.runtimes.get(sessionId) !== runtime) return;
    this.runtimes.delete(sessionId);
    for (const run of this.state.active(sessionId)) this.update(run.executionId, "unknown");
  }

  private closeIdle(sessionId: string, runtime: SessionRuntime): void {
    if (runtime.turnId !== null || runtime.submitting || this.revoked) return;
    // Callers in a serialized operation cannot await work enqueued behind themselves.
    void this.serial(sessionId, async () => {
      if (this.runtimes.get(sessionId) === runtime && runtime.turnId === null)
        await runtime.server.close();
    }).catch(() => {});
  }

  private serial<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const pending = this.queues.get(sessionId);
    const current = pending ? pending.then(work, work) : Promise.resolve().then(work);
    this.queues.set(sessionId, current);
    const clear = () => {
      if (this.queues.get(sessionId) === current) this.queues.delete(sessionId);
    };
    void current.then(clear, clear);
    return current;
  }

  private requireRun(executionId: string): HostRun {
    const run = this.status(executionId);
    if (!run) throw new Error("Host run state is unavailable");
    return run;
  }

  private update(
    executionId: string,
    status: HostRun["status"],
    binding?: { threadId: string; turnId?: string },
    error?: string,
  ): HostRun {
    const timestamp = now();
    const result = error ?? resultText[status];
    const run = this.state.transaction(() => {
      const current = this.state.update(
        executionId,
        status,
        timestamp,
        binding,
        status === "failed" || status === "unknown" ? (result ?? null) : null,
      );
      if (result !== undefined) {
        this.state.event(
          {
            executionId,
            turnId: current.turnId,
            timestamp,
            type: "result",
            text: result,
            source: "host",
          },
          `result:${status}`,
        );
      }
      return current;
    });
    this.emit(run);
    return run;
  }

  private emit(run: HostRun, listeners = this.listeners): void {
    for (const listener of listeners) listener(run);
  }
}

class WorkspaceUnavailable extends Error {}

function now(): string {
  return new Date().toISOString();
}

function timelineLimit(after: number, limit: number): number {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error("Invalid timeline page");
  return Math.min(limit, 100);
}

function savedPrompt(item: Item): string {
  const content = z.array(z.looseObject({ type: z.string() })).safeParse(item["content"]);
  if (!content.success) return "";
  return content.data
    .filter(({ type }) => type === "text")
    .map((part) => (typeof part["text"] === "string" ? part["text"] : ""))
    .join("\n");
}

function itemTime(item: Item): number | null {
  const timestamp = item["completedAtMs"] ?? item["startedAtMs"];
  return typeof timestamp === "number" ? timestamp : null;
}

function savedClientId(item: Item): unknown {
  return item["clientId"] ?? item["client_id"] ?? item["clientUserMessageId"];
}

function matchesSavedPrompt(
  item: Item,
  executionId: string,
  { promptSha256, requiresExecutionPrefix }: HistoricalBinding,
): boolean {
  if (promptSha256 === undefined || savedClientId(item)) return false;
  const prompt = savedPrompt(item);
  if (!prompt) return false;
  const legacyPrefix = `Hub execution: ${executionId}\nUse this executionId for Hub tool calls for this request.\n\n`;
  const prefixed = prompt.startsWith(legacyPrefix);
  if (requiresExecutionPrefix && !prefixed) return false;
  const submitted = prefixed ? prompt.slice(legacyPrefix.length) : prompt;
  if (createHash("sha256").update(submitted).digest("hex") === promptSha256) return true;

  // Old Discord-enabled dispatches added a generated link ahead of the saved launch prompt.
  const discord =
    /^When sharing this session in Discord, use \[Open in Paseo\]\((https:\/\/[^)\s]+)\)\.\n\n/u.exec(
      submitted,
    );
  const url = discord?.[1] ? URL.parse(discord[1]) : null;
  if (!discord || url?.pathname !== "/open/executions/" + executionId || url.search || url.hash)
    return false;
  return (
    createHash("sha256").update(submitted.slice(discord[0].length)).digest("hex") === promptSha256
  );
}

async function readSavedTurn(
  server: CodexAppServer,
  executionId: string,
  binding: HistoricalBinding,
): Promise<{ turn: SavedTurn; from: number } | undefined> {
  let match: { turn: SavedTurn; from: number } | undefined;
  let duplicate = false;
  function scan(turns: SavedTurn[]) {
    for (const turn of turns) {
      if (binding.turnId !== undefined && turn.id !== binding.turnId) continue;
      const candidates = turn.items.flatMap((item, index) =>
        item.type === "userMessage" ? [{ item, index }] : [],
      );
      const clientId = candidates.find(({ item }) => savedClientId(item) === executionId);
      if (clientId) return { turn, from: clientId.index };
      if (binding.turnId === turn.id && candidates.length === 1 && candidates[0])
        return { turn, from: candidates[0].index };
      for (const { item, index } of candidates) {
        if (!matchesSavedPrompt(item, executionId, binding)) continue;
        if (match !== undefined) duplicate = true;
        else match = { turn, from: index };
      }
    }
    return undefined;
  }

  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let pageNumber = 0; pageNumber < 32; pageNumber++) {
    let page: z.infer<typeof savedPageSchema>;
    try {
      page = savedPageSchema.parse(
        await server.request("thread/turns/list", {
          threadId: binding.threadId,
          cursor,
          itemsView: "full",
          limit: 20,
        }),
      );
    } catch (error) {
      if (!(error instanceof CodexRpcError) || cursor !== null) throw error;
      // Older rollouts can be read before native pagination is available.
      const legacy = z
        .object({
          thread: z.object({ turns: z.array(savedTurnSchema) }),
        })
        .parse(
          await server.request("thread/read", { threadId: binding.threadId, includeTurns: true }),
        );
      return scan(legacy.thread.turns) ?? (duplicate ? undefined : match);
    }
    const exact = scan(page.data);
    if (exact) return exact;
    cursor = page.nextCursor;
    if (cursor === null) return duplicate ? undefined : match;
    if (seen.has(cursor)) return undefined;
    seen.add(cursor);
  }
  return undefined;
}

function text(value: unknown, max = 12_000): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function visibleItem(
  item: Item,
  complete: boolean,
): { type: "message" | "tool"; text: string } | undefined {
  if (item.type === "agentMessage" || item.type === "plan") {
    const message = text(item["text"]);
    return complete && message ? { type: "message", text: message } : undefined;
  }
  let description: string;
  switch (item.type) {
    case "commandExecution":
      description = [text(item["command"], 2_000), complete ? text(item["aggregatedOutput"]) : ""]
        .filter(Boolean)
        .join("\n");
      break;
    case "mcpToolCall":
      description = `${text(item["server"], 128)}.${text(item["tool"], 128)}`;
      if (complete && item["result"] !== undefined && item["result"] !== null)
        description += "\n" + text(JSON.stringify(item["result"]));
      break;
    case "dynamicToolCall":
    case "collabAgentToolCall":
      description = text(item["tool"], 2_000);
      break;
    case "fileChange":
      description = "File change";
      break;
    case "webSearch":
      description = `Web search: ${text(item["query"], 2_000)}`;
      break;
    default:
      return undefined;
  }
  if (!description) return undefined;
  return { type: "tool", text: complete ? description : `Started: ${description}` };
}
