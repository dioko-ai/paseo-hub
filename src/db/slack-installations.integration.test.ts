import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, it } from "vitest";
import { bindSlackInstallation } from "./connections.js";
import { ConnectionConflictError } from "./errors.js";
import { createDatabase } from "./pg.js";
import {
  embeddedDatabaseRuntime,
  postgresDatabaseRuntime,
  type DatabaseRuntimeBundle,
} from "./runtime/index.js";

const workspaceOwner = "slack-workspace-owner";
const otherOrganization = "slack-other-organization";
const teamId = "T123";
const originalAppId = "A123";
const secondAppId = "A456";
const originalConnectionId = "10000000-0000-4000-8000-000000000001";
const originalReceiptId = "20000000-0000-4000-8000-000000000001";
const deliveryId = "slack-E123";
const signatureHash = "existing-signature";

describe("Slack installation migration", () => {
  it.each(["embedded", "postgres"] as const)(
    "preserves original installation and replay while isolating a second app in %s",
    async (engine) => {
      const fixture =
        engine === "embedded" ? await createEmbeddedFixture() : await createPostgresFixture();
      try {
        const { runtime, locks } = fixture;
        await seedSingleApp(fixture);
        await runtime.migrate();
        const database = createDatabase(runtime, locks);

        const original = await database.findSlackConnection(teamId, originalAppId);
        assert.equal(original?.id, originalConnectionId);
        assert.equal(original?.slug, "existing-slack");
        assert.equal(original?.legacy, true);
        assert.equal(
          (await database.organizationConnectionUsage(workspaceOwner)).slack[0]?.appName,
          "First Slack App",
        );
        assert.deepEqual(
          (
            await runtime.query(
              "select app_id, configuration_version, legacy from runtime_slack_app_activation",
            )
          ).rows,
          [{ app_id: originalAppId, configuration_version: 4, legacy: true }],
        );

        const secondInstallation = {
          organizationId: workspaceOwner,
          providerApplicationId: secondAppId,
          teamId,
          teamName: "Existing Workspace",
          botUserId: "U456",
          botAccessToken: "second-test-token",
          scopes: [],
          connectedByUserId: "slack-operator",
        };
        await assert.rejects(
          runtime.transaction((transaction) =>
            bindSlackInstallation(locks, transaction, {
              ...secondInstallation,
              organizationId: otherOrganization,
            }),
          ),
          ConnectionConflictError,
        );
        await runtime.transaction((transaction) =>
          bindSlackInstallation(locks, transaction, secondInstallation),
        );

        const second = await database.findSlackConnection(teamId, secondAppId);
        assert.ok(second);
        assert.notEqual(second.id, originalConnectionId);
        assert.equal(second.legacy, false);
        assert.equal(await database.findSlackConnection(teamId), undefined);
        assert.equal(
          await database.findSlackConnectionById(otherOrganization, second.id),
          undefined,
        );

        const evidence = {
          teamId,
          deliveryId,
          signatureHash,
          source: "slack.mention",
          payload: {},
          receivedAt: new Date(),
        };
        const legacyReplay = await database.acceptSlackEvent({
          ...evidence,
          providerApplicationId: originalAppId,
        });
        assert.equal(legacyReplay.receiptId, originalReceiptId);
        const secondDelivery = await database.acceptSlackEvent({
          ...evidence,
          providerApplicationId: secondAppId,
        });
        assert.notEqual(secondDelivery.receiptId, originalReceiptId);
        assert.equal(
          (await database.findProviderEventReceiptById(secondDelivery.receiptId))?.connectionId,
          second.id,
        );
        assert.equal(
          (
            await database.acceptSlackEvent({
              ...evidence,
              providerApplicationId: secondAppId,
            })
          ).receiptId,
          secondDelivery.receiptId,
        );
        assert.equal(
          (await database.acceptSlackEvent({ ...evidence, providerApplicationId: "A000" })).status,
          "dropped",
        );
      } finally {
        await fixture.cleanup();
      }
    },
    120_000,
  );
});

async function createEmbeddedFixture(): Promise<
  DatabaseRuntimeBundle & { cleanup(): Promise<void> }
> {
  const root = await mkdtemp(join(tmpdir(), "hub-slack-installations-"));
  const baseline = new PGlite(root);
  try {
    await baseline.exec(`${migrationSchema};${migrationJournal}`);
    await baseline.transaction(async (transaction) => {
      for (const migration of singleAppMigrations) {
        for (const statement of migration.sql) await transaction.exec(statement);
        await transaction.query(recordMigration, [migration.hash, migration.folderMillis]);
      }
    });
  } finally {
    await baseline.close();
  }
  const bundle = await embeddedDatabaseRuntime(root);
  return {
    ...bundle,
    async cleanup() {
      try {
        await bundle.runtime.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

async function createPostgresFixture(): Promise<
  DatabaseRuntimeBundle & { cleanup(): Promise<void> }
> {
  const container = await new PostgreSqlContainer("postgres:17-alpine").start();
  const bundle = await postgresDatabaseRuntime(container.getConnectionUri());
  await bundle.runtime.transaction(async (transaction) => {
    await transaction.query(migrationSchema);
    await transaction.query(migrationJournal);
    for (const migration of singleAppMigrations) {
      for (const statement of migration.sql) {
        if (statement.trim() !== "") await transaction.query(statement);
      }
      await transaction.query(recordMigration, [migration.hash, migration.folderMillis]);
    }
  });
  return {
    ...bundle,
    async cleanup() {
      try {
        await bundle.runtime.close();
      } finally {
        await container.stop();
      }
    },
  };
}

const singleAppMigrations = readMigrationFiles({
  migrationsFolder: join(process.cwd(), "drizzle"),
}).slice(0, 56);
const migrationSchema = "create schema drizzle";
const migrationJournal = `create table drizzle.__drizzle_migrations (
  id serial primary key, hash text not null, created_at bigint
)`;
const recordMigration =
  "insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)";

async function seedSingleApp({ runtime }: DatabaseRuntimeBundle): Promise<void> {
  await runtime.transaction(async (transaction) => {
    await transaction.query(
      "insert into organization (id, name, slug) values ($1, 'Owner', 'workspace-owner'), ($2, 'Different', 'other-organization')",
      [workspaceOwner, otherOrganization],
    );
    await transaction.query(
      `insert into "user" (id, name, email) values ('slack-operator', 'Operator', 'slack-operator@example.test')`,
    );
    await transaction.query(
      `insert into runtime_provider_configuration
         (provider, configuration, verified_external_identity, version, verified_at)
       values ('slack', '{}', $1, 4, now())`,
      [JSON.stringify({ id: originalAppId, name: "First Slack App" })],
    );
    await transaction.query(
      `insert into runtime_provider_activation (provider, provider_application_id, configuration_version)
       values ('slack', $1, 4)`,
      [originalAppId],
    );
    await transaction.query(
      `insert into slack_connections
         (id, organization_id, team_id, slug, team_name, bot_user_id, bot_access_token, provider_application_id)
       values ($1, $2, $3, 'existing-slack', 'Existing Workspace', 'U123', 'original-test-token', $4)`,
      [originalConnectionId, workspaceOwner, teamId, originalAppId],
    );
    await transaction.query(
      `insert into provider_event_receipts
         (id, organization_id, provider, connection_id, resource_id, delivery_id, signature_hash,
          provider_application_id, source, payload, dropped_reason)
       values ($1, $2, 'slack', $3, $4, $5, $6, $7, 'slack.mention', '{}', 'no_project_route')`,
      [
        originalReceiptId,
        workspaceOwner,
        originalConnectionId,
        teamId,
        deliveryId,
        signatureHash,
        originalAppId,
      ],
    );
  });
}
