import { executionLinkUrl } from "../agent-executions/link.js";
import { parseConnectionTemplate } from "../config/connection-template.js";
import { createHash } from "node:crypto";
import type { Database, AgentExecutionRecord } from "../db/types.js";
import {
  DEFAULT_STARTUP_TIMEOUT_MS,
  type LaunchMachineIntent,
} from "../dispatcher/launch-machine-intent.js";
import type { DaemonCreateAgentOptions } from "../daemons/protocol.js";
import type { AgentConnection, AgentEvent } from "../daemons/agents/index.js";
import {
  executionToolDefinitions,
  type OutputExecutorRegistry,
} from "../execution-capabilities/outputs.js";
import {
  deriveAgentExecutionCompletionToken,
  hashAgentExecutionCompletionToken,
} from "../agent-executions/completion-token.js";
import type { AgentModelSettings, AgentSessionAction, AgentSessionRecord } from "./types.js";
export type { AgentSessionRecord, AgentSessionAction } from "./types.js";

export class AgentSessionError extends Error {}

/** Owns session selection, delivery, and cleanup under the same existing database lock. */
export class AgentSessions {
  constructor(
    private readonly database: Database,
    private readonly secret: string,
    private readonly publicBaseUrl: string,
    private readonly outputs: OutputExecutorRegistry,
    private readonly now: () => number = Date.now,
  ) {}

  async dispatch(input: {
    executionId: string;
    intent: LaunchMachineIntent;
    connection: AgentConnection;
    createOptions: () => Promise<DaemonCreateAgentOptions>;
    onEvent: (event: AgentEvent) => void;
  }): Promise<{
    agentId: string;
    unsubscribe: () => void;
    action: "created" | "continued" | "restored";
  }> {
    const incoming = await this.database.findAgentExecutionById(input.executionId);
    if (!incoming || !isActive(incoming)) throw new AgentSessionError("execution_terminal");
    const policy = input.intent.continuation;
    const startupTimeoutMs = input.intent.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const continuationKey = policy?.key ?? null;
    const projectId = input.intent.projectId;
    const lockId = deriveSessionId(projectId, continuationKey ?? `execution:${input.executionId}`);
    const findSession = async () => {
      const execution = await this.database.findAgentExecutionById(input.executionId);
      if (execution?.agentSessionId)
        return this.database.findAgentSession(execution.agentSessionId);
      return continuationKey === null
        ? this.database.findAgentSession(
            deriveSessionId(projectId, `execution:${input.executionId}`),
          )
        : this.database.findAgentSessionByKey(projectId, continuationKey);
    };
    const isFinishedCredentialedSession = async (session: AgentSessionRecord) => {
      const executions = await this.database.listAgentSessionExecutions(session.id);
      return (
        executions.length > 0 &&
        !executions.some(isActive) &&
        executions.some(
          (execution) =>
            execution.launchIntent !== null && hasTemporaryCredentials(execution.launchIntent),
        )
      );
    };
    // External credential minting must not hold a database connection open during shutdown.
    const storedSession = await findSession();
    const options =
      !storedSession || (await isFinishedCredentialedSession(storedSession))
        ? await input.createOptions()
        : undefined;
    const dispatched = await this.database.withAdvisoryLock(`agent-session:${lockId}`, async () => {
      const tools = executionToolDefinitions(
        input.intent.outputSchema,
        this.outputs.materialize(input.intent.allowOutputs, input.intent.outputContext),
        input.intent.tools,
      );
      let session = await findSession();
      if (session && (await isFinishedCredentialedSession(session))) {
        // Completion may have raced credential preparation. Retry outside the lock.
        if (!options) return undefined;
        await this.database.saveAgentSession({ ...session, continuationKey: null });
        session = undefined;
      }
      const id = session?.id ?? deriveSessionId(projectId, `execution:${input.executionId}`);
      const compatibility = fingerprint({
        settings: continuationSettings(policy?.compatibility, session),
        tools,
        grants: input.intent.tools,
      });
      await this.reconcileExistingSession(session, input, compatibility, startupTimeoutMs);
      if (!session) {
        if (!options) return undefined;
        const token = deriveAgentExecutionCompletionToken(this.secret, `session:${id}`);
        session = {
          id,
          projectId: input.intent.projectId,
          organizationId: input.intent.organizationId,
          continuationKey,
          daemonId: input.intent.environment.daemonId,
          agentId: null,
          workspaceId: null,
          compatibility,
          tools,
          capabilityTokenHash: hashAgentExecutionCompletionToken(token),
          creationOptions: {
            ...options,
            ...(policy === undefined
              ? {}
              : {
                  mcpServers: {
                    hub: {
                      type: "http",
                      url: new URL(`/agent-sessions/${id}/mcp`, this.publicBaseUrl).toString(),
                      headers: { Authorization: `Bearer ${token}` },
                    },
                  },
                }),
          },
        };
        await this.database.saveAgentSession(session);
      }
      const activeExecutions = (await this.database.listAgentSessionExecutions(id)).filter(
        (execution) => execution.status === "spawning" || execution.status === "running",
      );
      const modeId = await this.prepareModeChange(input, session, activeExecutions);
      const deadline = activeExecutions.reduce<number>(
        (earliest, execution) =>
          Math.min(earliest, execution.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY),
        Number.POSITIVE_INFINITY,
      );
      if (Number.isFinite(deadline))
        await this.database.limitAgentExecutionDeadline(input.executionId, new Date(deadline));
      await this.database.attachExecutionToSession(input.executionId, id);
      let action: AgentSessionAction = "continued";
      if (session.agentId === null) {
        const agent = await input.connection.create(id, session.creationOptions, startupTimeoutMs);
        session = { ...session, agentId: agent.id, workspaceId: agent.workspaceId };
        await this.database.saveAgentSession(session);
        action = "created";
        // A retry after a lost daemon response finds this agent; the first recorded action stays.
        await this.database.attachExecutionToSession(input.executionId, id, action);
      }
      if (session.agentId === null || session.workspaceId === null)
        throw new Error("Session agent is missing");
      const { agentId, workspaceId, daemonId } = session;
      action = await this.attachAgent(
        input,
        { sessionId: id, daemonId, agentId, workspaceId },
        action,
        startupTimeoutMs,
      );
      if (continuationKey !== null) {
        const execution = await this.requireDeliverableExecution(input.executionId);
        // The session action is recorded before send. A replay of that send must not reapply
        // older settings after a later arrival has already configured the agent.
        if (execution.agentSessionAction === null) {
          await this.applyAgentSettings(input, { ...session, agentId }, startupTimeoutMs, modeId);
        }
      }
      await this.database.attachExecutionToSession(input.executionId, id, action);
      const unsubscribe = await this.deliver(input, agentId, startupTimeoutMs);
      return { agentId, unsubscribe, action };
    });
    return dispatched ?? this.dispatch(input);
  }

  private async reconcileExistingSession(
    session: AgentSessionRecord | undefined,
    input: { intent: LaunchMachineIntent; connection: AgentConnection },
    compatibility: string,
    startupTimeoutMs: number,
  ): Promise<void> {
    if (session === undefined) return;
    if (session.compatibility !== compatibility) {
      throw new AgentSessionError(
        "Continuation settings differ from the existing agent; use a different key or choose a new agent",
      );
    }
    if (
      session.organizationId !== input.intent.organizationId ||
      session.daemonId !== input.intent.environment.daemonId
    ) {
      throw new AgentSessionError("continuation_host_mismatch");
    }
    // Imported sessions retain the original agent ID. The owning host initializes their metadata
    // before the web service reads their status or changes their settings.
    if (session.agentId !== null && session.agentId !== session.id) {
      await input.connection.resume?.(
        session.agentId,
        this.currentSessionOptions(session.creationOptions),
        startupTimeoutMs,
      );
    }
  }

  private currentSessionOptions(options: DaemonCreateAgentOptions): DaemonCreateAgentOptions {
    const hub = options.mcpServers?.["hub"];
    if (!hub) return options;
    const saved = new URL(hub.url);
    const current = new URL(this.publicBaseUrl);
    current.pathname = saved.pathname;
    current.search = saved.search;
    return {
      ...options,
      mcpServers: { ...options.mcpServers, hub: { ...hub, url: current.toString() } },
    };
  }

  /**
   * Points the execution at the session's agent, restoring the agent when it is archived.
   * A closed or failed agent interrupts only work it already holds: the agent was created for this
   * execution, possibly in a dispatch that lost its response, or this execution was already
   * running on it before a restart. Otherwise that state belongs to an earlier turn, and sending
   * the message resumes the agent from storage.
   */
  private async attachAgent(
    input: { executionId: string; intent: LaunchMachineIntent; connection: AgentConnection },
    agent: { sessionId: string; daemonId: string; agentId: string; workspaceId: string },
    action: "created" | "continued",
    startupTimeoutMs: number,
  ): Promise<AgentSessionAction> {
    const execution = await this.database.findAgentExecutionById(input.executionId);
    const opened =
      agent.sessionId === deriveSessionId(input.intent.projectId, `execution:${input.executionId}`);
    const held = action === "created" || opened || execution?.status === "running";
    await this.database.attachAgentToExecution(input.executionId, agent.daemonId, agent.agentId);
    const state = await input.connection.get(agent.agentId);
    if (state.archivedAt) {
      await input.connection.restore(agent.workspaceId, startupTimeoutMs, agent.agentId);
      return "restored";
    }
    if (held && (state.status === "closed" || state.status === "error"))
      throw new AgentSessionError("agent_interrupted");
    return action;
  }

  private async prepareModeChange(
    input: { executionId: string; intent: LaunchMachineIntent; connection: AgentConnection },
    session: AgentSessionRecord,
    activeExecutions: readonly AgentExecutionRecord[],
  ): Promise<string | undefined> {
    if (input.intent.continuation?.key == null || session.agentId === null) return undefined;
    const previous =
      session.appliedModeId === undefined ? session.creationOptions.mode : session.appliedModeId;
    const requested = input.intent.agent.mode;
    if (requested === previous) return undefined;
    const execution = await this.requireDeliverableExecution(input.executionId);
    if (execution.agentSessionAction !== null) return undefined;
    if (requested === undefined) {
      throw new AgentSessionError(
        "Choose an explicit agent mode or use a new continuation key to reset the mode",
      );
    }

    // Check before attaching the incoming execution so its failure cannot stop another turn.
    if (activeExecutions.some(({ id }) => id !== input.executionId)) {
      throw new AgentSessionError("Agent mode can only change after the current turn finishes");
    }
    const { status, archivedAt } = await input.connection.get(session.agentId);
    if (!archivedAt && status !== "idle" && status !== "closed" && status !== "error") {
      throw new AgentSessionError("Agent mode can only change after the current turn finishes");
    }
    return requested;
  }

  private async applyAgentSettings(
    input: { intent: LaunchMachineIntent; connection: AgentConnection },
    session: AgentSessionRecord & { agentId: string },
    startupTimeoutMs: number,
    modeId: string | undefined,
  ): Promise<void> {
    const desired: AgentModelSettings = {
      modelId: input.intent.agent.model ?? null,
      thinkingOptionId: input.intent.agent.thinkingOptionId ?? null,
    };
    const previous =
      session.modelSettings === undefined
        ? {
            modelId: session.creationOptions.model ?? null,
            thinkingOptionId: session.creationOptions.thinkingOptionId ?? null,
          }
        : session.modelSettings;
    const config = {
      ...(modeId === undefined ? {} : { modeId }),
      ...(desired.modelId === previous?.modelId ? {} : { modelId: desired.modelId }),
      ...(desired.thinkingOptionId === previous?.thinkingOptionId
        ? {}
        : { thinkingOptionId: desired.thinkingOptionId }),
    };
    if (Object.keys(config).length === 0) return;

    await this.database.saveAgentSession({
      ...session,
      modelSettings: null,
      ...(modeId === undefined ? {} : { appliedModeId: null }),
    });
    await input.connection.configure(session.agentId, config, startupTimeoutMs);
    await this.database.saveAgentSession({
      ...session,
      modelSettings: desired,
      ...(modeId === undefined ? {} : { appliedModeId: modeId }),
    });
  }

  private async requireDeliverableExecution(executionId: string): Promise<AgentExecutionRecord> {
    const execution = await this.database.findAgentExecutionById(executionId);
    if (!execution || !isActive(execution)) throw new AgentSessionError("execution_terminal");
    if (execution.deadlineAt !== null && execution.deadlineAt.getTime() <= this.now()) {
      throw new AgentSessionError("execution_deadline_exceeded");
    }
    return execution;
  }

  private async deliver(
    input: {
      executionId: string;
      intent: LaunchMachineIntent;
      connection: AgentConnection;
      onEvent: (event: AgentEvent) => void;
    },
    agentId: string,
    startupTimeoutMs: number,
  ): Promise<() => void> {
    const unsubscribe = await input.connection.watch(agentId, input.onEvent, input.executionId);
    try {
      const execution = await this.requireDeliverableExecution(input.executionId);
      const context: string[] = [];
      if (input.intent.continuation !== undefined) {
        context.push(
          `Hub execution: ${input.executionId}\nUse this executionId for Hub tool calls for this request.`,
        );
      }
      const grants = input.intent.tools;
      if (grants?.discord?.actions.includes("post")) {
        const url = executionLinkUrl(this.publicBaseUrl, execution);
        if (url !== undefined) {
          context.push(`When sharing this session in Discord, use [View run](${url}).`);
        }
      }
      await input.connection.send(
        agentId,
        input.executionId,
        [...context, input.intent.prompt].join("\n\n"),
        startupTimeoutMs,
      );
      return unsubscribe;
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }

  async control(
    execution: AgentExecutionRecord,
    connection: AgentConnection,
    action: "interrupt" | "archive",
  ): Promise<boolean> {
    if (!execution.agentSessionId) return true;
    const id = execution.agentSessionId;
    const session = await this.database.findAgentSession(id);
    if (!session?.agentId || !session.workspaceId) return false;
    const { agentId, workspaceId } = session;
    return this.database.withAdvisoryLock(sessionLock(session), async () => {
      const executions = await this.database.listAgentSessionExecutions(id);
      // A completed arrival cannot stop work belonging to a newer arrival.
      const hasOtherWork = executions.some(
        (item) => item.status === "spawning" || item.status === "running",
      );
      if (hasOtherWork) {
        // Only the Carniceria client scopes interruption to an individual invocation.
        if (connection.executionScopedControl === true && execution.status === "failed")
          await connection.control(agentId, workspaceId, "interrupt", execution.id);
        return true;
      }
      await connection.control(agentId, workspaceId, action, execution.id, true);
      return true;
    });
  }

  async releaseAuthority(
    execution: AgentExecutionRecord,
    release: (executionId: string) => Promise<void>,
  ): Promise<void> {
    const sessionId = execution.agentSessionId;
    const session =
      sessionId === null ? undefined : await this.database.findAgentSession(sessionId);
    const owners =
      sessionId === null || !session
        ? [execution.id]
        : await this.database.withAdvisoryLock(sessionLock(session), async () => {
            const executions = await this.database.listAgentSessionExecutions(sessionId);
            if (executions.some((item) => item.status === "spawning" || item.status === "running"))
              return [];
            return executions.map((item) => item.id);
          });
    // Revocation can call upstream services; do not keep a database lock while it runs.
    await Promise.all(owners.map(release));
  }

  async canResumeAuthority(
    execution: AgentExecutionRecord,
    available: (executionId: string) => Promise<boolean>,
  ): Promise<boolean> {
    if (execution.agentSessionId === null) return available(execution.id);
    const owners = await this.database.listAgentSessionExecutions(execution.agentSessionId);
    for (const owner of owners) {
      if (await available(owner.id)) return true;
    }
    return false;
  }
}

function deriveSessionId(projectId: string, key: string): string {
  const hex = createHash("sha256")
    .update(JSON.stringify(["agent-session", projectId, key]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
function continuationSettings(
  settings: NonNullable<LaunchMachineIntent["continuation"]>["compatibility"] | undefined,
  session: AgentSessionRecord | undefined,
) {
  if (!session || !settings?.agent) return settings;
  // The stored fingerprint describes the original creation options. Substitute only the
  // live-editable fields so saved sessions and creation receipts keep their original identity.
  return {
    ...settings,
    agent: {
      ...settings.agent,
      model: session.creationOptions.model,
      thinkingOptionId: session.creationOptions.thinkingOptionId,
      ...(settings.agent.mode === undefined ? {} : { mode: session.creationOptions.mode }),
    },
  };
}

function fingerprint(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
          : item,
      ),
    )
    .digest("hex");
}

function isActive(execution: AgentExecutionRecord): boolean {
  return execution.status === "spawning" || execution.status === "running";
}
function hasTemporaryCredentials(intent: LaunchMachineIntent): boolean {
  return (
    intent.github !== undefined ||
    Object.values({ ...intent.environment.env, ...intent.env }).some(
      (value) => parseConnectionTemplate(value).length > 0,
    )
  );
}
function sessionLock(session: AgentSessionRecord): string {
  return `agent-session:${session.continuationKey === null ? session.id : deriveSessionId(session.projectId, session.continuationKey)}`;
}
