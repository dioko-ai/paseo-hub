import { z } from "zod";
import { bindSlackInstallation, lockSlackApplication } from "../../db/connections.js";
import type { DatabaseRuntime, QueryRow } from "../../db/runtime/index.js";
import type { Locks } from "../../db/runtime/locks/index.js";
import type { Database } from "../../db/types.js";
import type {
  Provider,
  ProviderApplicationConfiguration,
  ProviderApplicationIdentity,
  ProviderApplicationStore,
  StoredProviderApplication,
} from "../index.js";

const githubConfigurationSchema = z.object({
  provider: z.literal("github"),
  appId: z.string().min(1),
  appSlug: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  privateKey: z.string().min(1),
  // Optional: an App without one has repository access and no event triggers.
  webhookSecret: z.string().min(1).optional(),
});
const slackConfigurationSchema = z.discriminatedUnion("transport", [
  z.object({
    provider: z.literal("slack"),
    transport: z.literal("socket"),
    appId: z.string().min(1),
    appToken: z.string().min(1),
    name: z.string().trim().min(1).max(80).optional(),
  }),
  z.object({
    provider: z.literal("slack"),
    transport: z.literal("webhook"),
    appId: z.string().min(1),
    clientId: z.string().min(1),
    clientSecret: z.string().min(1),
    signingSecret: z.string().min(1),
    name: z.string().trim().min(1).max(80).optional(),
  }),
]);
const discordConfigurationSchema = z.object({
  provider: z.literal("discord"),
  applicationId: z.string().min(1),
  clientSecret: z.string().min(1),
  botToken: z.string().min(1),
});
const linearConfigurationSchema = z.object({
  provider: z.literal("linear"),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  webhookSecret: z.string().min(1),
});
const configurationSchema = z.discriminatedUnion("provider", [
  githubConfigurationSchema,
  slackConfigurationSchema,
  discordConfigurationSchema,
  linearConfigurationSchema,
]);

/** @package */
export function parseProviderApplicationConfiguration(
  value: unknown,
): ProviderApplicationConfiguration {
  const parsed = configurationSchema.parse(value);
  // An absent optional value stays absent rather than becoming present-and-undefined, which is
  // what the rest of the codebase means by optional.
  if (parsed.provider === "slack") {
    const { name, ...rest } = parsed;
    return name === undefined ? rest : { ...rest, name };
  }
  if (parsed.provider !== "github") return parsed;
  const { webhookSecret, ...rest } = parsed;
  return webhookSecret === undefined ? rest : { ...rest, webhookSecret };
}
const identitySchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("github"),
    id: z.string().min(1),
    name: z.string().min(1),
    ownerLogin: z.string().min(1),
  }),
  z.object({ provider: z.literal("slack"), id: z.string().min(1), name: z.string().min(1) }),
  z.object({ provider: z.literal("discord"), id: z.string().min(1), name: z.string().min(1) }),
  z.object({ provider: z.literal("linear"), id: z.string().min(1), name: z.string().min(1) }),
]);

interface ProviderConfigurationRow extends QueryRow {
  provider: string;
  configuration: unknown;
  verified_external_identity: unknown;
  version: number;
  verified_at: Date | string;
  updated_at: Date | string;
  updated_by_user_id: string | null;
  slack_active?: boolean;
  slack_legacy?: boolean;
}

/** @package */
export class ProviderConfigurationConflictError extends Error {
  constructor() {
    super("provider configuration changed");
    this.name = "ProviderConfigurationConflictError";
  }
}

/** @package */
export function createProviderApplicationStore(
  database: DatabaseRuntime,
  locks: Locks,
  connections?: Pick<
    Database,
    "completeSlackProviderApplication" | "completeLinearProviderApplication"
  >,
): ProviderApplicationStore {
  return {
    async read(provider, appId) {
      if (provider === "slack") {
        const selected = await database.query<ProviderConfigurationRow>(
          `${slackConfigurationSelect}
           where ($1::text is null or configuration.app_id = $1)
           order by activation.legacy desc nulls last, configuration.verified_at, configuration.app_id
           limit 1`,
          [appId ?? null],
        );
        return selected.rows[0] === undefined ? undefined : parseRow(selected.rows[0]);
      }
      const result = await database.query<ProviderConfigurationRow>(
        `select provider, configuration, verified_external_identity, version,
                verified_at, updated_at, updated_by_user_id
         from runtime_provider_configuration where provider = $1`,
        [provider],
      );
      return result.rows[0] === undefined ? undefined : parseRow(result.rows[0]);
    },
    async readAll() {
      const result = await database.query<ProviderConfigurationRow>(
        `select provider, configuration, verified_external_identity, version,
                verified_at, updated_at, updated_by_user_id
         from runtime_provider_configuration where provider <> 'slack' order by provider`,
      );
      const slack = await database.query<ProviderConfigurationRow>(
        `${slackConfigurationSelect}
         order by activation.legacy desc nulls last, configuration.verified_at, configuration.app_id`,
      );
      return [...result.rows, ...slack.rows].map(parseRow);
    },
    async removeObsoleteSlackEnvironmentActivations(appId) {
      await database.query(
        `delete from runtime_slack_app_activation
         where configuration_version = 0 and app_id is distinct from $1`,
        [appId ?? null],
      );
    },
    save(input) {
      if (input.provider === "slack") {
        if (
          input.identity.provider !== "slack" ||
          input.configuration.provider !== "slack" ||
          input.identity.id !== input.configuration.appId
        ) {
          throw new Error("Slack configuration and identity do not match");
        }
        return locks.withLock(`provider-configuration:slack:${input.identity.id}`, () =>
          database.transaction(async (transaction) => {
            await lockSlackApplication(locks, transaction, input.identity.id);
            const saved = await writeSlackConfiguration(transaction, input);
            await writeSlackActivation(transaction, input.identity.id, saved.version);
            return saved;
          }),
        );
      }
      return locks.withLock(`provider-configuration:${input.provider}`, () =>
        database.transaction(async (transaction) => {
          await lockProviderActivation(locks, transaction, input.provider);
          await requireCompatibleConnections(transaction, input.provider, input.identity.id);
          const existing = await transaction.query<{ version: number }>(
            `select version from runtime_provider_configuration where provider = $1 for update`,
            [input.provider],
          );
          const currentVersion = existing.rows[0]?.version;
          if (currentVersion !== input.expectedVersion) {
            throw new ProviderConfigurationConflictError();
          }
          const result = await transaction.query<ProviderConfigurationRow>(
            currentVersion === undefined
              ? `insert into runtime_provider_configuration
                 (provider, configuration, verified_external_identity, version, verified_at,
                  updated_at, updated_by_user_id)
               values ($1, $2, $3, 1, now(), now(), $4)
               returning provider, configuration, verified_external_identity, version,
                         verified_at, updated_at, updated_by_user_id`
              : `update runtime_provider_configuration
               set configuration = $2,
                   verified_external_identity = $3,
                   version = version + 1,
                   verified_at = now(),
                   updated_at = now(),
                   updated_by_user_id = $4
               where provider = $1
               returning provider, configuration, verified_external_identity, version,
                         verified_at, updated_at, updated_by_user_id`,
            [
              input.provider,
              JSON.stringify(input.configuration),
              JSON.stringify(input.identity),
              input.updatedByUserId,
            ],
          );
          const saved = result.rows[0];
          if (saved === undefined) throw new Error("provider configuration save returned no row");
          const parsed = parseRow(saved);
          await writeProviderActivation(
            transaction,
            input.provider,
            input.identity.id,
            parsed.version,
          );
          return parsed;
        }),
      );
    },
    activate(input) {
      if (input.provider === "slack") {
        return locks.withLock(`provider-configuration:slack:${input.identity.id}`, () =>
          database.transaction(async (transaction) => {
            await lockSlackApplication(locks, transaction, input.identity.id);
            const existing = await transaction.query<{ version: number }>(
              "select version from runtime_slack_app_configuration where app_id = $1 for update",
              [input.identity.id],
            );
            if (
              input.configurationVersion !== 0 &&
              existing.rows[0]?.version !== input.configurationVersion
            ) {
              throw new ProviderConfigurationConflictError();
            }
            await writeSlackActivation(
              transaction,
              input.identity.id,
              input.configurationVersion,
              input.legacySlackApp,
            );
          }),
        );
      }
      return locks.withLock(`provider-configuration:${input.provider}`, () =>
        database.transaction(async (transaction) => {
          await lockProviderActivation(locks, transaction, input.provider);
          await requireCompatibleConnections(transaction, input.provider, input.identity.id);
          await writeProviderActivation(
            transaction,
            input.provider,
            input.identity.id,
            input.configurationVersion,
          );
        }),
      );
    },
    completeSlackInstallation(input) {
      if (connections === undefined) throw new Error("Slack application persistence unavailable");
      return connections.completeSlackProviderApplication({
        ...input.binding,
        providerConfiguration: {
          configuration: input.configuration,
          identity: input.identity,
          expectedVersion: input.expectedVersion,
          updatedByUserId: input.updatedByUserId,
          displayName: input.identity.name,
        },
      });
    },
    completeLinearInstallation(input) {
      if (connections === undefined) throw new Error("Linear application persistence unavailable");
      return connections.completeLinearProviderApplication({
        ...input.binding,
        providerConfiguration: {
          configuration: input.configuration,
          identity: input.identity,
          expectedVersion: input.expectedVersion,
          updatedByUserId: input.updatedByUserId,
        },
      });
    },
    completeSlackSocketApplication(input) {
      const { appId, teamId, teamName, botUserId, botAccessToken, scopes } = input.installation;
      if (appId !== input.configuration.appId || appId !== input.identity.id) {
        throw new Error("Slack installation and configuration do not match");
      }
      return locks.withLock(`provider-configuration:slack:${appId}`, () =>
        database.transaction(async (transaction) => {
          await lockSlackApplication(locks, transaction, appId);
          const saved = await writeSlackConfiguration(transaction, input);
          try {
            await bindSlackInstallation(locks, transaction, {
              organizationId: input.organizationId,
              providerApplicationId: appId,
              teamId,
              teamName,
              botUserId,
              botAccessToken,
              scopes,
              connectedByUserId: input.updatedByUserId,
            });
          } catch (error) {
            if (!(error instanceof Error) || error.name !== "ConnectionConflictError") throw error;
            error.name = "ProviderApplicationIdentityConflictError";
            throw error;
          }
          await writeSlackActivation(transaction, appId, saved.version);
          return saved;
        }),
      );
    },
  };
}

const slackConfigurationSelect = `select 'slack' as provider, configuration.configuration,
  configuration.verified_external_identity, configuration.version, configuration.verified_at,
  configuration.updated_at, configuration.updated_by_user_id,
  activation.configuration_version = configuration.version as slack_active,
  activation.legacy as slack_legacy
  from runtime_slack_app_configuration configuration
  left join runtime_slack_app_activation activation using (app_id)`;

type RuntimeTransaction = Parameters<Locks["withTxLock"]>[0];

async function writeSlackConfiguration(
  transaction: RuntimeTransaction,
  input:
    | Parameters<ProviderApplicationStore["save"]>[0]
    | Parameters<ProviderApplicationStore["completeSlackSocketApplication"]>[0],
): Promise<StoredProviderApplication> {
  const current = await transaction.query<{ version: number }>(
    "select version from runtime_slack_app_configuration where app_id = $1 for update",
    [input.identity.id],
  );
  if (current.rows[0]?.version !== input.expectedVersion) {
    throw new ProviderConfigurationConflictError();
  }
  const saved = await transaction.query<ProviderConfigurationRow>(
    `insert into runtime_slack_app_configuration
       (app_id, configuration, verified_external_identity, version, verified_at, updated_at, updated_by_user_id, display_name)
     values ($1, $2, $3, 1, now(), now(), $4, $5)
     on conflict (app_id) do update set configuration = excluded.configuration,
       verified_external_identity = excluded.verified_external_identity, display_name = excluded.display_name,
       version = runtime_slack_app_configuration.version + 1,
       verified_at = now(), updated_at = now(), updated_by_user_id = excluded.updated_by_user_id
     returning 'slack' as provider, configuration, verified_external_identity, version,
       verified_at, updated_at, updated_by_user_id`,
    [
      input.identity.id,
      JSON.stringify(input.configuration),
      JSON.stringify(input.identity),
      input.updatedByUserId,
      input.identity.name,
    ],
  );
  const row = saved.rows[0];
  if (row === undefined) throw new Error("Slack configuration save returned no row");
  return parseRow(row);
}

async function writeSlackActivation(
  transaction: RuntimeTransaction,
  appId: string,
  configurationVersion: number,
  legacy = false,
): Promise<void> {
  await transaction.query(
    `insert into runtime_slack_app_activation (app_id, configuration_version, activated_at, legacy)
     values ($1, $2, now(), $3)
     on conflict (app_id) do update set configuration_version = excluded.configuration_version,
       activated_at = now(), legacy = runtime_slack_app_activation.legacy or excluded.legacy`,
    [appId, configurationVersion, legacy],
  );
}

async function lockProviderActivation(
  locks: Locks,
  transaction: Parameters<Locks["withTxLock"]>[0],
  provider: Provider,
): Promise<void> {
  await locks.withTxLock(transaction, JSON.stringify(["provider-application", provider]));
}

async function requireCompatibleConnections(
  transaction: Parameters<Locks["withTxLock"]>[0],
  provider: Provider,
  applicationId: string,
): Promise<void> {
  const table = connectionTable(provider);
  const conflicts = await transaction.query<{ conflict: boolean }>(
    `select exists (
       select 1 from ${table}
       where provider_application_id is null or provider_application_id <> $1
     ) as conflict`,
    [applicationId],
  );
  if (conflicts.rows[0]?.conflict === true) {
    const error = new Error("provider application identity conflicts with active connections");
    error.name = "ProviderApplicationIdentityConflictError";
    throw error;
  }
}

async function writeProviderActivation(
  transaction: Parameters<Locks["withTxLock"]>[0],
  provider: Provider,
  applicationId: string,
  configurationVersion: number,
): Promise<void> {
  await transaction.query(
    `insert into runtime_provider_activation
       (provider, provider_application_id, configuration_version, activated_at)
     values ($1, $2, $3, now())
     on conflict (provider) do update
       set provider_application_id = excluded.provider_application_id,
           configuration_version = excluded.configuration_version,
           activated_at = excluded.activated_at`,
    [provider, applicationId, configurationVersion],
  );
}

function connectionTable(provider: Provider): string {
  if (provider === "github") return "github_connections";
  if (provider === "slack") return "slack_connections";
  if (provider === "linear") return "linear_connections";
  return "discord_connections";
}

function parseRow(row: ProviderConfigurationRow): StoredProviderApplication {
  const provider = providerSchema(row.provider);
  const configuration = parseProviderApplicationConfiguration(row.configuration);
  const identity = identitySchema.parse(row.verified_external_identity);
  if (configuration.provider !== provider || identity.provider !== provider) {
    throw new Error("stored provider configuration has inconsistent provider identity");
  }
  return {
    provider,
    configuration,
    identity: identity as ProviderApplicationIdentity,
    version: row.version,
    verifiedAt: new Date(row.verified_at),
    updatedAt: new Date(row.updated_at),
    updatedByUserId: row.updated_by_user_id,
    ...(provider === "slack"
      ? {
          slackActive: row.slack_active === true,
          legacySlackApp: row.slack_legacy === true,
        }
      : {}),
  };
}

function providerSchema(value: string): Provider {
  if (value === "github" || value === "slack" || value === "discord" || value === "linear") {
    return value;
  }
  throw new Error("stored provider configuration has invalid provider");
}
