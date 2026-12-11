import type { DaemonCreateAgentOptions } from "../daemons/protocol.js";
import type { OutputToolDefinition } from "../execution-capabilities/outputs.js";

export type AgentSessionAction = "created" | "continued" | "restored";

export interface AgentModelSettings {
  modelId: string | null;
  thinkingOptionId: string | null;
}

export interface AgentSessionRecord {
  id: string;
  organizationId: string;
  projectId: string;
  continuationKey: string | null;
  daemonId: string;
  agentId: string | null;
  workspaceId: string | null;
  compatibility: string;
  creationOptions: DaemonCreateAgentOptions;
  /** Desired model for the next idle turn. Null while the host configuration is unconfirmed. */
  modelSettings?: AgentModelSettings | null;
  /** Absent while using the creation mode. Null while a mode change is unconfirmed. */
  appliedModeId?: string | null;
  capabilityTokenHash: string;
  tools: readonly OutputToolDefinition[];
}
