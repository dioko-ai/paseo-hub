import { z } from "zod";
import type { DaemonTimelinePage } from "./timeline-contract.js";
export type { DaemonTimelineEntry, DaemonTimelinePage } from "./timeline-contract.js";
import { WorktreeTargetSchema } from "../config/compiler.js";
import type { CompiledAgent } from "../config/compiler.js";
import type {
  HubExecutionAgentSnapshot,
  HubExecutionAgentStreamEvent,
  HubProviderSnapshot,
} from "../hub/protocol.js";

const McpHttpServerConfigSchema = z.object({
  type: z.literal("http"),
  url: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const DaemonCreateAgentOptionsSchema = z.object({
  provider: z.string(),
  title: z.string().optional(),
  workspaceTitle: z.string().optional(),
  background: z.boolean().optional(),
  mode: z.string().optional(),
  model: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  providerOptions: z.record(z.string(), z.json()).optional(),
  toolPolicy: z
    .object({
      preapproved: z
        .array(
          z.object({
            kind: z.literal("mcp"),
            server: z.literal("hub"),
            tool: z.string(),
          }),
        )
        .readonly(),
    })
    .optional(),
  cwd: z.string(),
  env: z.record(z.string(), z.string()),
  mcpServers: z.record(z.string(), McpHttpServerConfigSchema).optional(),
  worktree: WorktreeTargetSchema.optional(),
});
export type DaemonCreateAgentOptions = z.infer<typeof DaemonCreateAgentOptionsSchema>;
export type ToolPolicy = NonNullable<DaemonCreateAgentOptions["toolPolicy"]>;
export type McpToolRef = ToolPolicy["preapproved"][number];
export type McpHttpServerConfig = z.infer<typeof McpHttpServerConfigSchema>;

export const AgentConfigApplySchema = z.object({
  modeId: z.string().optional(),
  modelId: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
});
export type AgentConfigApply = z.infer<typeof AgentConfigApplySchema>;

export const MAX_EXPLICIT_AGENT_TITLE_CHARS = 200;

export type DaemonTimelineItem = Extract<
  HubExecutionAgentStreamEvent,
  { type: "timeline" }
>["item"];

export type DaemonAgentStreamEvent = HubExecutionAgentStreamEvent;

export interface DaemonAgentStreamDaemonEvent {
  type: "agent_stream";
  executionId: string;
  agentId: string;
  event: DaemonAgentStreamEvent;
  timestamp: string;
}

export interface DaemonAgentUpdateEvent {
  type: "agent_update";
  executionId: string;
  agentId: string;
  agent: HubExecutionAgentSnapshot;
  timestamp: string;
  turnCompleted?: true;
}

export type DaemonEvent = DaemonAgentStreamDaemonEvent | DaemonAgentUpdateEvent;

export interface AgentValidationIssue {
  path: readonly (string | number)[];
  message: string;
}

export type AgentValidationVerdict =
  | { valid: true }
  | { valid: false; issues: readonly AgentValidationIssue[] };

/** A project the daemon has open: the name it goes by there, and where it lives on that machine. */
export interface DaemonProject {
  id: string;
  name: string;
  rootPath: string;
}

export interface DaemonConnection {
  agents: import("./agents/index.js").AgentConnection;
  readTimeline?(
    executionId: string,
    options: { after?: number; limit?: number; signal?: AbortSignal },
  ): Promise<DaemonTimelinePage>;
  getProviderSnapshot(options: { cwd?: string }): Promise<HubProviderSnapshot>;
  refreshProviderSnapshot(options: { cwd?: string; providers?: string[] }): Promise<void>;
  /** The daemon's open projects. Empty when the daemon does not share them with Hub. */
  listProjects(): Promise<readonly DaemonProject[]>;
  /** The daemon's own answer about whether it can run this agent as configured in `cwd`. */
  validateAgentConfiguration(
    agent: CompiledAgent,
    options: { cwd: string },
  ): Promise<AgentValidationVerdict>;
}

/** The live daemon connections this Hub process holds. */
export interface DaemonConnections {
  connection(daemonId: string): DaemonConnection | undefined;
  /** The daemons `connection` answers for: connected, ready, and allowed to execute. */
  dispatchableDaemonIds(): readonly string[];
}

/** A durable daemon request may have succeeded before its acknowledgement was lost. */
export class DaemonResponseLostError extends Error {
  constructor(readonly retryAfterMs = 0) {
    super("daemon response was lost");
    this.name = "DaemonResponseLostError";
  }
}
