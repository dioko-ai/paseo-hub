import { expect, type APIRequestContext } from "@playwright/test";
import { z } from "zod";
import { DaemonTimelinePageSchema } from "../src/daemons/timeline-contract.js";
import { test } from "./app.js";
import { OrganizationActivity } from "./helpers/activity.js";
import type { Carniceria } from "./helpers/hub.js";

const owner = {
  name: "Timeline Owner",
  email: "host-timeline@example.com",
  password: "host-timeline-owner-password",
};
const TOOL_MARKER = "HOST-ONLY-TOOL-MARKER";
const AGENT_MARKER = "HOST-ONLY-AGENT-MARKER";
const realCodex = process.env["CARNICERIA_E2E_REAL_CODEX"] === "1";

test.describe.configure({ timeout: 180_000 });

test("replays manual and scheduled runs from the Carniceria host", async ({ hub, page }) => {
  test.skip(realCodex, "This case uses deterministic Codex output");
  const apiKey = await setupHost(hub, false);
  const activity = new OrganizationActivity(page);

  await saveTrigger(hub, page.request, apiKey, "manual-replay", "Read the manual run prompt");
  await hub.launchSavedTrigger("manual-replay", apiKey);
  await expectCompletedRun(hub, "manual-replay");
  await activity.open();
  await expect(activity.row("Runs", "manual-replay")).toContainText("Succeeded");
  await activity.openRecord("Runs", "manual-replay");
  await activity.expectTimelinePrompt("Read the manual run prompt");
  await expect(activity.record().getByRole("textbox", { name: "Submitted prompt" })).toBeVisible();
  await expect(activity.record().getByRole("textbox", { name: "Tool activity" })).toContainText(
    TOOL_MARKER,
    { timeout: 15_000 },
  );
  await expect(activity.record().getByRole("textbox", { name: "Agent message" })).toHaveText(
    AGENT_MARKER,
    { timeout: 15_000 },
  );
  await expect(activity.record().getByRole("textbox", { name: "Turn result" })).toBeVisible();

  const ids = z.object({ run: z.uuid(), execution: z.uuid() }).parse(
    (
      await hub.primaryApplication().query(
        `
    select r.id as run, s.agent_execution_id as execution from trigger_runs r
    join workflow_step_runs s on s.trigger_run_id = r.id
    where r.configured_trigger_name = $1`,
        ["manual-replay"],
      )
    )[0],
  );
  const organizationSlug = new URL(page.url()).pathname.split("/")[2];
  const timelineUrl = `${hub.primaryApplication().origin}/api/activity/${organizationSlug}/${ids.run}/${ids.execution}/timeline`;
  const beforeDisconnect = await page.request.get(`${timelineUrl}?limit=2`);
  const first = DaemonTimelinePageSchema.parse(await beforeDisconnect.json());
  expect(first.events.map(({ type }) => type)).toEqual(["prompt", "tool"]);
  expect(first.hasMore).toBe(true);

  await hub.stopHost();
  await page.reload();
  await expect(
    activity.record().getByRole("status").filter({ hasText: "Host offline" }),
  ).toBeVisible();
  await activity.expectTimelinePrompt("Read the manual run prompt");
  hub.startHost();
  await expect(activity.record().getByRole("textbox", { name: "Agent message" })).toHaveText(
    AGENT_MARKER,
    { timeout: 15_000 },
  );
  const afterReconnect = await page.request.get(`${timelineUrl}?after=${first.cursor}`);
  const rest = DaemonTimelinePageSchema.parse(await afterReconnect.json());
  expect(rest.events.map(({ type }) => type)).toEqual(["message", "result"]);
  expect(rest.hasMore).toBe(false);
  await activity.closeRecordWithEscape();

  await saveTrigger(
    hub,
    page.request,
    apiKey,
    "scheduled-replay",
    "Read the scheduled run prompt",
    true,
  );
  // Make the saved schedule due now. The running application's scheduler still owns intake.
  await hub.primaryApplication().query(`update trigger_schedules set next_at = now()
    where trigger_id = (select id from organization_triggers where name = 'scheduled-replay')`);
  await expectCompletedRun(hub, "scheduled-replay");
  await activity.reload();
  await expect(activity.row("Runs", "scheduled-replay")).toContainText("Succeeded");
  await activity.openRecord("Runs", "scheduled-replay");
  await activity.expectTimelinePrompt("Read the scheduled run prompt");
  await expect(activity.record().getByRole("textbox", { name: "Agent message" })).toHaveText(
    AGENT_MARKER,
  );

  const stored = await hub.primaryApplication().query(
    `select id from agent_executions e
    where to_jsonb(e)::text like any($1::text[])
    union all select id from trigger_runs r where to_jsonb(r)::text like any($1::text[])
    union all select id from workflow_step_runs s where to_jsonb(s)::text like any($1::text[])`,
    [[`%${TOOL_MARKER}%`, `%${AGENT_MARKER}%`]],
  );
  expect(stored).toEqual([]);
  expect(hub.primaryApplication().logs()).not.toContain(TOOL_MARKER);
  expect(hub.primaryApplication().logs()).not.toContain(AGENT_MARKER);
});

test("completes a real Codex run through the enrolled Carniceria host", async ({ hub, page }) => {
  test.skip(!realCodex, "Requires an installed and authenticated Codex CLI");
  const apiKey = await setupHost(hub, true);
  const prompt =
    "Call the finish_execution tool once to complete the smoke run. Use only this tool.";
  await saveTrigger(hub, page.request, apiKey, "real-codex-smoke", prompt);
  await hub.launchSavedTrigger("real-codex-smoke", apiKey);
  await expectCompletedRun(hub, "real-codex-smoke", 120_000);
  const activity = new OrganizationActivity(page);
  await activity.open();
  await expect(activity.row("Runs", "real-codex-smoke")).toContainText("Succeeded", {
    timeout: 120_000,
  });
  await activity.openRecord("Runs", "real-codex-smoke");
  await activity.expectTimelinePrompt(prompt);
  await expect(activity.record().getByRole("textbox", { name: "Turn result" })).toBeVisible();
});

async function setupHost(hub: Carniceria, real: boolean): Promise<string> {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await hub.startDaemonRegistration(real);
  await hub.approveDaemon("owner", "devbox");
  return hub.createRunApiKey("owner", true);
}

async function saveTrigger(
  hub: Carniceria,
  request: APIRequestContext,
  apiKey: string,
  name: string,
  prompt: string,
  scheduled = false,
): Promise<void> {
  const on = scheduled
    ? `schedule.tick:
    recurrence:
      start: "2026-01-01T12:00:00"
      rule: "FREQ=DAILY"
      timezone: UTC`
    : "manual.run: {}";
  const yaml = `name: ${name}
enabled: true
on:
  ${on}
run:
  target: { daemon: devbox, cwd: ${JSON.stringify(hub.hostWorkspace())} }
  agent:
    provider: codex
    options: { approval_policy: never, sandbox_mode: read-only }
  prompt: ${JSON.stringify(prompt)}
  auto_archive: false
  max_runtime: 5m
  idle_timeout: 2m
`;
  const response = await request.post(
    `${hub.primaryApplication().origin}/api/v1/triggers/install`,
    {
      headers: { authorization: `Bearer ${apiKey}` },
      data: { yaml },
    },
  );
  expect(response.status(), await response.text()).toBe(201);
}

async function expectCompletedRun(
  hub: Carniceria,
  trigger: string,
  timeout = 15_000,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const [row] = await hub
          .primaryApplication()
          .query(
            "select status, failure_reason from trigger_runs where configured_trigger_name = $1",
            [trigger],
          );
        return row;
      },
      { timeout },
    )
    .toEqual({ status: "succeeded", failure_reason: null });
}
