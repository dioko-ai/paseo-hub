import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { AgentSnapshot } from "../daemons/agents/index.js";
import type { AgentConfigApply, DaemonCreateAgentOptions } from "../daemons/protocol.js";
import type { DaemonTimelinePage } from "../daemons/timeline-contract.js";
import { validateCodexOptions } from "./codex.js";
import type { HostRunner } from "./runner.js";
import type { HostSessionMetadata } from "./state.js";

const LegacyMapSchema = z.record(
  z.uuid(),
  z.object({
    threadId: z.uuid(),
    cwd: z.string().refine(isAbsolute),
    turnId: z.string().optional(),
    promptSha256: z.hash("sha256").optional(),
    requiresExecutionPrefix: z.boolean().optional(),
  }),
);
type LegacyMap = z.infer<typeof LegacyMapSchema>;
const MODEL_CACHE_MS = 5 * 60_000;

export class HostSessionError extends Error {
  constructor(
    readonly code:
      | "session_not_found"
      | "session_options_conflict"
      | "invalid_configuration"
      | "response_limit_exceeded",
  ) {
    super(code);
    this.name = "HostSessionError";
  }
}

export class HostSessions {
  private modelCatalog: ReturnType<HostRunner["models"]> | undefined;
  private modelCatalogExpiresAt = 0;

  private constructor(
    private readonly runner: HostRunner,
    private readonly legacySessions: LegacyMap,
    private readonly legacyExecutions: LegacyMap,
  ) {}

  static async open(directory: string, runner: HostRunner): Promise<HostSessions> {
    const [legacySessions, legacyExecutions] = await Promise.all([
      readLegacyMap(join(directory, "legacy-sessions.json")),
      readLegacyMap(join(directory, "legacy-executions.json")),
    ]);
    return new HostSessions(runner, legacySessions, legacyExecutions);
  }

  create(sessionId: string, options: DaemonCreateAgentOptions): AgentSnapshot {
    const fingerprint = fingerprintOptions(options);
    const existing = this.runner.state.getSessionMetadata(sessionId);
    if (existing === undefined) {
      validate(options);
      this.runner.state.saveSessionMetadata(sessionId, { options, fingerprint, archivedAt: null });
    } else if (existing.fingerprint !== fingerprint) {
      throw new HostSessionError("session_options_conflict");
    }
    return this.snapshot(sessionId);
  }

  resume(sessionId: string, options: DaemonCreateAgentOptions): void {
    if (this.runner.state.getSessionMetadata(sessionId)) return;
    const legacy = this.legacySessions[sessionId];
    if (!legacy) throw new HostSessionError("session_not_found");
    this.create(sessionId, options);
  }

  snapshot(sessionId: string): AgentSnapshot {
    const { archivedAt } = this.requireSession(sessionId);
    return {
      id: sessionId,
      workspaceId: sessionId,
      status: this.runner.sessionStatus(sessionId),
      archivedAt,
    };
  }

  // Codex steering uses the current native turn settings. The saved desired model and reasoning
  // apply when the runner opens the next idle turn in the same thread.
  configure(sessionId: string, config: AgentConfigApply): void {
    const current = this.requireSession(sessionId);
    const options = { ...current.options };
    if (config.modeId !== undefined) options.mode = config.modeId;
    if (config.modelId !== undefined) options.model = config.modelId ?? undefined;
    if (config.thinkingOptionId !== undefined)
      options.thinkingOptionId = config.thinkingOptionId ?? undefined;
    validate(options);
    this.runner.state.saveSessionMetadata(sessionId, { ...current, options });
  }

  restore(sessionId: string): boolean {
    const current = this.requireSession(sessionId);
    if (current.archivedAt === null) return false;
    this.runner.state.saveSessionMetadata(sessionId, { ...current, archivedAt: null });
    return true;
  }

  archive(sessionId: string): void {
    const current = this.requireSession(sessionId);
    if (current.archivedAt === null) {
      this.runner.state.saveSessionMetadata(sessionId, {
        ...current,
        archivedAt: new Date().toISOString(),
      });
    }
  }

  launch(sessionId: string): { options: DaemonCreateAgentOptions; migrated?: LegacyMap[string] } {
    const { options } = this.requireSession(sessionId);
    const migrated = this.legacySessions[sessionId];
    return migrated === undefined ? { options } : { options, migrated };
  }

  async timeline(executionId: string, after: number, limit: number): Promise<DaemonTimelinePage> {
    const current = await this.runner.timeline(executionId, after, limit);
    const legacy = this.legacyExecutions[executionId];
    if (current.status === "available" || legacy === undefined) return current;
    const { threadId, cwd, turnId, promptSha256, requiresExecutionPrefix } = legacy;
    return this.runner.historicalTimeline(
      executionId,
      {
        threadId,
        cwd,
        ...(turnId === undefined ? {} : { turnId }),
        ...(promptSha256 === undefined ? {} : { promptSha256 }),
        ...(requiresExecutionPrefix === undefined ? {} : { requiresExecutionPrefix }),
      },
      after,
      limit,
    );
  }

  models(refresh = false): ReturnType<HostRunner["models"]> {
    if (!refresh && this.modelCatalog && this.modelCatalogExpiresAt > Date.now()) {
      return this.modelCatalog;
    }
    const pending = this.runner.models().catch((error: unknown) => {
      if (this.modelCatalog === pending) this.modelCatalog = undefined;
      throw error;
    });
    this.modelCatalogExpiresAt = Date.now() + MODEL_CACHE_MS;
    this.modelCatalog = pending;
    return pending;
  }

  private requireSession(sessionId: string): HostSessionMetadata {
    const session = this.runner.state.getSessionMetadata(sessionId);
    if (session === undefined) throw new HostSessionError("session_not_found");
    return session;
  }
}

async function readLegacyMap(file: string): Promise<LegacyMap> {
  const payload = await readFile(file, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "{}";
    throw error;
  });
  return LegacyMapSchema.parse(JSON.parse(payload));
}

function validate(options: DaemonCreateAgentOptions): void {
  if (!validateCodexOptions(options).valid) throw new HostSessionError("invalid_configuration");
}

function fingerprintOptions(options: DaemonCreateAgentOptions): string {
  const canonical = JSON.stringify(options, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}
