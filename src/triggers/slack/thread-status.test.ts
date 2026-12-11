import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createMemoryDatabase } from "../../db/memory.js";
import { createSlackBotClient } from "./client.js";
import { createSlackThreadStatus } from "./thread-status.js";

describe("Slack thread status reconciliation", () => {
  it("restores a compatibility indicator after a reply and refreshes it during a long run", async () => {
    const fixture = createFixture({ compatibility: true });
    const run = await fixture.startRun();
    await fixture.worker.processAvailable();
    assert.deepEqual(fixture.statuses, ["is working…"]);

    // A bot reply clears the compatibility indicator. The reply adapter wakes existing work.
    await fixture.worker.schedule(fixture.target, false);
    await fixture.worker.processAvailable();
    assert.deepEqual(fixture.statuses, ["is working…", "is working…"]);

    await fixture.advance(5_000);
    assert.equal(fixture.statuses.length, 2);
    await fixture.advance(55_000);
    assert.deepEqual(fixture.statuses, ["is working…", "is working…", "is working…"]);

    await fixture.database.succeedTriggerRun(run.id);
    await fixture.worker.schedule(fixture.target, false);
    await fixture.worker.processAvailable();
    assert.equal(fixture.statuses.at(-1), "");
    await fixture.advance(60_000);
    assert.equal(fixture.statuses.length, 4);
  });

  it("periodically refreshes an active Agent Session", async () => {
    const fixture = createFixture();
    await fixture.startRun();
    await fixture.worker.processAvailable();
    await fixture.advance(60_000);
    assert.deepEqual(fixture.statuses, ["processing", "processing"]);
  });

  it("recovers a possible in-flight Slack write from an interrupted worker", async () => {
    const fixture = createFixture();
    const run = await fixture.startRun();
    // The original worker durably started the call, then crashed before acknowledging Slack.
    await fixture.database.markSlackThreadProcessingAttempt(fixture.target);
    await fixture.database.succeedTriggerRun(run.id);
    await fixture.restart().processAvailable();
    assert.deepEqual(fixture.statuses, ["active"]);
    assert.deepEqual(await fixture.database.listDueSlackThreadStatuses("A1", fixture.now(), 4), []);
  });

  it("honors Retry-After across restarts and terminal/reply wakeups, then clears", async () => {
    const fixture = createFixture();
    const run = await fixture.startRun();
    await fixture.worker.processAvailable();

    await fixture.database.failWorkflowRun(run.id, "failed", "agent exited");
    fixture.respondToClearWith429();
    await fixture.worker.schedule(fixture.target, false);
    await fixture.worker.processAvailable();
    assert.deepEqual(fixture.statuses, ["processing", "active"]);

    const restarted = fixture.restart();
    await restarted.schedule(fixture.target, false);
    await fixture.advance(59_999, restarted);
    assert.equal(fixture.statuses.length, 2);
    await fixture.advance(1, restarted);
    assert.deepEqual(fixture.statuses, ["processing", "active", "active"]);
    await fixture.advance(60_000, restarted);
    assert.equal(fixture.statuses.length, 3);
  });

  it("retires status work when Slack reports a permanent clear failure", async () => {
    const fixture = createFixture({ permanentClearError: true });
    const run = await fixture.startRun();
    await fixture.worker.processAvailable();
    await fixture.database.succeedTriggerRun(run.id);
    await fixture.worker.schedule(fixture.target, false);
    await fixture.worker.processAvailable();
    await fixture.advance(60_000, fixture.restart());
    assert.deepEqual(fixture.statuses, ["processing", "active"]);
    assert.deepEqual(await fixture.database.listDueSlackThreadStatuses("A1", fixture.now(), 4), []);
  });

  it("keeps overlapping runs active and ignores a worker belonging to another Slack app", async () => {
    const fixture = createFixture();
    const first = await fixture.startRun();
    await fixture.restart("A2").processAvailable();
    assert.deepEqual(fixture.statuses, []);
    const second = await fixture.startRun();
    await fixture.worker.processAvailable();

    await fixture.database.succeedTriggerRun(first.id);
    await fixture.worker.schedule(fixture.target, false);
    await fixture.worker.processAvailable();
    assert.deepEqual(fixture.statuses, ["processing", "processing"]);

    await fixture.database.succeedTriggerRun(second.id);
    await fixture.advance(60_000);
    assert.deepEqual(fixture.statuses, ["processing", "processing", "active"]);
  });

  it("does not open an idle Slack session when a queued run finishes before its first call", async () => {
    const fixture = createFixture();
    const run = await fixture.startRun();
    await fixture.database.succeedTriggerRun(run.id);
    await fixture.worker.processAvailable();
    assert.deepEqual(fixture.statuses, []);
    assert.deepEqual(await fixture.database.listDueSlackThreadStatuses("A1", fixture.now(), 4), []);
  });
});

function createFixture(options: { compatibility?: boolean; permanentClearError?: boolean } = {}) {
  const target = {
    connectionId: "test-installation",
    organizationId: "test-organization",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1700000000.000001",
  };
  let clock = new Date("2026-12-01T12:00:00Z");
  const now = () => clock;
  const database = createMemoryDatabase({
    organizationIds: [target.organizationId],
    slackConnections: [
      {
        id: target.connectionId,
        organizationId: target.organizationId,
        slug: "slack",
        teamId: target.teamId,
        teamName: "Test Team",
        botUserId: "UBOT",
        botAccessToken: "fixture",
        scopes: [],
        providerApplicationId: "A1",
      },
    ],
    now,
  });
  const statuses: string[] = [];
  let rateLimitNextClear = false;
  const client = createSlackBotClient({
    tokenForWorkspace: async (org, team, connection) => {
      assert.equal(org, target.organizationId);
      assert.equal(team, target.teamId);
      assert.equal(connection, target.connectionId);
      return "fixture";
    },
    fetch: async (input, init) => {
      assert.ok(typeof init?.body === "string");
      const body: unknown = JSON.parse(init.body);
      assert.ok(typeof body === "object" && body !== null && "status" in body);
      const status = body.status;
      assert.ok(typeof status === "string");
      assert.deepEqual(body, {
        channel_id: target.channelId,
        thread_ts: target.threadTs,
        status,
      });
      const url = new URL(input instanceof Request ? input.url : input);
      if (options.compatibility === true && url.pathname.endsWith("/agents.sessions.setStatus")) {
        return Response.json({ ok: false, error: "feature_disabled" });
      }
      statuses.push(status);
      if (status === "active" && rateLimitNextClear) {
        rateLimitNextClear = false;
        return new Response(null, { status: 429, headers: { "retry-after": "60" } });
      }
      if (status === "active" && options.permanentClearError === true) {
        return Response.json({ ok: false, error: "not_in_channel" });
      }
      return Response.json({ ok: true });
    },
  });
  const restart = (appId = "A1") => createSlackThreadStatus({ database, appId, client, now });
  const worker = restart();
  return {
    database,
    target,
    now,
    worker,
    restart,
    statuses,
    respondToClearWith429() {
      rateLimitNextClear = true;
    },
    async advance(ms: number, instance = worker) {
      clock = new Date(clock.getTime() + ms);
      await instance.processAvailable();
    },
    async startRun() {
      const { run } = await database.createAcceptedTriggerRun({
        organizationId: target.organizationId,
        projectId: "test-project",
        configurationRevisionId: "test-revision",
        providerEventReceiptId: randomUUID(),
        configuredTriggerName: "slack",
        prompt: "fixture",
        inputs: {},
        triggerContext: { provider: "slack", target },
        outputContext: target,
        deadlineAt: new Date(clock.getTime() + 7_200_000),
        stepIds: ["first"],
        createdAt: clock,
      });
      await worker.schedule(target, true);
      return run;
    },
  };
}
