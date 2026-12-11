import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { z } from "zod";
import type { DaemonCreateAgentOptions } from "../daemons/protocol.js";
import type { HubProviderSnapshotEntry } from "../hub/protocol.js";

const execute = promisify(execFile);
export const CODEX_VERSIONS = ["0.176.0", "0.177.1"] as const;

const presets = {
  "read-only": { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" },
  auto: { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" },
  "auto-review": {
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  },
  "full-access": {
    sandbox: "danger-full-access",
    approvalPolicy: "never",
    approvalsReviewer: "user",
  },
} as const;

const modeSchema = z.enum(["read-only", "auto", "auto-review", "full-access"]);
const tuningSchema = z.looseObject({
  approval_policy: z
    .union([
      z.enum(["untrusted", "on-request", "never"]),
      z.strictObject({
        granular: z.strictObject({
          sandbox_approval: z.boolean().optional(),
          rules: z.boolean().optional(),
          skill_approval: z.boolean().optional(),
          request_permissions: z.boolean().optional(),
          mcp_elicitations: z.boolean().optional(),
        }),
      }),
    ])
    .optional(),
  sandbox_mode: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
  service_tier: z.string().optional(),
  plan_mode: z.literal(false).optional(),
});

type Settings = Pick<
  DaemonCreateAgentOptions,
  "provider" | "mode" | "model" | "providerOptions" | "thinkingOptionId"
>;

export function validateCodexOptions(options: Settings) {
  const issues: { path: (string | number)[]; message: string }[] = [];
  if (options.provider !== "codex")
    issues.push({ path: ["provider"], message: "This host supports the Codex provider" });
  if (options.mode !== undefined && !modeSchema.safeParse(options.mode).success)
    issues.push({ path: ["mode"], message: "Unsupported Codex permission mode" });
  const config = tuningSchema.safeParse(options.providerOptions ?? {});
  if (!config.success) {
    for (const issue of config.error.issues) {
      issues.push({
        path: ["options", ...issue.path.map(String)],
        message:
          issue.path[0] === "plan_mode"
            ? "Interactive Codex plan mode is unavailable on this host"
            : "Invalid Codex provider option",
      });
    }
  }
  return issues.length === 0 ? { valid: true as const } : { valid: false as const, issues };
}

export function codexThreadSettings(options: DaemonCreateAgentOptions, cwd: string) {
  const {
    service_tier: serviceTier,
    plan_mode: _planMode,
    ...config
  } = tuningSchema.parse(options.providerOptions ?? {});
  const mode = modeSchema.optional().parse(options.mode);
  const preset = mode === undefined ? undefined : presets[mode];
  applyMcpSettings(config, options);
  const reasoning = options.thinkingOptionId?.trim();
  if (reasoning && reasoning !== "default") config["model_reasoning_effort"] = reasoning;
  return {
    cwd,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(serviceTier === undefined ? {} : { serviceTier }),
    ...(preset === undefined
      ? {}
      : {
          ...(config.approval_policy === undefined
            ? { approvalPolicy: preset.approvalPolicy }
            : {}),
          ...(config.sandbox_mode === undefined ? { sandbox: preset.sandbox } : {}),
          approvalsReviewer: preset.approvalsReviewer,
        }),
    ...(Object.keys(config).length === 0 ? {} : { config }),
  };
}

function applyMcpSettings(
  config: Record<string, unknown>,
  options: DaemonCreateAgentOptions,
): void {
  const servers = Object.entries(options.mcpServers ?? {});
  const nested = servers.some(([name]) => name.includes("."));
  const configuredServers = { ...record.safeParse(config["mcp_servers"]).data };
  for (const [name, server] of servers) {
    if (!/^[a-zA-Z0-9_.-]+$/u.test(name)) throw new Error("Unsupported Codex MCP server name");
    const granted = (options.toolPolicy?.preapproved ?? []).filter(
      (grant) => grant.server === name,
    );
    const address = `mcp_servers.${name}`;
    for (const key of Object.keys(config)) {
      if (key === address || key.startsWith(`${address}.`)) delete config[key];
    }
    delete configuredServers[name];
    const transport = {
      url: server.url,
      ...(server.headers === undefined ? {} : { http_headers: server.headers }),
      ...(granted.length === 0
        ? {}
        : {
            tools: Object.fromEntries(
              granted.map(({ tool }) => [tool, { approval_mode: "approve" }]),
            ),
          }),
    };
    if (nested) configuredServers[name] = transport;
    else config[address] = transport;
  }
  if (nested || config["mcp_servers"] !== undefined) config["mcp_servers"] = configuredServers;
}

export function validateCodexEnvironment(env: Record<string, string>): boolean {
  // Workflow variables reach Codex's tools. Launcher and credential-store variables are
  // selected by the host operator because they take effect before Codex applies sandboxing.
  const reserved =
    /^(?:PATH|HOME|USERPROFILE|APPDATA|CODEX_HOME|NODE_OPTIONS|NODE_PATH|GCONV_PATH|GLIBC_TUNABLES|LD_.*|DYLD_.*|CARNICERIA_DAEMON_.*)$/iu;
  return !Object.keys(env).some((name) => reserved.test(name));
}

export async function verifyCodexBinary(binary: string): Promise<void> {
  let version: string;
  try {
    version = (await execute(binary, ["--version"], { timeout: 10_000 })).stdout.trim();
  } catch {
    throw new Error("Could not execute the configured Codex binary");
  }
  if (!CODEX_VERSIONS.some((supported) => version === `codex-cli ${supported}`)) {
    throw new Error(`The daemon requires Codex CLI ${CODEX_VERSIONS.join(" or ")}`);
  }
}

export class CodexRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const record = z.record(z.string(), z.unknown());
const messageSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: record.nullish(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  result: z.unknown().optional(),
});

type Notification = (method: string, params: Record<string, unknown>) => void;

export class CodexAppServer {
  private sequence = 0;
  private stopped = false;
  private readonly child: ChildProcess;
  private readonly pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly childClosed: Promise<void>;

  private constructor(
    binary: string,
    cwd: string | undefined,
    env: NodeJS.ProcessEnv,
    onNotification: Notification,
    onClose: () => void,
  ) {
    // stderr can contain prompts, command output, or bearer tokens. Only explicit RPC results
    // enter the host timeline. The service receives no subprocess output in its ordinary logs.
    const child = spawn(binary, ["app-server", "--listen", "stdio://"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    this.childClosed = new Promise((resolve) => {
      child.once("close", () => {
        this.stop();
        resolve();
        onClose();
      });
    });
    child.once("error", () => this.stop());
    child.stdin.on("error", () => this.stop());
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => this.receive(line, onNotification));
  }

  static async open(input: {
    binary: string;
    cwd?: string;
    env?: Record<string, string>;
    onNotification?: Notification;
    onClose?: () => void;
  }): Promise<CodexAppServer> {
    const env = { ...process.env };
    delete env["CARNICERIA_DAEMON_TOKEN"];
    const server = new CodexAppServer(
      input.binary,
      input.cwd,
      { ...env, ...input.env },
      input.onNotification ?? (() => {}),
      input.onClose ?? (() => {}),
    );
    try {
      await server.request("initialize", {
        clientInfo: { name: "carniceria_host", title: "Carniceria host", version: "1" },
        capabilities: null,
      });
      server.write({ method: "initialized" });
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 45_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.stopped) {
        reject(new Error("Codex App Server is unavailable"));
        return;
      }
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Codex App Server response timed out"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  async close(): Promise<void> {
    this.stop();
    this.child.stdin?.end();
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 1_000);
    try {
      await this.childClosed;
    } finally {
      clearTimeout(kill);
    }
  }

  private receive(line: string, onNotification: Notification): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success) return;
    const { id, method, params, error, result } = parsed.data;
    if (method && id !== undefined) {
      this.respondToServer(id, method);
    } else if (method && params) {
      onNotification(method, params);
    } else if (typeof id === "number") {
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (error) pending.reject(new CodexRpcError(error.code, error.message));
      else pending.resolve(result);
    }
  }

  private respondToServer(id: string | number, method: string): void {
    // This unattended client never grants a request intended for a human. Codex's native
    // automatic reviewer and noninteractive sandbox policy still run inside App Server.
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.write({ id, result: { decision: "decline" } });
        break;
      case "item/permissions/requestApproval":
        this.write({ id, result: { permissions: {}, scope: "turn" } });
        break;
      case "item/tool/requestUserInput":
        this.write({ id, result: { answers: {} } });
        break;
      case "mcpServer/elicitation/request":
        this.write({ id, result: { action: "decline", content: null, _meta: null } });
        break;
      case "applyPatchApproval":
      case "execCommandApproval":
        this.write({ id, result: { decision: "denied" } });
        break;
      default:
        this.write({
          id,
          error: { code: -32601, message: "Unsupported unattended client request" },
        });
    }
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private stop(): void {
    this.stopped = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Codex App Server connection closed"));
    }
    this.pending.clear();
  }
}

const modelPage = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      model: z.string(),
      displayName: z.string(),
      description: z.string(),
      isDefault: z.boolean(),
      defaultReasoningEffort: z.string(),
      supportedReasoningEfforts: z.array(
        z.object({
          reasoningEffort: z.string(),
          description: z.string(),
        }),
      ),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export async function codexModels(
  binary: string,
): Promise<NonNullable<HubProviderSnapshotEntry["models"]>> {
  const server = await CodexAppServer.open({ binary });
  try {
    const models: NonNullable<HubProviderSnapshotEntry["models"]> = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = modelPage.parse(await server.request("model/list", { cursor }));
      for (const model of page.data) {
        models.push({
          provider: "codex",
          id: model.model,
          aliases: model.id === model.model ? [] : [model.id],
          label: model.displayName,
          description: model.description,
          isDefault: model.isDefault,
          defaultThinkingOptionId: model.defaultReasoningEffort,
          thinkingOptions: model.supportedReasoningEfforts.map(
            ({ reasoningEffort, description }) => ({
              id: reasoningEffort,
              label: reasoningEffort,
              description,
            }),
          ),
        });
      }
      cursor = page.nextCursor;
      if (cursor !== null) {
        if (cursors.has(cursor)) throw new Error("Codex model catalog repeated a page");
        cursors.add(cursor);
      }
    } while (cursor !== null);
    return models;
  } finally {
    await server.close();
  }
}
