import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { createMemoryDatabase } from "../../db/memory.js";
import { createAttachmentCapabilityRegistry } from "../../attachments/capabilities.js";
import { createActiveProjectConfiguration } from "../../test-utils/project-configuration.js";
import {
  createSlackBotClient,
  type SlackBotClient,
  type SlackThreadMessage,
  type SlackThreadReadResult,
} from "./client.js";
import { createSlackTriggerProvider } from "./provider.js";
import { isAcceptedTriggerProviderMatch } from "../index.js";

describe("Slack Phase 1 trigger provider", () => {
  it("explains a monthly execution denial in the originating thread", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-28T23:00:00Z"));
    try {
      const database = createMemoryDatabase();
      const { project, revision, store } = await createActiveProjectConfiguration(
        database,
        configuration(),
        { organizationId: "org-1" },
      );
      const client = new RecordingSlackClient();
      const provider = createSlackTriggerProvider({
        configurationStoreForProject: () => store,
        botUserIdForWorkspace: () => Promise.resolve("UBOT"),
        client,
        billingUrlForOrganization: async () => "https://hub.paseo.sh/o/acme/settings/billing",
      });
      const match = (await provider.match(external(project.id, revision.id)))[0];
      if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
      await provider.onAgentExecutionFailed?.(
        match.triggerContext,
        match.outputContext,
        JSON.stringify({
          error: "entitlement_denied",
          entitlement: "executions.monthly",
          kind: "meter",
          limit: 50,
          current: 236,
        }),
      );
      assert.equal(
        client.messages[0]?.content,
        "This org has used its 50 free runs for September. Runs reset on October 1, or upgrade to Pro under Billing: https://hub.paseo.sh/o/acme/settings/billing",
      );
      assert.equal(client.messages[0]?.threadTs, "1700000000.000001");
    } finally {
      vi.useRealTimers();
    }
  });
  it("accepts the explicit wildcard without a pointless username lookup", async () => {
    const database = createMemoryDatabase();
    const wildcard = configuration();
    wildcard.triggers[0]!.filters.from_users = ["*"];
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      wildcard,
      { organizationId: "org-1" },
    );
    const client = new RecordingSlackClient();
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });

    const matched = await provider.match(
      external(project.id, revision.id, { authorId: "U-ANYONE" }),
    );

    assert.notEqual(typeof matched, "string");
    assert.deepEqual(client.userLookups, []);
  });

  it("resolves the authored Slack username once before matching", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      usernameConfiguration(),
      { organizationId: "org-1" },
    );
    const client = new RecordingSlackClient({ username: "operator" });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });

    const matched = await provider.match(external(project.id, revision.id));
    assert.notEqual(typeof matched, "string");
    assert.deepEqual(client.userLookups, ["U1"]);

    const rejected = await createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient({ username: "someone-else" }),
    }).match(external(project.id, revision.id));
    assert.equal(rejected, "trigger_filters_rejected");
  });

  it("normalizes typed inputs identically at the provider boundary", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      inputConfiguration(),
      { organizationId: "org-1" },
    );
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
    });

    const match = (
      await provider.match(
        external(project.id, revision.id, { content: "<@UBOT> repo=hub agent=opus investigate" }),
      )
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.deepEqual(match.invocation, {
      status: "accepted",
      prompt: "<@UBOT> repo=hub agent=opus investigate",
      inputs: { repo: "hub", agent: "opus" },
    });
  });

  it("parses typed inputs after a matched command marker", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      inputMarkerConfiguration(),
      { organizationId: "org-1" },
    );
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
    });

    const match = (
      await provider.match(
        external(project.id, revision.id, { content: "<@UBOT> run repo=hub investigate" }),
      )
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.invocation.prompt, "<@UBOT> run repo=hub investigate");
    assert.equal(match.invocation.inputs["repo"], "hub");
  });

  it("preserves the complete message when the mention is last", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
    });
    const prompt = "Do the whole thing first <@UBOT>";

    const match = (await provider.match(external(project.id, revision.id, { content: prompt })))[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.invocation.prompt, prompt);
  });

  it("uses exact input filters to select one configured trigger", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      inputFilterFanoutConfiguration(),
      { organizationId: "org-1" },
    );
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
    });

    const matches = await provider.match(
      external(project.id, revision.id, { content: "<@UBOT> repo=hub investigate" }),
    );
    if (typeof matches === "string") throw new Error("expected matches");

    assert.deepEqual(
      matches.map((match) => match.triggerName),
      ["hub-only"],
    );
  });

  it("matches the literal step and preserves the message reply target", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const client = new RecordingSlackClient();
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });
    const match = (await provider.match(external(project.id, revision.id)))[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.configurationRevisionId, revision.id);
    assert.equal(match.outputContext.threadTs, "1700000000.000001");
    assert.equal(match.outputContext.messageTs, "1700000000.000001");
  });

  it("queues the thread on acceptance and again on completion", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      {
        organizationId: "org-1",
      },
    );
    const client = new RecordingSlackClient();
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
      scheduleThreadStatus: (target, create) => client.recordStatusRequest(target, create),
    });
    const match = (await provider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const accepted = await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext);
    const started = await provider.onAgentExecutionStarted?.(
      match.triggerContext,
      match.outputContext,
      accepted ?? null,
    );
    await provider.onAgentExecutionCompleted?.(
      match.triggerContext,
      match.outputContext,
      { status: "succeeded" },
      started ?? null,
    );
    assert.deepEqual(
      client.statuses.map(({ processing }) => processing),
      [true, false],
    );
    assert.deepEqual(client.reactions, []);
  });

  it("follows a thread reply only while an agent started there in the last day", async () => {
    const database = createMemoryDatabase();
    const base = configuration();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      {
        ...base,
        triggers: [
          { ...base.triggers[0]!, filters: { ...base.triggers[0]!.filters, follow_threads: true } },
        ],
      },
      { organizationId: "org-1" },
    );
    const lookups: string[] = [];
    const hour = 60 * 60 * 1_000;
    const reply = external(project.id, revision.id, {
      messageTs: "1700000000.000002",
      content: "and the PDF too",
    });
    const event = {
      ...reply,
      payload: { ...reply.payload, mentioned: false, channelType: "channel" },
    };
    const results = [];
    for (const lastStart of [
      new Date(Date.now() - hour),
      new Date(Date.now() - 25 * hour),
      undefined,
    ]) {
      const provider = createSlackTriggerProvider({
        configurationStoreForProject: () => store,
        botUserIdForWorkspace: () => Promise.resolve("UBOT"),
        client: new RecordingSlackClient(),
        lastAgentStartInConversation: (_projectId, key) => {
          lookups.push(key);
          return Promise.resolve(lastStart);
        },
      });
      const result = await provider.match(event);
      results.push(Array.isArray(result) ? result.length : result);
    }
    assert.deepEqual(results, [1, "trigger_filters_rejected", "trigger_filters_rejected"]);
    assert.equal(lookups[0], JSON.stringify(["slack", "T1", "C1", "1700000000.000001"]));
  });

  it("keeps same-thread follow-ups and status with their exact Slack installation", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const original = await store.getRevision(revision.id);
    assert.ok(original);
    const firstConnection = "11111111-1111-4111-8111-111111111111";
    const secondConnection = "22222222-2222-4222-8222-222222222222";
    const [trigger] = original.configuration.triggers;
    assert.ok(trigger);
    const filters = { ...trigger.filters, follow_threads: true };
    store.getRevision = async () => ({
      ...original,
      configuration: {
        ...original.configuration,
        triggers: [
          { ...trigger, name: "legacy", filters },
          { ...trigger, name: "second", filters: { ...filters, connectionId: secondConnection } },
        ],
      },
    });
    const client = new RecordingSlackClient();
    const conversationKeys: string[] = [];
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: async (_org, _team, connectionId) => {
        if (connectionId === firstConnection) return "UBOT";
        if (connectionId === secondConnection) return "USECOND";
        return undefined;
      },
      useLegacyConversationKey: async (_org, connectionId) => connectionId === firstConnection,
      lastAgentStartInConversation: async (_projectId, key) => {
        conversationKeys.push(key);
        return new Date();
      },
      client,
      scheduleThreadStatus: (target, create) => client.recordStatusRequest(target, create),
    });
    const event = external(project.id, revision.id, {
      content: "follow up",
      messageTs: "1700000000.000002",
    });
    for (const [connectionId, appId, triggerName] of [
      [firstConnection, "A1", "legacy"],
      [secondConnection, "A2", "second"],
    ] as const) {
      const matches = await provider.match({
        ...event,
        connectionId,
        payload: { ...event.payload, channelType: "channel", mentioned: false, appId },
      });
      assert.ok(typeof matches !== "string");
      assert.equal(matches.length, 1);
      const match = matches[0];
      assert.ok(isAcceptedTriggerProviderMatch(match));
      assert.equal(match.triggerName, triggerName);
      assert.equal(match.outputContext.connectionId, connectionId);
      assert.equal(match.conversation?.key, conversationKeys.at(-1));
      await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext);
    }
    assert.deepEqual(conversationKeys, [
      JSON.stringify(["slack", "T1", "C1", "1700000000.000001"]),
      JSON.stringify(["slack", "T1", secondConnection, "C1", "1700000000.000001"]),
    ]);
    assert.deepEqual(
      client.statuses.map(({ connectionId, threadTs }) => ({ connectionId, threadTs })),
      [
        { connectionId: firstConnection, threadTs: "1700000000.000001" },
        { connectionId: secondConnection, threadTs: "1700000000.000001" },
      ],
    );
  });

  it("keeps a root Slack mention as the reply thread root", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      {
        organizationId: "org-1",
      },
    );
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
    });
    const match = (await provider.match(external(project.id, revision.id, { threadTs: null })))[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.triggerContext.event.slack.trigger_message.thread, null);
    assert.equal(match.outputContext.threadTs, match.outputContext.messageTs);
    const reply = (
      await provider.match(external(project.id, revision.id, { messageTs: "1700000000.000002" }))
    )[0];
    if (!isAcceptedTriggerProviderMatch(reply)) throw new Error("expected accepted reply");
    assert.ok(match.conversation);
    assert.equal(reply.conversation?.key, match.conversation.key);

    assert.equal(
      match.triggerContext.event.slack.trigger_message.created_at,
      "2023-11-14T22:13:20.000Z",
    );
  });

  it("targets Slack failure output at the originating message thread", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      {
        organizationId: "org-1",
      },
    );
    const client = new RecordingSlackClient();
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });
    const match = (await provider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    await provider.onAgentExecutionFailed?.(match.triggerContext, match.outputContext, "boom");
    assert.deepEqual(client.messages, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1700000000.000001",
        content: "Paseo agent failed: boom",
      },
    ]);
  });

  it("keeps failure notices independent of status scheduling", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const client = new RecordingSlackClient({ failStatus: "active" });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
      scheduleThreadStatus: (target, create) => client.recordStatusRequest(target, create),
    });
    const match = (await provider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const state = await provider.onDispatchAccepted!(match.triggerContext, match.outputContext);

    await provider.onAgentExecutionCompleted!(
      match.triggerContext,
      match.outputContext,
      { status: "succeeded" },
      state ?? null,
    );

    await provider.onAgentExecutionFailed!(
      match.triggerContext,
      match.outputContext,
      "boom",
      state ?? null,
    );
    assert.equal(client.messages[0]?.content, "Paseo agent failed: boom");
    assert.deepEqual(
      client.statuses.map(({ processing }) => processing),
      [true, false, false, false],
    );
    assert.deepEqual(client.reactions, []);

    const noticeFailure = new RecordingSlackClient({ failMessages: true });
    const noticeProvider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: noticeFailure,
    });
    await assert.rejects(
      () =>
        noticeProvider.onAgentExecutionFailed!(match.triggerContext, match.outputContext, "boom", {
          phase: "started",
        }),
      /slack message failed/u,
    );
    assert.deepEqual(noticeFailure.reactions, ["org-1:T1:remove:hourglass_flowing_sand"]);
    assert.deepEqual(noticeFailure.statuses, []);
  });

  it("tries scheduling again on agent start when dispatch could not queue status", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const client = new RecordingSlackClient({ failStatus: "all" });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
      scheduleThreadStatus: (target, create) => client.recordStatusRequest(target, create),
    });
    const match = (await provider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const state = await provider.onDispatchAccepted!(match.triggerContext, match.outputContext);
    assert.equal(state, null);
    const started = await provider.onAgentExecutionStarted!(
      match.triggerContext,
      match.outputContext,
      state,
    );
    assert.deepEqual(started, state);
    await provider.onAgentExecutionCompleted!(
      match.triggerContext,
      match.outputContext,
      { status: "succeeded" },
      state,
    );
    assert.deepEqual(
      client.statuses.map(({ processing }) => processing),
      [true, true, false],
    );
    assert.deepEqual(client.reactions, []);
  });

  it("queues status cleanup when the daemon is revoked", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const client = new RecordingSlackClient();
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
      scheduleThreadStatus: (target, create) => client.recordStatusRequest(target, create),
    });
    const match = (await provider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const state = await provider.onMachineTerminated!(match.triggerContext, "daemon_revoked", {
      status: "processing",
    });

    assert.equal(state, null);
    assert.deepEqual(
      client.statuses.map(({ threadTs, processing }) => ({ threadTs, processing })),
      [{ threadTs: match.outputContext.threadTs, processing: false }],
    );
    assert.deepEqual(client.messages, []);
  });

  it("defers routed thread hydration until context materialization", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      {
        organizationId: "org-1",
      },
    );
    const client = new RecordingSlackClient({
      threadMessages: Array.from({ length: 55 }, (_, index) => ({
        ts: `1700000000.${String(index + 1).padStart(6, "0")}`,
        createdAt: new Date(1_700_000_000_000 + index * 1_000).toISOString(),
        content: `reply-${index + 1}`,
        author: { id: index === 54 ? "B1" : `U${index + 1}` },
        attachments: [],
      })).slice(5),
    });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });

    const threadMatch = (
      await provider.match(external(project.id, revision.id, { messageTs: "1700000000.000056" }))
    )[0];
    if (!isAcceptedTriggerProviderMatch(threadMatch)) throw new Error("expected accepted match");
    assert.deepEqual(client.threadReads, []);
    assert.deepEqual(threadMatch.triggerContext.event.slack.trigger_thread_context, {
      status: "deferred",
      channel: { id: "C1" },
      thread: { ts: "1700000000.000001" },
      before: { ts: "1700000000.000056" },
    });
    const context = await provider.materializeContext!({
      executionId: "execution-slack-history",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: threadMatch.triggerContext,
    });
    assert.equal(client.threadReads.length, 1);
    assert.equal(context?.slack.thread.status, "available");
    assert.equal(context?.slack.thread.messages.length, 50);
    assert.equal(context?.slack.thread.messages[0]?.content, "reply-6");
    assert.equal(context?.slack.thread.messages.at(-1)?.author.id, "B1");
    assert.deepEqual(context?.slack.trigger_message.author, { id: "U1" });
    assert.deepEqual(context?.slack.team, { id: "T1" });

    const rootMatch = (
      await provider.match(external(project.id, revision.id, { threadTs: null }))
    )[0];
    if (!isAcceptedTriggerProviderMatch(rootMatch)) throw new Error("expected accepted match");
    const rootContext = await provider.materializeContext!({
      executionId: "execution-slack-root",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: rootMatch.triggerContext,
    });
    // A root mention has no earlier messages, but still says where it was posted.
    assert.deepEqual(rootContext, {
      slack: {
        team: { id: "T1" },
        trigger_message: {
          author: { id: "U1" },
          ts: "1700000000.000001",
          channel: { id: "C1" },
          thread: null,
          attachments: [],
        },
        thread: { status: "not_applicable", messages: [] },
      },
    });
    assert.deepEqual(client.threadReads, ["1700000000.000001"]);
  });

  it("exposes marked and unmarked thread messages and their execution-scoped attachments", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const attachments = createAttachmentCapabilityRegistry({
      database,
      publicBaseUrl: "https://hub.test",
      authoritySecret: "hub-secret",
      resolvers: {},
      now: () => new Date("2026-10-31T00:00:00.000Z"),
    });
    const client = new RecordingSlackClient({
      threadMessages: [
        {
          ts: "1699999999.000001",
          createdAt: "2023-11-14T22:13:19.000Z",
          content: "A side conversation !aside",
          author: { id: "U2" },
          attachments: [{ id: "F2", filename: "aside.png", contentType: "image/png", size: 42 }],
        },
        {
          ts: "1700000000.000000",
          createdAt: "2023-11-14T22:13:19.000Z",
          content: "earlier screenshot",
          author: { id: "U2" },
          attachments: [
            {
              id: "F1",
              filename: "screen.png",
              contentType: "image/png",
              size: 42,
            },
          ],
        },
      ],
    });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
      attachments,
    });
    assert.equal(
      await provider.match(external(project.id, revision.id, { content: "<@UBOT> !ignore" })),
      "trigger_filters_rejected",
    );
    const match = (
      await provider.match({
        ...external(project.id, revision.id),
        connectionId: "22222222-2222-4222-8222-222222222222",
      })
    )[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(
      await database.findAttachmentBySource("11111111-1111-4111-8111-111111111119", "slack", "F1"),
      undefined,
    );
    assert.deepEqual(match.triggerContext.event.slack.trigger_message.attachments, []);
    assert.equal(JSON.stringify(match.triggerContext).includes("agent-executions"), false);
    const context = await provider.materializeContext!({
      executionId: "execution-slack-context",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: match.triggerContext,
    });
    const attachment = await database.findAttachmentBySource(
      "11111111-1111-4111-8111-111111111119",
      "slack",
      "F1",
    );
    assert.ok(attachment);
    const aside = await database.findAttachmentBySource(
      "11111111-1111-4111-8111-111111111119",
      "slack",
      "F2",
    );
    assert.ok(aside);

    assert.deepEqual(context, {
      slack: {
        team: { id: "T1" },
        trigger_message: {
          author: { id: "U1" },
          ts: "1700000000.000001",
          channel: { id: "C1" },
          thread: { ts: "1700000000.000001" },
          attachments: [],
        },
        thread: {
          status: "available",
          messages: [
            {
              ts: "1699999999.000001",
              content: "A side conversation !aside",
              author: { id: "U2" },
              channel: { id: "C1" },
              created_at: "2023-11-14T22:13:19.000Z",
              attachments: [
                {
                  id: aside.id,
                  filename: "aside.png",
                  content_type: "image/png",
                  size: 42,
                  url: attachments.urlFor(aside.id, "execution-slack-context"),
                },
              ],
            },
            {
              ts: "1700000000.000000",
              content: "earlier screenshot",
              author: { id: "U2" },
              channel: { id: "C1" },
              created_at: "2023-11-14T22:13:19.000Z",
              attachments: [
                {
                  id: attachment.id,
                  filename: "screen.png",
                  content_type: "image/png",
                  size: 42,
                  url: attachments.urlFor(attachment.id, "execution-slack-context"),
                },
              ],
            },
          ],
        },
      },
    });
    const secondContext = await provider.materializeContext!({
      executionId: "execution-slack-context-2",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: match.triggerContext,
    });
    const firstUrl = context?.slack.thread.messages[0]?.attachments[0]?.url;
    const secondUrl = secondContext?.slack.thread.messages[0]?.attachments[0]?.url;
    assert.ok(firstUrl);
    assert.ok(secondUrl);
    assert.notEqual(firstUrl, secondUrl);
    assert.match(secondUrl, /execution-slack-context-2/u);
  });

  it("exposes files posted with the mention itself through context", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const attachments = createAttachmentCapabilityRegistry({
      database,
      publicBaseUrl: "https://hub.test",
      authoritySecret: "hub-secret",
      resolvers: {},
      now: () => new Date("2026-10-31T00:00:00.000Z"),
    });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
      attachments,
    });
    const triggerFile = {
      id: "F2",
      filename: "Request.json",
      contentType: "text/plain",
      size: 4096,
    };

    // The thread's earlier messages stop before the mention, so its own files come only from here,
    // whether it was posted in a thread or at the root of a channel.
    for (const threadTs of ["1700000000.000001", null]) {
      const base = external(project.id, revision.id, { threadTs });
      const match = (
        await provider.match({
          ...base,
          connectionId: "22222222-2222-4222-8222-222222222222",
          payload: { ...base.payload, attachments: [triggerFile] },
        })
      )[0];
      if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
      const executionId = `execution-slack-trigger-files-${threadTs === null ? "root" : "reply"}`;
      const context = await provider.materializeContext!({
        executionId,
        organizationId: "org-1",
        projectId: project.id,
        providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
        triggerContext: match.triggerContext,
      });
      const attachment = await database.findAttachmentBySource(
        "11111111-1111-4111-8111-111111111119",
        "slack",
        "F2",
      );
      assert.ok(attachment);
      assert.deepEqual(context?.slack.trigger_message.attachments, [
        {
          id: attachment.id,
          filename: "Request.json",
          content_type: "text/plain",
          size: 4096,
          url: attachments.urlFor(attachment.id, executionId),
        },
      ]);
    }
  });

  it("distinguishes an unavailable Slack thread from an empty hydrated thread", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient({ failThreadRead: true }),
    });
    const emptyProvider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
    });
    const emptyMatch = (await emptyProvider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(emptyMatch)) throw new Error("expected accepted match");
    const emptyContext = await emptyProvider.materializeContext!({
      executionId: "execution-slack-empty",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: emptyMatch.triggerContext,
    });
    assert.deepEqual(emptyContext, {
      slack: {
        team: { id: "T1" },
        trigger_message: {
          author: { id: "U1" },
          ts: "1700000000.000001",
          channel: { id: "C1" },
          thread: { ts: "1700000000.000001" },
          attachments: [],
        },
        thread: { status: "available", messages: [] },
      },
    });

    const match = (await provider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.deepEqual(match.triggerContext.event.slack.trigger_thread_context, {
      status: "deferred",
      channel: { id: "C1" },
      thread: { ts: "1700000000.000001" },
      before: { ts: "1700000000.000001" },
    });
    const context = await provider.materializeContext!({
      executionId: "execution-slack-unavailable",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: match.triggerContext,
    });
    assert.deepEqual(context, {
      slack: {
        team: { id: "T1" },
        trigger_message: {
          author: { id: "U1" },
          ts: "1700000000.000001",
          channel: { id: "C1" },
          thread: { ts: "1700000000.000001" },
          attachments: [],
        },
        thread: { status: "unavailable", messages: [] },
      },
    });
  });

  it("marks partially traversed Slack history incomplete", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const client = new RecordingSlackClient({
      threadMessages: [
        {
          ts: "1700000000.000000",
          createdAt: "2023-11-14T22:13:19.000Z",
          content: "partial history",
          author: { id: "U2" },
          attachments: [],
        },
      ],
      threadComplete: false,
    });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });
    const match = (await provider.match(external(project.id, revision.id)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const context = await provider.materializeContext!({
      executionId: "execution-slack-partial",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: match.triggerContext,
    });
    assert.equal(context.slack.thread.status, "incomplete");
    assert.equal(context.slack.thread.messages.length, 1);
  });

  it("caps Slack history traversal while retaining the root and newest 49 messages", async () => {
    const maximumPageCount = 10;
    const messagesPerPage = 100;
    let requests = 0;
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: (input) => {
        const url = typeof input === "string" ? new URL(input) : input;
        const href = url instanceof URL ? url.href : url.url;
        if (href.includes("/users.info")) {
          return Promise.resolve(
            Response.json({
              ok: true,
              user: {
                name: "operator",
                profile: { display_name: "Op", real_name: "Slack Operator" },
              },
            }),
          );
        }
        requests += 1;
        if (requests > maximumPageCount) {
          throw new Error("Slack history traversal exceeded its request ceiling");
        }
        const firstSequence = (requests - 1) * messagesPerPage + 1;
        return Promise.resolve(
          Response.json({
            ok: true,
            messages: Array.from({ length: messagesPerPage }, (_, index) => {
              const sequence = firstSequence + index;
              return {
                ts: `1700000000.${String(sequence).padStart(6, "0")}`,
                text: `reply-${sequence}`,
                user: `U${sequence}`,
              };
            }),
            response_metadata: { next_cursor: `page-${requests + 1}` },
          }),
        );
      },
    });
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });
    const match = (
      await provider.match(external(project.id, revision.id, { messageTs: "1700000000.999999" }))
    )[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    const context = await provider.materializeContext!({
      executionId: "execution-slack-page-cap",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
      triggerContext: match.triggerContext,
    });

    assert.equal(requests, maximumPageCount);
    assert.deepEqual(context.slack.trigger_message.author, {
      id: "U1",
      username: "operator",
      display_name: "Op",
      real_name: "Slack Operator",
    });
    assert.equal(context.slack.thread.status, "incomplete");
    assert.deepEqual(
      context.slack.thread.messages.map((message) => message.content),
      ["reply-1", ...Array.from({ length: 49 }, (_, index) => `reply-${952 + index}`)],
    );
  });

  it("does not require attachment capability during Slack ingestion", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      { organizationId: "org-1" },
    );
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client: new RecordingSlackClient(),
    });
    const match = (
      await provider.match({
        ...external(project.id, revision.id),
        connectionId: null,
        payload: {
          ...external(project.id, revision.id).payload,
          attachments: [
            {
              id: "F1",
              filename: "screen.png",
              contentType: "image/png",
              size: 42,
            },
          ],
        },
      })
    )[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.deepEqual(match.triggerContext.event.slack.trigger_message.attachments, [
      { id: "F1", filename: "screen.png", content_type: "image/png", size: 42 },
    ]);
  });

  it("does not hydrate an unrouted Slack thread", async () => {
    const database = createMemoryDatabase();
    const { project, revision, store } = await createActiveProjectConfiguration(
      database,
      configuration(),
      {
        organizationId: "org-1",
      },
    );
    const client = new RecordingSlackClient();
    const provider = createSlackTriggerProvider({
      configurationStoreForProject: () => store,
      botUserIdForWorkspace: () => Promise.resolve("UBOT"),
      client,
    });
    const matches = await provider.match(external(project.id, revision.id, { authorId: "U2" }));
    assert.equal(matches, "trigger_filters_rejected");
    assert.deepEqual(client.threadReads, []);
  });
});

function configuration() {
  return {
    environments: [{ name: "slack-runner", kind: "daemon", daemon: "main", cwd: "/repo" }],
    triggers: [
      {
        name: "slack-run",
        on: "slack.mention",
        max_runtime: "2h",
        filters: { workspace: "T1", channels: ["C1"], from_users: ["U1"] },
        steps: [
          {
            id: "slack-step",
            environment: "slack-runner",
            max_runtime: "1h",
            idle_timeout: "5m",
            agent: { provider: "test", mode: "full-access" },
            prompt: [{ text: "Handle the Slack mention." }],
            allow_outputs: [{ type: "slack.reply" }],
          },
        ],
      },
    ],
  };
}

function usernameConfiguration() {
  const base = configuration();
  return {
    ...base,
    triggers: [
      {
        ...base.triggers[0]!,
        filters: { ...base.triggers[0]!.filters, from_users: ["operator"] },
      },
    ],
  };
}

function inputConfiguration() {
  const base = configuration();
  const trigger = base.triggers[0]!;
  return {
    ...base,
    triggers: [
      {
        ...trigger,
        inputs: {
          repo: { type: "string", choices: ["paseo", "hub"] },
          agent: { type: "string", default: "codex", choices: ["codex", "opus"] },
        },
        filters: { ...trigger.filters, inputs: { repo: "hub" } },
        steps: [
          {
            ...trigger.steps[0]!,
            agent: { provider: "codex", mode: "full-access" },
            prompt: [{ text: "Request: ${{ paseo.prompt }}" }],
          },
        ],
      },
    ],
  };
}

function inputFilterFanoutConfiguration() {
  const base = inputConfiguration();
  const first = base.triggers[0]!;
  return {
    ...base,
    triggers: [
      { ...first, name: "hub-only" },
      { ...first, name: "paseo-only", filters: { ...first.filters, inputs: { repo: "paseo" } } },
    ],
  };
}

function inputMarkerConfiguration() {
  const base = inputConfiguration();
  const trigger = base.triggers[0]!;
  return {
    ...base,
    triggers: [
      {
        ...trigger,
        filters: { ...trigger.filters, pattern: "run" },
      },
    ],
  };
}

function external(
  projectId: string,
  configurationRevisionId: string,
  overrides: {
    threadTs?: string | null;
    messageTs?: string;
    content?: string;
    authorId?: string;
  } = {},
) {
  return {
    providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
    organizationId: "org-1",
    projectId,
    configurationRevisionId,
    source: "slack.mention",
    deliveryId: "slack-delivery-1",
    receivedAt: new Date(),
    payload: {
      type: "mention",
      id: "Ev1",
      teamId: "T1",
      appId: "A1",
      channelId: "C1",
      messageTs: overrides.messageTs ?? "1700000000.000001",
      threadTs: overrides.threadTs === undefined ? "1700000000.000001" : overrides.threadTs,
      eventTs: "1700000000.000001",
      eventTime: 1_700_000_001,
      content: overrides.content ?? "<@UBOT> deploy now",
      author: { id: overrides.authorId ?? "U1" },
      createdAt: new Date(1_700_000_000_000).toISOString(),
      attachments: [],
    },
  };
}

class RecordingSlackClient implements SlackBotClient {
  reactions: string[] = [];
  statuses: Parameters<NonNullable<SlackBotClient["setThreadStatus"]>>[0][] = [];
  messages: Array<{
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    content: string;
  }> = [];
  threadReads: string[] = [];
  userLookups: string[] = [];
  private readonly threadMessages: SlackThreadMessage[];

  constructor(
    private readonly options: {
      threadMessages?: SlackThreadMessage[];
      failStatus?: "processing" | "active" | "all";
      failMessages?: boolean;
      failThreadRead?: boolean;
      threadComplete?: boolean;
      username?: string;
    } = {},
  ) {
    this.threadMessages = options.threadMessages ?? [];
  }

  sendMessage(input: (typeof this.messages)[number]): Promise<void> {
    this.messages.push(input);
    if (this.options.failMessages === true)
      return Promise.reject(new Error("slack message failed"));
    return Promise.resolve();
  }

  addReaction(input: Parameters<SlackBotClient["addReaction"]>[0]): Promise<void> {
    this.reactions.push(`${input.organizationId}:${input.teamId}:add:${input.name}`);
    return Promise.resolve();
  }

  recordStatusRequest(
    target: Omit<(typeof this.statuses)[number], "processing">,
    processing: boolean,
  ): Promise<void> {
    this.statuses.push({ ...target, processing });
    if (
      this.options.failStatus === "all" ||
      this.options.failStatus === (processing ? "processing" : "active")
    ) {
      return Promise.reject(new Error("slack status failed"));
    }
    return Promise.resolve();
  }

  removeReaction(input: { organizationId: string; teamId: string; name: string }): Promise<void> {
    this.reactions.push(`${input.organizationId}:${input.teamId}:remove:${input.name}`);
    return Promise.resolve();
  }
  lookupUserProfile(input: { userId: string }): Promise<{ username: string } | undefined> {
    this.userLookups.push(input.userId);
    return Promise.resolve(this.options.username ? { username: this.options.username } : undefined);
  }
  readThreadMessages(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    beforeTs: string;
  }): Promise<SlackThreadReadResult> {
    this.threadReads.push(input.threadTs);
    if (this.options.failThreadRead === true) {
      return Promise.reject(new Error("thread history unavailable"));
    }
    return Promise.resolve({
      complete: this.options.threadComplete ?? true,
      messages: this.threadMessages,
    });
  }
}
