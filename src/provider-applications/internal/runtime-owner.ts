import type { AuthServer } from "../../auth/server.js";
import { createHash } from "node:crypto";
import {
  connectionActionFailure,
  manageConnectionAccess,
  requiredConnectionId,
} from "../../connections/shared.js";
import type { Database } from "../../db/types.js";
import { replyOutputTool } from "../../execution-capabilities/outputs.js";
import { logger } from "../../logger.js";
import { reportFailure } from "../../failures/index.js";
import { IntegrationToolError, type IntegrationToolCall } from "../../integration-tools/index.js";
import { createDiscordRegistration } from "../../providers/discord/index.js";
import { createGitHubRegistration } from "../../providers/github/index.js";
import { GITHUB_CONNECTION_ACTIONS } from "../../providers/github/connection.js";
import { createLinearRegistration } from "../../providers/linear/index.js";
import type {
  ProviderRegistration,
  TriggerProviderResources,
} from "../../providers/registration.js";
import { createSlackRegistration } from "../../providers/slack/index.js";
import type { TriggerHandler, TriggerProvider, TriggerSource } from "../../triggers/index.js";
import type {
  Provider,
  ProviderApplicationConfiguration,
  ProviderApplicationIdentity,
  ProviderRuntimeCandidate,
  ProviderRuntimeOwner,
} from "../index.js";
import { parseProviderApplicationConfiguration } from "./store.js";
import type { SlackDeliveryStatus } from "../../triggers/slack/source/index.js";
import { GITHUB_TRIGGER_SOURCE_NAMES } from "../../triggers/github/classification.js";

interface Slot {
  active: ActiveRegistration | undefined;
  identity: ProviderApplicationIdentity | undefined;
  triggerResources: TriggerProviderResources | undefined;
  handler: TriggerHandler | undefined;
}

interface ActiveRegistration {
  provider: Provider;
  registration: ProviderRegistration;
  triggers: readonly TriggerProvider[];
  sourcesStarted: boolean;
  acceptingEvents: boolean;
  leases: number;
  retiring: boolean;
  retirement: Promise<void> | undefined;
}

class ProviderRuntimeUnavailableError extends Error {
  constructor(readonly code: string) {
    super(code.replaceAll("_", " "));
    this.name = "ProviderRuntimeUnavailableError";
  }
}

function unavailable(code: string): ProviderRuntimeUnavailableError {
  return new ProviderRuntimeUnavailableError(code);
}

type SlackInstallationHandler = Parameters<
  NonNullable<ProviderRuntimeOwner["onSlackInstallation"]>
>[0];
type LinearInstallationHandler = Parameters<
  NonNullable<ProviderRuntimeOwner["onLinearInstallation"]>
>[0];

interface DynamicProviderRuntimeOptions {
  database: Database;
  auth: AuthServer;
  applicationBaseUrl: string;
  fetch?: typeof fetch;
  registrationFactory?: (input: {
    provider: Provider;
    configuration: ProviderApplicationConfiguration;
    callbackOrigin: string;
    configurationVersion: number;
    expectedConfigurationVersion: number | undefined;
    activateConfiguration: boolean;
    onVerifiedSlackInstallation: SlackInstallationHandler;
    onVerifiedLinearInstallation: LinearInstallationHandler;
  }) => ProviderRegistration;
}

/** @package */
export class DynamicProviderRuntime implements ProviderRuntimeOwner {
  private readonly slots = new Map<Provider, Slot>([
    ["github", emptySlot()],
    ["slack", emptySlot()],
    ["discord", emptySlot()],
    ["linear", emptySlot()],
  ]);
  private readonly slackApps = new Map<string, Slot>();
  private legacySlackAppId: string | undefined;
  private readonly stable = new Map<Provider, ProviderRegistration>();
  private slackInstallationHandler: SlackInstallationHandler | undefined;
  private linearInstallationHandler: LinearInstallationHandler | undefined;

  constructor(private readonly options: DynamicProviderRuntimeOptions) {
    for (const provider of ["github", "slack", "discord", "linear"] as const) {
      this.stable.set(provider, this.stableRegistration(provider));
    }
  }

  registrations(): readonly ProviderRegistration[] {
    return [
      this.stable.get("github")!,
      this.stable.get("discord")!,
      this.stable.get("slack")!,
      this.stable.get("linear")!,
    ];
  }

  identity(provider: Provider, appId?: string): ProviderApplicationIdentity | undefined {
    return (provider === "slack" ? this.slackSlot(appId) : this.slot(provider))?.identity;
  }

  slackDelivery(
    appId?: string,
  ): { status(): SlackDeliveryStatus; retry(): Promise<void> } | undefined {
    return this.slackSlot(appId)?.active?.registration.slackDelivery;
  }

  ownsLegacySlackEndpoint(appId: string): boolean {
    return this.legacySlackSlot()?.identity?.id === appId;
  }

  private slackSlot(appId?: string): Slot | undefined {
    const base = this.slot("slack");
    if (appId !== undefined) {
      return this.slackApps.get(appId) ?? (base.identity?.id === appId ? base : undefined);
    }
    return (
      this.legacySlackSlot() ??
      [...this.slackApps.values()].find((slot) => slot.active !== undefined)
    );
  }

  private legacySlackSlot(): Slot | undefined {
    const base = this.slot("slack");
    return (
      (this.legacySlackAppId === undefined
        ? undefined
        : this.slackApps.get(this.legacySlackAppId)) ??
      (base.active === undefined ? undefined : base)
    );
  }

  onSlackInstallation(
    handler: NonNullable<DynamicProviderRuntime["slackInstallationHandler"]>,
  ): void {
    this.slackInstallationHandler = handler;
  }

  onLinearInstallation(
    handler: NonNullable<DynamicProviderRuntime["linearInstallationHandler"]>,
  ): void {
    this.linearInstallationHandler = handler;
  }

  async prepare(
    provider: Provider,
    configuration: ProviderApplicationConfiguration,
    callbackOrigin: string,
    identity: ProviderApplicationIdentity,
    configurationVersion: number,
    activation?: {
      expectedConfigurationVersion: number | undefined;
      activateConfiguration: boolean;
      legacySlackApp?: boolean;
    },
  ): Promise<ProviderRuntimeCandidate> {
    const registration = this.build(
      provider,
      configuration,
      callbackOrigin,
      configurationVersion,
      activation,
    );
    const owner = this.slot(provider);
    const slackAppId =
      provider === "slack" && activation?.legacySlackApp !== undefined ? identity.id : undefined;
    const slot = slackAppId === undefined ? owner : (this.slackApps.get(slackAppId) ?? emptySlot());
    const triggerResources = owner.triggerResources;
    const active: ActiveRegistration = {
      provider,
      registration,
      triggers:
        triggerResources === undefined
          ? []
          : registration.triggerProviders
              .map((factory) => factory(triggerResources))
              .filter((trigger): trigger is TriggerProvider => trigger !== undefined),
      sourcesStarted: false,
      acceptingEvents: false,
      leases: 0,
      retiring: false,
      retirement: undefined,
    };
    let published = false;
    return {
      start: async () => {
        if (owner.handler === undefined) return;
        await startSources(active, owner.handler);
      },
      beginConnection: async (request) => {
        const response = await registration.connection.actions["start"]?.(request);
        if (response === undefined || !response.ok)
          throw unavailable("provider_application_unavailable");
        const body: unknown = await response.json();
        const url =
          body !== null && typeof body === "object" && "url" in body
            ? Reflect.get(body, "url")
            : undefined;
        if (typeof url !== "string") throw unavailable("provider_application_unavailable");
        return { url };
      },
      publish: () => {
        const previous = slot.active;
        if (previous !== undefined) previous.acceptingEvents = false;
        if (slackAppId !== undefined) {
          this.slackApps.set(slackAppId, slot);
          if (activation?.legacySlackApp === true) this.legacySlackAppId = slackAppId;
        }
        slot.active = active;
        slot.identity = identity;
        active.acceptingEvents = true;
        published = true;
        if (previous !== undefined) {
          previous.retiring = true;
          void stopSources(previous).catch((error: unknown) => {
            reportFailure(error, {
              operation: "provider_runtime.retire_inbound",
              component: "provider_runtime",
              provider,
            });
          });
          void this.retireWhenDrained(provider, previous);
        }
      },
      close: () => (published ? Promise.resolve() : stopSources(active)),
    };
  }

  private build(
    provider: Provider,
    configuration: ProviderApplicationConfiguration,
    callbackOrigin: string,
    configurationVersion: number,
    activation?: {
      expectedConfigurationVersion: number | undefined;
      activateConfiguration: boolean;
      legacySlackApp?: boolean;
    },
  ): ProviderRegistration {
    if (this.options.registrationFactory !== undefined) {
      return this.options.registrationFactory(
        this.customRegistrationInput(
          provider,
          configuration,
          callbackOrigin,
          configurationVersion,
          activation,
        ),
      );
    }
    const shared = {
      database: this.options.database,
      auth: this.options.auth,
      applicationBaseUrl: this.options.applicationBaseUrl,
      publicBaseUrl: callbackOrigin,
      configurationVersion,
      ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
    };
    if (provider === "github" && configuration.provider === "github") {
      return createGitHubRegistration({ ...shared, configuration });
    }
    if (provider === "slack" && configuration.provider === "slack") {
      return createSlackRegistration({
        ...shared,
        configuration,
        ...(activation?.expectedConfigurationVersion === undefined
          ? {}
          : { expectedConfigurationVersion: activation.expectedConfigurationVersion }),
        activateConfiguration: activation?.activateConfiguration ?? false,
        onVerifiedInstallation: (input) => this.handleSlackInstallation(input),
      });
    }
    if (provider === "discord" && configuration.provider === "discord") {
      return createDiscordRegistration({
        ...shared,
        configuration: {
          clientId: configuration.applicationId,
          clientSecret: configuration.clientSecret,
          botToken: configuration.botToken,
        },
      });
    }
    if (provider === "linear" && configuration.provider === "linear") {
      return createLinearRegistration({
        ...shared,
        configuration,
        ...(activation?.expectedConfigurationVersion === undefined
          ? {}
          : { expectedConfigurationVersion: activation.expectedConfigurationVersion }),
        activateConfiguration: activation?.activateConfiguration ?? false,
        onVerifiedInstallation: (input) => this.handleLinearInstallation(input),
      });
    }
    throw new Error("provider configuration mismatch");
  }

  private customRegistrationInput(
    provider: Provider,
    configuration: ProviderApplicationConfiguration,
    callbackOrigin: string,
    configurationVersion: number,
    activation:
      | {
          expectedConfigurationVersion: number | undefined;
          activateConfiguration: boolean;
          legacySlackApp?: boolean;
        }
      | undefined,
  ): Parameters<NonNullable<DynamicProviderRuntimeOptions["registrationFactory"]>>[0] {
    return {
      provider,
      configuration,
      callbackOrigin,
      configurationVersion,
      expectedConfigurationVersion: activation?.expectedConfigurationVersion,
      activateConfiguration: activation?.activateConfiguration ?? false,
      onVerifiedSlackInstallation: (input) => this.handleSlackInstallation(input),
      onVerifiedLinearInstallation: (input) => this.handleLinearInstallation(input),
    };
  }

  private handleSlackInstallation(input: Parameters<SlackInstallationHandler>[0]): Promise<void> {
    if (this.slackInstallationHandler === undefined) {
      throw unavailable("slack_installation_handler_unavailable");
    }
    return this.slackInstallationHandler(input);
  }

  private handleLinearInstallation(input: Parameters<LinearInstallationHandler>[0]): Promise<void> {
    if (this.linearInstallationHandler === undefined) {
      throw unavailable("linear_installation_handler_unavailable");
    }
    return this.linearInstallationHandler(input);
  }

  private stableRegistration(provider: Provider): ProviderRegistration {
    const slot = this.slot(provider);
    const activeSlots = () => (provider === "slack" ? [slot, ...this.slackApps.values()] : [slot]);
    const source: TriggerSource = {
      start: async (handler) => {
        slot.handler = handler;
        await Promise.all(
          activeSlots().map(async ({ active }) => {
            if (active === undefined) return;
            active.acceptingEvents = true;
            await startSources(active, handler);
          }),
        );
      },
      stop: async () => {
        slot.handler = undefined;
        await Promise.all(
          activeSlots().map(async ({ active }) => {
            if (active === undefined) return;
            active.acceptingEvents = false;
            await stopSources(active);
          }),
        );
      },
    };
    const connectionActions = Object.fromEntries(
      actionNames(provider).map((action) => [
        action,
        async (request: Request) => {
          if (provider === "slack" && action === "disconnect") {
            return this.disconnectSlackInstallation(request);
          }
          const active = await this.registrationForAction(provider, slot, action, request);
          if (active === undefined) {
            return Response.json({ error: "provider_not_configured" }, { status: 409 });
          }
          return this.withLease(
            active,
            () =>
              active.registration.connection.actions[action]?.(request) ??
              Promise.resolve(Response.json({ error: "provider_not_configured" }, { status: 409 })),
          );
        },
      ]),
    );
    return {
      connection: {
        name: provider,
        status: (connections) =>
          (provider === "slack"
            ? this.slackSlot()?.active
            : slot.active
          )?.registration.connection.status(connections) ?? {
            status: "notConfigured" as const,
          },
        actions: connectionActions,
      },
      ...(provider === "github"
        ? {
            integration: {
              resolve: (
                ...args: Parameters<NonNullable<ProviderRegistration["integration"]>["resolve"]>
              ) => {
                const active = slot.active;
                const integration = active?.registration.integration;
                if (active === undefined || integration === undefined) {
                  throw unavailable("github_integration_unavailable");
                }
                return this.withLease(active, () => integration.resolve(...args));
              },
              githubAuthority: {
                mint: (
                  input: Parameters<
                    NonNullable<
                      NonNullable<ProviderRegistration["integration"]>["githubAuthority"]
                    >["mint"]
                  >[0],
                ) => {
                  const active = slot.active;
                  const authority = active?.registration.integration?.githubAuthority;
                  if (active === undefined || authority === undefined) {
                    throw unavailable("github_authority_unavailable");
                  }
                  return this.withLease(active, () => authority.mint(input));
                },
                revoke: (token: string) => {
                  const active = slot.active;
                  const authority = active?.registration.integration?.githubAuthority;
                  if (active === undefined || authority === undefined) {
                    throw unavailable("github_authority_unavailable");
                  }
                  return this.withLease(active, () => authority.revoke(token));
                },
              },
            },
          }
        : {}),
      triggerProviders: [
        (resources) => {
          slot.triggerResources = resources;
          for (const { active } of activeSlots()) {
            if (active !== undefined) {
              active.triggers = active.registration.triggerProviders
                .map((factory) => factory(resources))
                .filter((trigger): trigger is TriggerProvider => trigger !== undefined);
            }
          }
          return this.dynamicTrigger(provider, slot);
        },
      ],
      sources: [source],
      ...(provider === "slack" || provider === "discord"
        ? {
            integrationTools: {
              [provider]: async (input: IntegrationToolCall) => {
                const active = provider === "slack" ? await this.slackForGrant(input) : slot.active;
                const handler = active?.registration.integrationTools?.[provider];
                if (active === undefined || handler === undefined) {
                  throw new IntegrationToolError("The integration is unavailable.");
                }
                return this.withLease(active, () => handler(input));
              },
            },
          }
        : {}),
      outputs: [
        {
          type: `${provider}.reply`,
          tool: replyOutputTool,
          available: (context) => {
            const output = (
              provider === "slack" ? this.slackSlot()?.active : slot.active
            )?.registration.outputs.find((candidate) => candidate.type === `${provider}.reply`);
            return output !== undefined && (output.available?.(context) ?? true);
          },
          execute: async (input) => {
            const active =
              provider === "slack"
                ? await this.slackForOutput(input.outputContext, input.agentExecutionId)
                : slot.active;
            const output = active?.registration.outputs.find(
              (candidate) => candidate.type === `${provider}.reply`,
            );
            if (active === undefined || output === undefined) {
              throw unavailable(`${provider}_output_unavailable`);
            }
            return this.withLease(active, () => output.execute(input));
          },
        },
      ],
      requests:
        provider === "discord"
          ? []
          : [
              {
                name: provider === "github" ? "webhook" : `${provider}.events`,
                handle: (request) => {
                  const appId =
                    provider === "slack" ? new URL(request.url).searchParams.get("appId") : null;
                  const active =
                    provider === "slack"
                      ? (appId === null ? this.legacySlackSlot() : this.slackSlot(appId))?.active
                      : slot.active;
                  const handler = active?.registration.requests[0];
                  return active === undefined || handler === undefined
                    ? Promise.resolve(new Response("Not Found", { status: 404 }))
                    : this.withLease(active, () => handler.handle(request));
                },
              },
            ],
      ...(provider === "slack" || provider === "discord"
        ? {
            attachment: {
              provider,
              resolve: async (input) => {
                const active =
                  provider === "slack"
                    ? await this.slackForConnection(input.organizationId, input.connectionId)
                    : slot.active;
                const attachment = active?.registration.attachment;
                if (active === undefined || attachment === undefined) {
                  throw unavailable(`${provider}_attachment_unavailable`);
                }
                return this.withLease(active, () => attachment.resolve(input));
              },
            },
          }
        : {}),
    };
  }

  private slot(provider: Provider): Slot {
    const slot = this.slots.get(provider);
    if (slot === undefined) throw new Error(`unknown provider: ${provider}`);
    return slot;
  }

  private dynamicTrigger(provider: Provider, slot: Slot): TriggerProvider {
    const current = (active: ActiveRegistration | undefined) => {
      const trigger = active?.triggers[0];
      if (active === undefined || trigger === undefined) {
        throw unavailable(`${provider}_trigger_unavailable`);
      }
      return { active, trigger };
    };
    const invoke = async <T>(
      context: unknown,
      operation: (trigger: TriggerProvider) => Promise<T>,
    ) => {
      const selected = current(
        provider === "slack" ? await this.slackForContext(context) : slot.active,
      );
      return this.withLease(selected.active, () => operation(selected.trigger));
    };
    return {
      name: provider,
      eventNames: eventNames(provider),
      match: async (external) => {
        const active =
          provider === "slack"
            ? await this.slackForConnection(
                external.organizationId,
                external.connectionId ?? undefined,
              )
            : slot.active;
        if (provider === "slack" && active === undefined) return "configuration_unavailable";
        const selected = current(active);
        return this.withLease(selected.active, () => selected.trigger.match(external));
      },
      materializeLaunch: (input) =>
        invoke(
          input.triggerContext,
          (trigger) => trigger.materializeLaunch?.(input) ?? Promise.resolve({}),
        ),
      materializeContext: (input) =>
        invoke(
          input.triggerContext,
          (trigger) => trigger.materializeContext?.(input) ?? Promise.resolve(undefined),
        ),
      onDispatchAccepted: (triggerContext, outputContext, reactionState) =>
        invoke(
          triggerContext,
          (trigger) =>
            trigger.onDispatchAccepted?.(triggerContext, outputContext, reactionState) ??
            Promise.resolve(),
        ),
      onAgentExecutionStarted: (triggerContext, outputContext, reactionState) =>
        invoke(
          triggerContext,
          (trigger) =>
            trigger.onAgentExecutionStarted?.(triggerContext, outputContext, reactionState) ??
            Promise.resolve(),
        ),
      onAgentExecutionCompleted: (triggerContext, outputContext, result, reactionState) =>
        invoke(
          triggerContext,
          (trigger) =>
            trigger.onAgentExecutionCompleted?.(
              triggerContext,
              outputContext,
              result,
              reactionState,
            ) ?? Promise.resolve(),
        ),
      onAgentExecutionFailed: (triggerContext, outputContext, reason, reactionState) =>
        invoke(
          triggerContext,
          (trigger) =>
            trigger.onAgentExecutionFailed?.(
              triggerContext,
              outputContext,
              reason,
              reactionState,
            ) ?? Promise.resolve(),
        ),
      onAgentExecutionTerminal: (executionId, triggerContext) =>
        invoke(
          triggerContext,
          (trigger) =>
            trigger.onAgentExecutionTerminal?.(executionId, triggerContext) ?? Promise.resolve(),
        ),
      onMachineTerminated: (triggerContext, reason, reactionState) =>
        invoke(
          triggerContext,
          (trigger) =>
            trigger.onMachineTerminated?.(triggerContext, reason, reactionState) ??
            Promise.resolve(),
        ),
    };
  }

  private async slackForConnection(
    organizationId: string,
    connectionId: string | undefined,
  ): Promise<ActiveRegistration | undefined> {
    if (connectionId === undefined) return this.legacySlackSlot()?.active;
    const connection = await this.options.database.findSlackConnectionById(
      organizationId,
      connectionId,
    );
    const appId = connection?.providerApplicationId;
    return appId ? this.slackSlot(appId)?.active : undefined;
  }

  private async slackForContext(context: unknown): Promise<ActiveRegistration | undefined> {
    const target = field(context, "target") ?? context;
    const organizationId = field(target, "organizationId");
    const connectionId = slackContextConnection(context);
    if (typeof organizationId !== "string") {
      return connectionId === undefined ? this.legacySlackSlot()?.active : undefined;
    }
    return this.slackForConnection(organizationId, connectionId);
  }

  private async slackForOutput(
    context: unknown,
    executionId: string,
  ): Promise<ActiveRegistration | undefined> {
    const organizationId = field(context, "organizationId");
    if (typeof organizationId !== "string" || slackContextConnection(context) !== undefined) {
      return this.slackForContext(context);
    }
    const execution = await this.options.database.findAgentExecutionForOrganization(
      organizationId,
      executionId,
    );
    return this.slackForConnection(
      organizationId,
      slackContextConnection(execution?.triggerContext),
    );
  }

  private async slackForGrant(input: IntegrationToolCall): Promise<ActiveRegistration | undefined> {
    const installations = await this.options.database.organizationConnectionUsage(
      input.organizationId,
    );
    const appId = installations.slack.find(
      (connection) =>
        connection.organizationId === input.organizationId &&
        connection.slug === input.grant.connection,
    )?.providerApplicationId;
    return appId ? this.slackSlot(appId)?.active : undefined;
  }

  private async disconnectSlackInstallation(request: Request): Promise<Response> {
    const rejected = this.options.auth.rejectCookieMutation(request);
    if (rejected !== undefined) return rejected;
    try {
      if (this.slackApps.size === 0) {
        const active = this.legacySlackSlot()?.active;
        return (
          (await active?.registration.connection.actions["disconnect"]?.(request)) ??
          Response.json({ error: "provider_not_configured" }, { status: 409 })
        );
      }
      const { tenant } = await manageConnectionAccess(
        this.options.auth,
        this.options.database,
        request,
      );
      const active = await this.slackForConnection(
        tenant.organization.id,
        requiredConnectionId(request),
      );
      const disconnect = active?.registration.connection.actions["disconnect"];
      if (active === undefined || disconnect === undefined) {
        return Response.json({ error: "provider_not_configured" }, { status: 409 });
      }
      return await this.withLease(active, () => disconnect(request));
    } catch (error) {
      return connectionActionFailure(error, "slack", "disconnect");
    }
  }

  private async withLease<T>(active: ActiveRegistration, operation: () => Promise<T>): Promise<T> {
    active.leases += 1;
    try {
      return await operation();
    } finally {
      active.leases -= 1;
      if (active.retiring) {
        void this.retireWhenDrained(active.provider, active);
      }
    }
  }

  private retireWhenDrained(provider: Provider, active: ActiveRegistration): Promise<void> {
    if (active.leases > 0) return Promise.resolve();
    active.retirement ??= retire(provider, active);
    return active.retirement;
  }

  private async registrationForAction(
    provider: Provider,
    slot: Slot,
    action: string,
    request: Request,
  ): Promise<ActiveRegistration | undefined> {
    // An action that continues an attempt carries its state, and belongs to the registration
    // that started it, even if the operator has saved a new configuration since.
    const url = new URL(request.url);
    const state = url.searchParams.get("state");
    const fallback = provider === "slack" ? undefined : slot.active;
    if (state === null) {
      return provider === "slack" && action === "start"
        ? this.slackSlot(url.searchParams.get("appId") ?? undefined)?.active
        : fallback;
    }
    const snapshot = await this.options.database.findConnectionAttemptConfiguration(
      createHash("sha256").update(state).digest("hex"),
    );
    if (snapshot === undefined) return fallback;
    try {
      const configuration = parseProviderApplicationConfiguration(snapshot.configurationSnapshot);
      if (configuration.provider !== provider) return fallback;
      const candidate =
        configuration.provider === "slack"
          ? this.slackSlot(configuration.appId)?.active
          : slot.active;
      const current = candidate?.registration.configurationSnapshot;
      if (
        configuration.provider === "slack" &&
        !currentSlackCallback(configuration.appId, snapshot, current)
      ) {
        return undefined;
      }
      if (!snapshot.activateConfiguration && matchesConfiguration(current, snapshot)) {
        return candidate;
      }
      const registration = this.build(
        provider,
        configuration,
        snapshot.callbackOrigin,
        snapshot.configurationVersion,
        {
          expectedConfigurationVersion: snapshot.expectedConfigurationVersion ?? undefined,
          activateConfiguration: snapshot.activateConfiguration,
        },
      );
      const restored: ActiveRegistration = {
        provider,
        registration,
        triggers: [],
        sourcesStarted: false,
        acceptingEvents: false,
        leases: 0,
        retiring: false,
        retirement: undefined,
      };
      return restored;
    } catch (error) {
      reportFailure(error, {
        operation: "provider_runtime.restore_callback_snapshot",
        component: "provider_runtime",
        provider,
      });
      return fallback;
    }
  }
}

type ConnectionSnapshot = NonNullable<
  Awaited<ReturnType<Database["findConnectionAttemptConfiguration"]>>
>;

function matchesConfiguration(
  registration: ProviderRegistration["configurationSnapshot"],
  attempt: ConnectionSnapshot,
): boolean {
  return (
    registration?.version === attempt.configurationVersion &&
    registration.callbackOrigin === attempt.callbackOrigin
  );
}

function currentSlackCallback(
  appId: string,
  attempt: ConnectionSnapshot,
  registration: ProviderRegistration["configurationSnapshot"],
): boolean {
  if (attempt.providerApplicationId !== undefined && attempt.providerApplicationId !== appId) {
    return false;
  }
  if (!attempt.activateConfiguration) return matchesConfiguration(registration, attempt);
  return (
    registration === undefined || registration.version === attempt.expectedConfigurationVersion
  );
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function slackContextConnection(context: unknown): string | undefined {
  const id =
    field(context, "connectionId") ??
    field(field(context, "target"), "connectionId") ??
    field(field(field(context, "event"), "slack"), "connection_id");
  return typeof id === "string" ? id : undefined;
}

function emptySlot(): Slot {
  return {
    active: undefined,
    identity: undefined,
    triggerResources: undefined,
    handler: undefined,
  };
}

function actionNames(provider: Provider): readonly string[] {
  if (provider === "github") return GITHUB_CONNECTION_ACTIONS;
  return ["start", "disconnect", "callback"];
}

function eventNames(provider: Provider): TriggerProvider["eventNames"] {
  if (provider === "slack") return ["slack.mention"];
  if (provider === "discord") return ["discord.mention"];
  if (provider === "linear") return ["linear.issue", "linear.comment"];
  return GITHUB_TRIGGER_SOURCE_NAMES;
}

async function startSources(active: ActiveRegistration, handler: TriggerHandler): Promise<void> {
  if (active.sourcesStarted) return;
  const started: TriggerSource[] = [];
  try {
    for (const source of active.registration.sources) {
      await source.start((trigger) =>
        active.acceptingEvents
          ? handler(trigger)
          : Promise.reject(new Error("provider source was retired")),
      );
      started.push(source);
    }
    active.sourcesStarted = true;
  } catch (error) {
    const cleanup = await Promise.allSettled(started.toReversed().map((source) => source.stop()));
    for (const failure of cleanup) {
      if (failure.status === "rejected") {
        reportFailure(failure.reason, {
          operation: "provider_runtime.start_sources.cleanup",
          component: "provider_runtime",
          provider: active.provider,
        });
      }
    }
    throw error;
  }
}

async function stopSources(active: ActiveRegistration): Promise<void> {
  if (!active.sourcesStarted) return;
  active.sourcesStarted = false;
  const results = await Promise.allSettled(
    active.registration.sources.toReversed().map((source) => source.stop()),
  );
  const rejected = results.find((result) => result.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;
}

async function retire(provider: Provider, active: ActiveRegistration): Promise<void> {
  try {
    await stopSources(active);
  } catch (error) {
    reportFailure(
      error,
      { operation: "provider_runtime.retire", component: "provider_runtime", provider },
      { logger, kind: "internal" },
    );
  }
}
