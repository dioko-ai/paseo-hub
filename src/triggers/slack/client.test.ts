import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { classifyFailure, retryAdvice } from "../../failures/index.js";
import { createSlackBotClient, SlackApiError } from "./client.js";

describe("Slack Web API client", () => {
  it("uses the selected installation across API calls to the same workspace", async () => {
    const calls: string[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: async (organizationId, teamId, connectionId) => {
        assert.equal(organizationId, "org-1");
        assert.equal(teamId, "T1");
        return connectionId === undefined ? undefined : `xoxb-${connectionId}`;
      },
      fetch: async (_input, init) => {
        calls.push(new Headers(init?.headers).get("authorization") ?? "");
        return Response.json({ ok: true });
      },
    });
    const target = { organizationId: "org-1", teamId: "T1", channelId: "C1" };
    await client.sendMessage({ ...target, connectionId: "app-a", threadTs: "1.1", content: "a" });
    await client.addReaction({ ...target, connectionId: "app-b", messageTs: "1.1", name: "eyes" });
    await assert.rejects(() =>
      client.sendMessage({ ...target, threadTs: "1.1", content: "missing" }),
    );
    assert.deepEqual(calls, ["Bearer xoxb-app-a", "Bearer xoxb-app-b"]);
  });

  it("sets and clears status on the selected app, falling back for a channel-based installation", async () => {
    const calls: {
      url: string;
      method: string | undefined;
      token: string | null;
      body: unknown;
    }[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: async (organizationId, teamId, connectionId) => {
        assert.equal(organizationId, "org-1");
        assert.equal(teamId, "T1");
        return connectionId === undefined ? undefined : `xoxb-${connectionId}`;
      },
      fetch: async (input, init) => {
        const url = requestUrl(input);
        const token = new Headers(init?.headers).get("authorization");
        calls.push({
          url,
          method: init?.method,
          token,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        if (url.endsWith("/agents.sessions.setStatus") && token === "Bearer xoxb-app-a") {
          return Response.json({ ok: false, error: "feature_disabled" });
        }
        return Response.json({ ok: true });
      },
    });
    const target = { organizationId: "org-1", teamId: "T1", channelId: "C1", threadTs: "1.1" };
    assert.ok(typeof client.setThreadStatus === "function");
    for (const connectionId of ["app-a", "app-b"]) {
      await client.setThreadStatus({ ...target, connectionId, processing: true });
      await client.setThreadStatus({ ...target, connectionId, processing: false });
    }
    const thread = { channel_id: "C1", thread_ts: "1.1" };
    assert.deepEqual(calls, [
      {
        url: "https://slack.com/api/agents.sessions.setStatus",
        method: "POST",
        token: "Bearer xoxb-app-a",
        body: { ...thread, status: "processing" },
      },
      {
        url: "https://slack.com/api/assistant.threads.setStatus",
        method: "POST",
        token: "Bearer xoxb-app-a",
        body: { ...thread, status: "is working…" },
      },
      {
        url: "https://slack.com/api/agents.sessions.setStatus",
        method: "POST",
        token: "Bearer xoxb-app-a",
        body: { ...thread, status: "active" },
      },
      {
        url: "https://slack.com/api/assistant.threads.setStatus",
        method: "POST",
        token: "Bearer xoxb-app-a",
        body: { ...thread, status: "" },
      },
      {
        url: "https://slack.com/api/agents.sessions.setStatus",
        method: "POST",
        token: "Bearer xoxb-app-b",
        body: { ...thread, status: "processing" },
      },
      {
        url: "https://slack.com/api/agents.sessions.setStatus",
        method: "POST",
        token: "Bearer xoxb-app-b",
        body: { ...thread, status: "active" },
      },
    ]);
  });

  it.each(["ratelimited", "invalid_auth", "internal_error"])(
    "does not fall back to assistant status when Agent Sessions returns %s",
    async (error) => {
      const urls: string[] = [];
      const client = createSlackBotClient({
        tokenForWorkspace: async () => "xoxb-test",
        fetch: async (input) => {
          urls.push(requestUrl(input));
          return Response.json({ ok: false, error });
        },
      });
      assert.ok(typeof client.setThreadStatus === "function");
      await assert.rejects(
        client.setThreadStatus({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1.1",
          processing: true,
        }),
        (failure: unknown) => failure instanceof SlackApiError && failure.code === error,
      );
      assert.deepEqual(urls, ["https://slack.com/api/agents.sessions.setStatus"]);
    },
  );

  it.each([
    "feature_disabled",
    "not_authorized",
    "method_not_supported_for_channel_type",
    "unknown_method",
    "method_not_found",
    "method_deprecated",
    "deprecated_endpoint",
    "invalid_status",
    "invalid_thread_ts",
    "thread_ts_not_allowed",
    "thread_ts_required",
  ])("does not retry Slack thread status rejected with %s", (code) => {
    assert.equal(retryAdvice(new SlackApiError(code)).retryable, false);
  });

  it("looks up the sender profile with the workspace bot token", async () => {
    let request: { url: string; method: string | undefined } | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        request = { url: requestUrl(input), method: init?.method };
        return Response.json({
          ok: true,
          user: {
            name: "operator",
            profile: { display_name: "Op", real_name: "An Operator", email: "hidden@example.test" },
          },
        });
      },
    });

    assert.deepEqual(
      await client.lookupUserProfile?.({ organizationId: "org-1", teamId: "T1", userId: "U1" }),
      { username: "operator", display_name: "Op", real_name: "An Operator" },
    );
    assert.deepEqual(request, {
      url: "https://slack.com/api/users.info?user=U1",
      method: "GET",
    });
  });

  it("resolves the workspace token internally and checks Slack's ok field", async () => {
    const requests: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const authorities: Array<[string, string]> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: (organizationId, teamId) => {
        authorities.push([organizationId, teamId]);
        return Promise.resolve(
          organizationId === "org-1" && teamId === "T1" ? "xoxb-secret" : undefined,
        );
      },
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          authorization: new Headers(init?.headers).get("authorization"),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({ ok: true });
      },
    });
    await client.sendMessage({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1.1",
      content: "Hi",
    });
    assert.deepEqual(authorities, [["org-1", "T1"]]);
    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/chat.postMessage",
        authorization: "Bearer xoxb-secret",
        body: {
          channel: "C1",
          thread_ts: "1.1",
          text: "Hi",
          unfurl_links: false,
          unfurl_media: false,
        },
      },
    ]);

    const rejected = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () => Promise.resolve(Response.json({ ok: false, error: "ratelimited" })),
    });
    await assert.rejects(
      () =>
        rejected.addReaction({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "eyes",
        }),
      (error: unknown) =>
        error instanceof SlackApiError &&
        error.code === "ratelimited" &&
        error.message === "Slack API ratelimited",
    );
  });

  it("fails closed without making a request when workspace ownership does not match", async () => {
    let fetches = 0;
    const client = createSlackBotClient({
      tokenForWorkspace: (organizationId, teamId) =>
        Promise.resolve(organizationId === "org-b" && teamId === "T1" ? "token-b" : undefined),
      fetch: () => {
        fetches += 1;
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    await assert.rejects(
      () =>
        client.removeReaction({
          organizationId: "org-a",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "eyes",
        }),
      /not connected/u,
    );
    assert.equal(fetches, 0);
  });

  it("aborts a Slack API call that does not respond before its deadline", async () => {
    let requestSignal: AbortSignal | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      requestTimeoutMs: 5,
      fetch: (_input, init) => {
        const signal = init?.signal;
        assert(signal instanceof AbortSignal);
        requestSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });

    await assert.rejects(
      () =>
        client.addReaction({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "hourglass_flowing_sand",
        }),
      { name: "TimeoutError" },
    );
    assert.equal(requestSignal?.aborted, true);
  });

  it("treats a reaction that is already in place, or whose message is gone, as done", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input) =>
        Response.json({
          ok: false,
          error: requestUrl(input).endsWith("reactions.add") ? "already_reacted" : "no_reaction",
        }),
    });
    const reaction = {
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      messageTs: "1.1",
      name: "white_check_mark",
    };

    await client.addReaction(reaction);
    await client.removeReaction(reaction);

    for (const error of ["message_not_found", "channel_not_found"]) {
      const gone = createSlackBotClient({
        tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
        fetch: async () => Response.json({ ok: false, error }),
      });
      await gone.addReaction(reaction);
      await gone.removeReaction(reaction);
    }

    const mismatched = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input) =>
        Response.json({
          ok: false,
          error: requestUrl(input).endsWith("reactions.add") ? "no_reaction" : "already_reacted",
        }),
    });
    await assert.rejects(() => mismatched.addReaction(reaction), /Slack API no_reaction/u);
    await assert.rejects(() => mismatched.removeReaction(reaction), /Slack API already_reacted/u);
  });

  it("reports an HTTP 429 as ratelimited with the wait Slack asked for", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () =>
        Response.json(
          { ok: false, error: "ratelimited" },
          { status: 429, headers: { "retry-after": "30" } },
        ),
    });

    const error = await client
      .addReaction({
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        messageTs: "1.1",
        name: "white_check_mark",
      })
      .then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

    assert.ok(error instanceof SlackApiError);
    assert.equal(error.code, "ratelimited");
    assert.equal(classifyFailure(error), "rateLimited");
    assert.deepEqual(retryAdvice(error), { retryable: true, retryAfterMs: 30_000 });
  });

  it.each([
    ["not_in_channel", false],
    ["missing_scope", false],
    ["invalid_auth", false],
    ["account_inactive", false],
    ["token_revoked", false],
    ["is_archived", false],
    ["internal_error", true],
    ["fatal_error", true],
  ] as const)("tells a caller whether Slack's %s can succeed on retry", async (code, retryable) => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () => Response.json({ ok: false, error: code }),
    });

    const error = await client
      .sendMessage({
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1.1",
        content: "done",
      })
      .then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

    assert.ok(error instanceof SlackApiError);
    assert.equal(retryAdvice(error).retryable, retryable);
  });

  it("does not retry a call for a workspace that is no longer connected", async () => {
    let requested = false;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve(undefined),
      fetch: async () => {
        requested = true;
        return Response.json({ ok: true });
      },
    });

    const error = await client
      .addReaction({
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        messageTs: "1.1",
        name: "white_check_mark",
      })
      .then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

    assert.equal(requested, false);
    assert.match(String(error), /Slack workspace is not connected/u);
    assert.deepEqual(retryAdvice(error), { retryable: false });
  });

  it("keeps the root with the latest 49 preceding Slack replies, oldest first", async () => {
    const requests: Array<{ method: string; url: string; body: BodyInit | null | undefined }> = [];
    const messages = [
      { ts: "1700000000.000000", text: "root request", user: "UROOT" },
      ...Array.from({ length: 455 }, (_, index) => {
        const sequence = index + 1;
        return {
          ts: `1700000000.${String(sequence).padStart(6, "0")}`,
          text: `reply-${sequence}`,
          ...(sequence === 455 ? { bot_id: "B455" } : { user: `U${sequence}` }),
        };
      }),
    ];
    const pageSize = 100;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          method: init?.method ?? "GET",
          url: requestUrl(input),
          body: init?.body,
        });
        const cursor = new URL(requestUrl(input)).searchParams.get("cursor");
        const page = cursor === null ? 0 : Number(cursor.replace("page-", ""));
        const current = messages.slice(page * pageSize, (page + 1) * pageSize);
        return Response.json({
          ok: true,
          messages: current,
          response_metadata:
            (page + 1) * pageSize < messages.length
              ? { next_cursor: `page-${page + 1}` }
              : { next_cursor: "" },
        });
      },
    });

    const hydrated = await client.readThreadMessages?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000000",
      beforeTs: "1700000000.000456",
    });

    assert.equal(hydrated?.messages.length, 50);
    assert.equal(hydrated?.messages[0]?.content, "root request");
    assert.equal(hydrated?.messages[1]?.content, "reply-407");
    assert.equal(hydrated?.messages.at(-1)?.content, "reply-455");
    assert.deepEqual(hydrated?.messages.at(-1)?.author, { id: "B455" });
    assert.equal(hydrated?.complete, true);
    assert.equal(requests.length, 5);
    assert.deepEqual(
      requests.map(({ method, body }) => ({ method, body })),
      Array.from({ length: 5 }, () => ({ method: "GET", body: undefined })),
    );
    const firstRequest = new URL(requests[0]!.url);
    assert.equal(firstRequest.searchParams.get("channel"), "C1");
    assert.equal(firstRequest.searchParams.get("ts"), "1700000000.000000");
    assert.equal(firstRequest.searchParams.get("latest"), "1700000000.000456");
    assert.equal(firstRequest.searchParams.get("inclusive"), "false");
    assert.equal(firstRequest.searchParams.get("limit"), "100");
    assert.deepEqual(
      requests.map(({ url }) => new URL(url).searchParams.get("cursor")),
      [null, "page-1", "page-2", "page-3", "page-4"],
    );
  });

  it("keeps earlier Slack replies when a later page is rate-limited", async () => {
    let requests = 0;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () => {
        requests += 1;
        return requests === 1
          ? Response.json({
              ok: true,
              messages: [
                { ts: "1700000000.000000", text: "root request", user: "UROOT" },
                { ts: "1700000000.000001", text: "reply-1", user: "U1" },
                { ts: "1700000000.000002", text: "reply-2", user: "U2" },
              ],
              response_metadata: { next_cursor: "next-page" },
            })
          : Response.json({ ok: false, error: "ratelimited" });
      },
    });

    const hydrated = await client.readThreadMessages?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000000",
      beforeTs: "1700000000.000003",
    });

    assert.deepEqual(
      hydrated?.messages.map((message) => message.content),
      ["root request", "reply-1", "reply-2"],
    );
    assert.equal(hydrated?.complete, false);
    assert.equal(requests, 2);
  });

  it("rejects Slack thread context when the API omits its root", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () =>
        Promise.resolve(
          Response.json({
            ok: true,
            messages: [{ ts: "1700000000.000001", text: "reply-1", user: "U1" }],
          }),
        ),
    });
    await assert.rejects(
      () =>
        client.readThreadMessages!({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1700000000.000000",
          beforeTs: "1700000000.000002",
        }),
      /thread root unavailable/u,
    );
  });

  it("keeps Slack file credentials and private URLs inside the client", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (requestUrl(input).startsWith("https://slack.com/api/files.info?")) {
          return Response.json({
            ok: true,
            file: {
              id: "F1",
              url_private_download: "https://files.slack.com/files-pri/T1-F1/download/image.png",
            },
          });
        }
        return new Response("slack-image-bytes", {
          headers: { "content-type": "image/png", etag: '"file-1"' },
        });
      },
    });

    const response = await client.downloadAttachment?.({
      organizationId: "org-1",
      teamId: "T1",
      fileId: "F1",
    });

    assert.equal(await response?.text(), "slack-image-bytes");
    assert.deepEqual(requests, [
      { url: "https://slack.com/api/files.info?file=F1", authorization: "Bearer xoxb-secret" },
      {
        url: "https://files.slack.com/files-pri/T1-F1/download/image.png",
        authorization: "Bearer xoxb-secret",
      },
    ]);
  });

  it("throws SlackApiError with Slack's error code when files.info fails", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () => Response.json({ ok: false, error: "file_not_found" }),
    });

    await assert.rejects(
      () =>
        client.downloadAttachment!({
          organizationId: "org-1",
          teamId: "T1",
          fileId: "F-missing",
        }),
      (error: unknown) =>
        error instanceof SlackApiError &&
        error.code === "file_not_found" &&
        error.message === "Slack API file_not_found",
    );
  });
});

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}
