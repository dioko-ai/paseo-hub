import { z } from "zod";
import { DAEMON_TIMELINE_PAGE_SIZE } from "./timeline-contract.js";
import { HubExecutionAgentSnapshotSchema } from "../hub/protocol.js";
import { AgentConfigApplySchema, DaemonCreateAgentOptionsSchema } from "./protocol.js";

export const DAEMON_ID_HEADER = "x-carniceria-daemon-id";
export const DAEMON_PROTOCOL_HEADER = "x-carniceria-protocol";
export const DAEMON_PROTOCOL_VERSION = 1;
export const DAEMON_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const DAEMON_MAX_PENDING_REQUESTS = 128;

const version = z.literal(DAEMON_PROTOCOL_VERSION);
const id = z.uuid();
const requestId = z.uuid();
const timestamp = z.iso.datetime({ offset: true });

export const AgentSnapshotSchema = z.object({
  id,
  workspaceId: id,
  status: HubExecutionAgentSnapshotSchema.shape.status,
  archivedAt: timestamp.nullable().optional(),
});

export const DaemonRunSchema = z.object({
  executionId: id,
  sessionId: id,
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
  startedAt: timestamp,
  updatedAt: timestamp,
  error: z.string().nullable(),
});
export type DaemonRun = z.infer<typeof DaemonRunSchema>;

const OperationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("session.create"),
    sessionId: id,
    options: DaemonCreateAgentOptionsSchema,
  }),
  z.object({ op: z.literal("session.get"), sessionId: id }),
  z.object({
    op: z.literal("session.resume"),
    sessionId: id,
    options: DaemonCreateAgentOptionsSchema,
  }),
  z.object({ op: z.literal("session.configure"), sessionId: id, config: AgentConfigApplySchema }),
  z.object({ op: z.literal("session.restore"), sessionId: id }),
  z.object({ op: z.literal("session.archive"), sessionId: id, executionId: id.optional() }),
  z.object({
    op: z.literal("execution.dispatch"),
    sessionId: id,
    executionId: id,
    prompt: z.string(),
  }),
  z.object({
    op: z.literal("execution.interrupt"),
    sessionId: id,
    executionId: id,
    finalOwner: z.boolean().optional(),
  }),
  z.object({ op: z.literal("execution.status"), sessionId: id, executionId: id }),
  z.object({
    op: z.literal("execution.timeline"),
    executionId: id,
    after: z.int().nonnegative(),
    limit: z.int().positive().max(DAEMON_TIMELINE_PAGE_SIZE),
  }),
  z.object({
    op: z.literal("catalog.providers"),
    cwd: z.string().optional(),
    refresh: z.boolean().optional(),
  }),
  z.object({ op: z.literal("catalog.projects") }),
  z.object({
    op: z.literal("catalog.validate"),
    cwd: z.string(),
    provider: z.string(),
    model: z.string().optional(),
    mode: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    options: z.record(z.string(), z.json()).optional(),
  }),
]);
export type DaemonOperation = z.infer<typeof OperationSchema>;

export const DaemonRequestSchema = z.object({
  v: version,
  type: z.literal("request"),
  requestId,
  operation: OperationSchema,
});
export type DaemonRequest = z.infer<typeof DaemonRequestSchema>;

export const DaemonResponseSchema = z.object({
  v: version,
  type: z.literal("response"),
  requestId,
  result: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: z.unknown() }),
    z.object({
      ok: z.literal(false),
      code: z.enum([
        "session_not_found",
        "session_options_conflict",
        "provider_submission_unknown",
        "invalid_configuration",
        "request_failed",
        "request_limit_exceeded",
        "response_limit_exceeded",
      ]),
    }),
  ]),
});
export const DaemonInboundSchema = z.discriminatedUnion("type", [
  z.object({ v: version, type: z.literal("ready") }),
  DaemonResponseSchema,
  z.object({ v: version, type: z.literal("execution.status"), run: DaemonRunSchema }),
  z.object({ v: version, type: z.literal("execution.activity"), executionId: id, sessionId: id }),
]);
