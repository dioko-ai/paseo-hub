import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createHubApplication } from "../app.js";
import { parseCompiledHubConfig } from "../config/compiler.js";
import { createMemoryDatabase } from "../db/memory.js";
import type { Database, SlackConnectionRecord } from "../db/types.js";
import { createUnlimitedEntitlementsService } from "../entitlements/test-utils.js";
import { InstalledTriggerSchema } from "../public-api/contracts.js";
import {
  acceptingAgentValidator,
  catalogAgentValidator,
  disconnectedAgentValidator,
} from "../test-utils/agent-validator.js";
import { OrganizationTriggerStore } from "./store.js";

describe("organization trigger store", () => {
  it("creates and updates one hidden runtime without exposing a project", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const { trigger: first } = await store.save({ yaml: triggerYaml(true), userId: null });
    const { trigger: second } = await store.save({
      triggerId: first.id,
      yaml: triggerYaml(false),
      userId: null,
    });

    assert.equal(second.id, first.id);
    assert.equal(second.runtimeProjectId, first.runtimeProjectId);
    assert.equal(second.enabled, false);
    assert.equal((await database.listProjectsForOrganization("org")).length, 0);
    assert.equal((await store.activeRevision(second)).version, 2);
  });

  it("preserves an implicit app pin across prompt edits and goes dormant if that app disconnects", async () => {
    const database = await enrolledDatabase();
    const original = slackConnection("1", "triage");
    const second = slackConnection("2", "deploy");
    const connections = [original];
    useSlackConnections(database, connections);
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const yaml = slackTriggerYaml();
    const { trigger } = await store.save({ yaml, userId: null });

    connections.push(second);
    const edited = yaml.replace("Handle it", "Handle it carefully");
    const { trigger: updated } = await store.save({
      triggerId: trigger.id,
      yaml: edited,
      userId: null,
    });
    const revision = await store.activeRevision(updated);
    assert.equal(slackFilters(revision.normalizedConfiguration)?.slackAppId, "A1");
    assert.deepEqual(
      (await store.validate(edited, revision)).resolved.routes.map(
        ({ connectionId }) => connectionId,
      ),
      [original.id],
    );

    connections.shift();
    const adjusted = edited.replace("Handle it carefully", "Handle it slowly");
    const prepared = await store.validate(adjusted, revision);
    assert.equal(slackFilters(prepared.resolved.configuration)?.slackAppId, "A1");
    assert.deepEqual(prepared.resolved.routes, []);

    const reassigned = adjusted.replace("slack.mention: {", "slack.mention: { connection: deploy,");
    const saved = await store.save({ triggerId: trigger.id, yaml: reassigned, userId: null });
    assert.equal(
      slackFilters((await store.activeRevision(saved.trigger)).normalizedConfiguration)
        ?.connectionId,
      second.id,
    );
  });

  it.each([
    "slack.mention: { connection: triage, filters: { from_users: [U1] } }",
    "slack.mention: { filters: { from_users: [U1], workspace: triage } }",
  ])(
    "preserves a selected installation even if a different app reuses its slug (%s)",
    async (event) => {
      const database = await enrolledDatabase();
      const original = slackConnection("1", "triage");
      const connections = [original];
      useSlackConnections(database, connections);
      const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
      const yaml = triggerYaml(true).replace("manual.run: {}", event);
      const { trigger } = await store.save({ yaml, userId: null });

      connections[0] = slackConnection("2", "triage");
      await assert.rejects(
        store.save({
          triggerId: trigger.id,
          yaml: yaml.replace("Handle it", "Handle it carefully"),
          userId: null,
        }),
        /The saved Slack connection is unavailable/u,
      );
    },
  );

  it("limits edits of a pre-upgrade wildcard trigger to legacy Slack installations", async () => {
    const database = await enrolledDatabase();
    const connections: SlackConnectionRecord[] = [];
    useSlackConnections(database, connections);
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const yaml = slackTriggerYaml();
    // Pre-upgrade wildcard revisions have no persisted Slack app or connection ID.
    const { trigger } = await store.save({ yaml, userId: null });
    const previous = await store.activeRevision(trigger);
    assert.equal(slackFilters(previous.normalizedConfiguration)?.slackAppId, undefined);

    const second = slackConnection("2", "deploy");
    const edited = yaml.replace("Handle it", "Handle it carefully");
    connections.push(second);
    assert.deepEqual((await store.validate(edited, previous)).resolved.routes, []);

    const legacy = { ...slackConnection("1", "triage"), legacy: true };
    connections.push(legacy);
    const { resolved } = await store.validate(edited, previous);
    assert.equal(slackFilters(resolved.configuration)?.slackAppId, "A1");
    assert.deepEqual(
      resolved.routes.map(({ connectionId }) => connectionId),
      [legacy.id],
    );
  });

  it("validates and reinstalls an unchanged pinned trigger through the public API", async () => {
    const database = await enrolledDatabase();
    const connections = [slackConnection("1", "triage")];
    useSlackConnections(database, connections);
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const yaml = slackTriggerYaml();
    const { trigger } = await store.save({ yaml, userId: null });
    connections.push(slackConnection("2", "deploy"));

    const app = createHubApplication({
      database,
      entitlements: createUnlimitedEntitlementsService(),
      publicApi: {
        status: "enabled",
        authenticator: {
          authorize: async (_request, scope) => ({
            status: "authorized",
            access: {
              kind: "apiKey",
              credentialId: "key-1",
              organizationId: "org",
              scopes: [scope],
            },
          }),
        },
      },
    });
    const request = (operation: string) =>
      new Request(`https://hub.test/api/v1/triggers/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ yaml }),
      });
    const validation = await app.publicApi.handle(request("validate"));
    assert.equal(validation.status, 200, await validation.text());
    const installation = await app.publicApi.handle(request("install"));
    assert.equal(installation.status, 201, await installation.clone().text());
    assert.equal(InstalledTriggerSchema.parse(await installation.json()).triggerId, trigger.id);
    const [installed] = await store.list();
    assert.ok(installed);
    const revision = await store.activeRevision(installed);
    assert.equal(slackFilters(revision.normalizedConfiguration)?.slackAppId, "A1");
  });

  it("fails validation before creating storage when the daemon is unknown", async () => {
    const database = createMemoryDatabase({ organizationIds: ["org"] });
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());

    await assert.rejects(store.save({ yaml: triggerYaml(true), userId: null }), /daemon/u);
    assert.equal((await store.list()).length, 0);
    assert.equal((await database.listProjectsForOrganization("org")).length, 0);
  });

  it("rejects a relative working directory at the authoring boundary", async () => {
    const database = createMemoryDatabase({ organizationIds: ["org"] });
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const yaml = triggerYaml(true).replace("cwd: /workspace", "cwd: workspace");
    await assert.rejects(store.save({ yaml, userId: null }), /absolute path/iu);
  });

  /**
   * The production failures: `Invalid mode 'default' for provider 'opencode'. Available modes:
   * build, plan` was thrown by the daemon at launch, after Hub had accepted the document. The
   * daemon's catalog is the authority, and Hub asks it before anything is stored.
   */
  it("rejects a mode the target daemon does not offer, before creating storage", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({ opencode: { modes: ["build", "plan"] } }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true).replace(
          "agent: { provider: codex, mode: full-access }",
          "agent: { provider: opencode, mode: default }",
        ),
        userId: null,
      }),
      /run\.agent\.mode: Mode 'default' is not available for provider 'opencode'/u,
    );
    assert.equal((await store.list()).length, 0);
  });

  it("rejects a model the target daemon does not offer", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({ codex: { models: ["gpt-5.4"], modes: ["full-access"] } }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true).replace(
          "agent: { provider: codex, mode: full-access }",
          "agent: { provider: codex, model: gpt-2, mode: full-access }",
        ),
        userId: null,
      }),
      /run\.agent\.model: Model 'gpt-2' is not available/u,
    );
  });

  /**
   * #209: the model picker lists the OpenCode models of the target working directory, so saving
   * must ask the daemon about that directory, not its global catalog.
   */
  it("accepts a model the daemon offers only in the target working directory", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator(
        { opencode: { models: [], modes: ["build"] } },
        { "/workspace": { opencode: { models: ["openai/gpt-6.1-sol"], modes: ["build"] } } },
      ),
    );

    await store.save({
      yaml: triggerYaml(true).replace(
        "agent: { provider: codex, mode: full-access }",
        "agent: { provider: opencode, model: openai/gpt-6.1-sol, mode: build }",
      ),
      userId: null,
    });
    assert.equal((await store.list()).length, 1);
  });

  it.each(["pi", "custom-provider"])(
    "accepts daemon provider %s without a mode",
    async (provider) => {
      const database = await enrolledDatabase();
      const store = new OrganizationTriggerStore(
        database,
        "org",
        catalogAgentValidator({ [provider]: { modes: [] } }),
      );
      await store.save({
        yaml: triggerYaml(true).replace(
          "provider: codex, mode: full-access",
          `provider: ${provider}`,
        ),
        userId: null,
      });
      assert.equal((await store.list()).length, 1);
    },
  );

  it("refuses a new trigger while the target daemon cannot be asked", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());

    await assert.rejects(
      store.save({ yaml: triggerYaml(true), userId: null }),
      /run\.target\.daemon: "devbox" is not connected, so Hub cannot check this agent against it/u,
    );
  });

  it("still saves a prompt edit while the daemon is offline when the agent is unchanged", async () => {
    const database = await enrolledDatabase();
    const connected = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const { trigger } = await connected.save({ yaml: triggerYaml(true), userId: null });
    const offline = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());

    const { trigger: edited } = await offline.save({
      triggerId: trigger.id,
      yaml: triggerYaml(true).replace("prompt: Handle it", "prompt: Handle it carefully"),
      userId: null,
    });
    assert.equal((await offline.activeRevision(edited)).version, 2);

    await assert.rejects(
      offline.save({
        triggerId: trigger.id,
        yaml: triggerYaml(true).replace("mode: full-access", "mode: read-only"),
        userId: null,
      }),
      /"devbox" is not connected/u,
    );
  });

  it("validates every agent choice against the daemon", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({
        codex: { modes: ["full-access"] },
        opencode: { modes: ["build"] },
      }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true)
          .replace(
            "on:\n",
            "inputs:\n  runtime: { type: string, required: true, choices: [fast, slow] }\non:\n",
          )
          .replace(
            "agent: { provider: codex, mode: full-access }",
            `agent:
    select: \${{ carniceria.inputs.runtime }}
    choices:
      fast: { provider: codex, mode: full-access }
      slow: { provider: opencode, mode: default }`,
          ),
        userId: null,
      }),
      /run\.agent\.choices\.slow\.mode: Mode 'default' is not available/u,
    );
  });
});

function slackConnection(suffix: string, slug: string): SlackConnectionRecord {
  return {
    id: `00000000-0000-4000-8000-00000000000${suffix}`,
    organizationId: "org",
    teamId: "T1",
    slug,
    teamName: "Acme",
    botUserId: `U${suffix}`,
    botAccessToken: "fixture",
    scopes: [],
    providerApplicationId: `A${suffix}`,
    legacy: false,
  };
}

function useSlackConnections(database: Database, connections: SlackConnectionRecord[]): void {
  database.organizationConnectionUsage = async () => ({
    github: [],
    discord: [],
    linear: [],
    slack: connections,
  });
}

function slackFilters(configuration: unknown) {
  return parseCompiledHubConfig(configuration).triggers.find(({ on }) => on === "slack.mention")
    ?.filters;
}

function slackTriggerYaml(): string {
  return triggerYaml(true).replace(
    "manual.run: {}",
    "slack.mention: { filters: { from_users: [U1] } }",
  );
}

async function enrolledDatabase(): Promise<Database> {
  const database = createMemoryDatabase({ organizationIds: ["org"] });
  await database.issueEnrollmentToken({
    id: "token",
    verifier: "token-verifier",
    organizationId: "org",
    expiresAt: new Date("2026-08-29T22:00:00.000Z"),
    consumedAt: null,
  });
  await database.enrollDaemon({
    daemonId: "daemon-00000000",
    idempotencyKey: "daemon-key",
    suggestedSlug: "devbox",
    tokenVerifier: "token-verifier",
    serverId: "server",
    daemonPublicKey: "public-key",
    credentialVerifier: "credential-verifier",
    permissions: ["hub.execute"],
    now: new Date("2026-08-29T21:00:00.000Z"),
  });
  return database;
}

function triggerYaml(enabled: boolean): string {
  return `name: manual-task
enabled: ${String(enabled)}
on:
  manual.run: {}
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
  max_runtime: 1h
  idle_timeout: 5m
`;
}
