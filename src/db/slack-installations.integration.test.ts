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

  it.each(["embedded", "postgres"] as const)(
    "retains newer Slack status work and honors its retry window in %s",
    async (engine) => {
      const fixture =
        engine === "embedded" ? await createEmbeddedFixture() : await createPostgresFixture();
      try {
        const { runtime, locks } = fixture;
        await seedSingleApp(fixture);
        await runtime.migrate();
        const database = createDatabase(runtime, locks);
        const key = {
          connectionId: originalConnectionId,
          channelId: "C123",
          threadTs: "1717171717.123456",
        };
        const start = new Date("2026-12-11T20:00:00Z");
        const retry = new Date("2026-12-11T20:01:00Z");

        await database.scheduleSlackThreadStatus(key, start, false);
        assert.equal(await database.findDueSlackThreadStatus(key, start), undefined);

        await database.scheduleSlackThreadStatus(key, start, true);
        assert.deepEqual(await database.listDueSlackThreadStatuses(secondAppId, start, 10), []);
        assert.equal(
          (await database.listDueSlackThreadStatuses(originalAppId, start, 10)).length,
          1,
        );
        const initial = await database.findDueSlackThreadStatus(key, start);
        assert.ok(initial);
        assert.equal(initial.processingAttempted, false);

        await database.markSlackThreadProcessingAttempt(key);
        await database.scheduleSlackThreadStatus(key, start, false);
        await database.settleSlackThreadStatus(initial, null);
        const updated = await database.findDueSlackThreadStatus(key, start);
        assert.ok(updated);
        assert.equal(updated.processingAttempted, true);
        assert.ok(updated.revision > initial.revision);

        await database.deferSlackThreadStatus(key, retry);
        await database.scheduleSlackThreadStatus(key, start, true);
        assert.deepEqual(await database.listDueSlackThreadStatuses(originalAppId, start, 10), []);
        assert.equal(await database.findDueSlackThreadStatus(key, start), undefined);
        const ready = await database.findDueSlackThreadStatus(key, retry);
        assert.ok(ready);
        await database.settleSlackThreadStatus(ready, null);
        assert.equal(await database.findDueSlackThreadStatus(key, retry), undefined);
      } finally {
        await fixture.cleanup();
      }
    },
    120_000,
  );

  it.each(["embedded", "postgres"] as const)(
    "finds active Slack thread runs by installation in %s",
    async (engine) => {
      const fixture =
        engine === "embedded" ? await createEmbeddedFixture() : await createPostgresFixture();
      try {
        const { runtime, locks } = fixture;
        await seedSingleApp(fixture);
        await runtime.migrate();
        const database = createDatabase(runtime, locks);
        const projectId = "30000000-0000-4000-8000-000000000001";
        await runtime.query(
          "insert into projects (id, organization_id, name, slug) values ($1, $2, 'Test', 'test')",
          [projectId, workspaceOwner],
        );
        const revision = await database.insertProjectConfigurationRevision({
          projectId,
          sourceKind: "manual",
          sourceEvidence: { kind: "test" },
          normalizedConfiguration: { environments: [], triggers: [] },
          contentHash: "slack-thread-status-fixture",
        });
        await database.activateProjectConfigurationRevision(projectId, revision.id);
        const thread = { teamId, channelId: "C123", threadTs: "1717171717.123456" };
        const original = {
          ...thread,
          organizationId: workspaceOwner,
          connectionId: originalConnectionId,
          includeLegacyTargets: true,
        };
        const second = {
          ...original,
          connectionId: "10000000-0000-4000-8000-000000000002",
          includeLegacyTargets: false,
        };
        const createWorkflow = async (
          workflowDeliveryId: string,
          triggerContext: unknown,
          outputContext: unknown,
        ) => {
          const receipt = await database.persistManualEvent({
            organizationId: workspaceOwner,
            projectId,
            deliveryId: workflowDeliveryId,
            source: "manual.test_slack_status",
            payload: {},
            receivedAt: new Date(),
          });
          if (receipt.status !== "accepted")
            throw new Error("Expected an accepted trigger receipt");
          const { run } = await database.createAcceptedTriggerRun({
            organizationId: workspaceOwner,
            projectId,
            configurationRevisionId: revision.id,
            providerEventReceiptId: receipt.event.providerEventReceiptId,
            configuredTriggerName: "test-slack-status",
            prompt: "Check thread status.",
            inputs: {},
            triggerContext,
            outputContext,
            deadlineAt: new Date(Date.now() + 60_000),
            stepIds: ["agent"],
          });
          return run;
        };

        const legacyRun = await createWorkflow(
          "legacy-delivery",
          { provider: "slack", target: thread },
          {},
        );
        assert.equal(await database.hasActiveSlackThreadRun(original), true);
        assert.equal(
          await database.hasActiveSlackThreadRun({ ...original, includeLegacyTargets: false }),
          false,
        );
        assert.equal(await database.hasActiveSlackThreadRun(second), false);

        const secondRun = await createWorkflow(
          "second-delivery",
          { provider: "slack", event: { slack: { connection_id: second.connectionId } } },
          thread,
        );
        assert.equal(await database.hasActiveSlackThreadRun(second), true);
        assert.equal(
          await database.hasActiveSlackThreadRun({ ...second, organizationId: otherOrganization }),
          false,
        );
        assert.equal(
          await database.hasActiveSlackThreadRun({ ...second, threadTs: "1717171717.123457" }),
          false,
        );

        const standalone = await database.insertAgentExecution({
          organizationId: workspaceOwner,
          projectId,
          configurationRevisionId: revision.id,
          machineId: null,
          triggerContext: {
            provider: "slack",
            target: { ...thread, connectionId: second.connectionId },
          },
          outputContext: {},
        });
        await database.succeedTriggerRun(legacyRun.id);
        await database.succeedTriggerRun(secondRun.id);
        assert.equal(await database.hasActiveSlackThreadRun(original), false);
        assert.equal(await database.hasActiveSlackThreadRun(second), true);
        await database.transitionAgentExecution(standalone.id, "failed", { result: null });
        assert.equal(await database.hasActiveSlackThreadRun(second), false);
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
