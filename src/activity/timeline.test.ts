import { expect, it, vi } from "vitest";
import { ProductRequestError } from "../auth/organization-access.js";
import type { AuthServer } from "../auth/server.js";
import { DaemonAgents } from "../daemons/agents/index.js";
import { DaemonResponseLostError, type DaemonConnection } from "../daemons/protocol.js";
import { createMemoryDatabase } from "../db/memory.js";
import { enrollTestDaemon, TEST_DAEMON_ID } from "../test-utils/project-configuration.js";
import { ActivityDashboard } from "./dashboard.js";

const scope = {
  organizationSlug: "acme",
  runId: "ffee1000-0000-4000-8000-000000000001",
  executionId: "ffee2000-0000-4000-8000-000000000001",
};

it("authorizes the run and its host on each cursor read and keeps host events out of caches", async () => {
  const database = createMemoryDatabase({
    memberships: [
      {
        userId: "viewer",
        organizationId: "org-1",
        organizationName: "Acme",
        organizationSlug: "acme",
        membershipId: "membership-1",
        role: "member",
      },
    ],
  });
  await enrollTestDaemon(database, "org-1");
  const target = vi
    .spyOn(database.activity, "findRunExecutionHost")
    .mockResolvedValue({ daemonId: TEST_DAEMON_ID });
  const findHost = vi.spyOn(database, "findDaemonForOrganization");
  const unavailable = () => Promise.reject(new Error("Unexpected auth operation"));
  const resolveAccount = vi.fn<AuthServer["resolveAccount"]>().mockResolvedValue({
    session: { id: "session-1", activeOrganizationId: "org-1" },
    account: { id: "viewer", name: "Viewer", email: "viewer@example.test" },
    isInstanceOperator: false,
  });
  const auth: AuthServer = {
    handle: unavailable,
    resources: unavailable,
    resolveOrganizationAccess: unavailable,
    resolveAccount,
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
  const dashboard = new ActivityDashboard(database, auth);
  const replay = vi.fn<NonNullable<DaemonConnection["readTimeline"]>>().mockResolvedValueOnce({
    status: "available",
    events: [
      {
        cursor: 8,
        executionId: scope.executionId,
        turnId: "turn-1",
        timestamp: "2026-12-11T12:00:00.000Z",
        type: "tool",
        text: "HOST-ONLY-MARKER",
        source: "codex",
      },
    ],
    cursor: 8,
    hasMore: true,
    live: true,
  });
  const connection: DaemonConnection = {
    agents: new DaemonAgents(unavailable, () => new Date()),
    readTimeline: replay,
    getProviderSnapshot: unavailable,
    refreshProviderSnapshot: unavailable,
    listProjects: unavailable,
    validateAgentConfiguration: unavailable,
  };
  const host = vi.fn(() => ({ ...connection }));
  const request = new Request("https://dko-box/api/activity/timeline?after=7&limit=1");

  const page = await dashboard.timeline(request, scope, host);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("private, no-store");
  expect(await page.json()).toMatchObject({ cursor: 8, events: [{ text: "HOST-ONLY-MARKER" }] });
  expect(target).toHaveBeenCalledWith("org-1", scope.runId, scope.executionId);
  expect(findHost).toHaveBeenCalledWith("org-1", TEST_DAEMON_ID);
  expect(replay).toHaveBeenCalledWith(scope.executionId, {
    after: 7,
    limit: 1,
    signal: request.signal,
  });

  replay.mockRejectedValueOnce(new DaemonResponseLostError());
  expect(await (await dashboard.timeline(request, scope, host)).json()).toEqual({
    status: "offline",
  });
  replay.mockRejectedValueOnce(new Error("HOST-ONLY-MARKER"));
  const failed = await dashboard.timeline(request, scope, host);
  expect(failed.status).toBe(502);
  expect(await failed.json()).toEqual({ status: "history_unavailable" });

  const next = new Request("https://dko-box/api/activity/timeline?after=8");
  findHost.mockResolvedValueOnce(undefined);
  expect(await (await dashboard.timeline(next, scope, host)).json()).toEqual({
    status: "host_unavailable",
  });
  target.mockResolvedValueOnce(undefined);
  expect((await dashboard.timeline(next, scope, host)).status).toBe(404);
  expect(
    (await dashboard.timeline(next, { ...scope, organizationSlug: "other" }, host)).status,
  ).toBe(404);
  resolveAccount.mockRejectedValueOnce(new ProductRequestError(401, "unauthenticated"));
  expect((await dashboard.timeline(next, scope, host)).status).toBe(401);
  const oversized = new Request("https://dko-box/api/activity/timeline?limit=100");
  expect((await dashboard.timeline(oversized, scope, host)).status).toBe(400);
  expect(replay).toHaveBeenCalledTimes(3);
});
