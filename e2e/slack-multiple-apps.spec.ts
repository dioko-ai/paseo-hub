import { expect } from "@playwright/test";
import { test } from "./app.js";
import { WORKING_CREDENTIALS } from "./helpers/apps.js";

test.describe.configure({ timeout: 150_000 });

test("adds two named Slack apps and lets the trigger author choose one", async ({ hub }) => {
  const session = await hub.openAppSetup({
    account: {
      name: "App Operator",
      email: "app-operator@example.com",
      password: "app-operator-password",
    },
  });
  try {
    const { surface, page } = session;
    await surface.slack.expand();
    await surface.slack.fill({ ...WORKING_CREDENTIALS.Slack, "App name": "Triage Bot" });
    await surface.slack.save();
    await surface.slack.expectStatus("Connected");
    await surface.leave("Finish");
    await session.navigateToApps();

    await page.getByRole("button", { name: "Add Slack app", exact: true }).click();
    const add = page.getByRole("region", { name: "Add Slack app" });
    await add.getByLabel("App name", { exact: true }).fill("Deploy Bot");
    await add.getByLabel("App-level token", { exact: true }).fill("xapp-browser-deploy");
    await add.getByLabel("Bot token", { exact: true }).fill("xoxb-browser-deploy");
    await add.getByRole("button", { name: "Connect Slack", exact: true }).click();

    await expect(page.getByRole("button", { name: /Triage Bot/u })).toBeVisible();
    await expect(page.getByRole("button", { name: /Deploy Bot/u })).toBeVisible();
    expect(
      await session.application.query(
        "select provider_application_id from slack_connections where team_id = $1 order by provider_application_id",
        ["T-ACME"],
      ),
    ).toEqual([
      { provider_application_id: "browser-slack-app" },
      { provider_application_id: "browser-slack-deploy-app" },
    ]);

    await page.goto(`${session.origin}/triggers`);
    await page.getByRole("link", { name: "New trigger", exact: true }).click();
    const connection = page.getByRole("combobox", { name: "Connection", exact: true });
    await expect(connection).toContainText("Select a connection");
    await connection.click();
    await expect(page.getByRole("option", { name: /Triage Bot · /u })).toBeVisible();
    await page.getByRole("option", { name: /Deploy Bot · /u }).click();
    await expect(connection).toContainText("Deploy Bot");
  } finally {
    await session.close();
  }
});
