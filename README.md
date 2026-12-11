# Carniceria

Carniceria runs workflows from GitHub, Linear, Slack, Discord, schedules, and manual triggers. Its host daemon runs Codex directly where your code lives.

- **Your machines:** Carniceria dispatches to enrolled daemons on your laptop, devbox, or build server.
- **Your configuration:** Keep triggers, environments, permissions, and prompts in version control.
- **Your services:** Start agents from GitHub, Linear, Slack, Discord, or manual runs.
- **One audit trail:** See every event, configuration revision, execution, and result.

```text
 GitHub ─┐                 ┌─ laptop
 Linear ─┼─ Carniceria ────┼─ devbox
 Slack  ─┤                 └─ build server
 Discord ┘
```

## Quick start

Install Node 22 on the web server and Node 22 and Codex on the execution host.

```sh
npx @dioko-ai/carniceria
```

Open the local URL and create the operator account. Follow the browser setup to connect GitHub, Slack, or Discord. Slack Socket Mode works without a public URL.

On the execution host, enroll the daemon and start it after browser approval.

```sh
npx --package @dioko-ai/carniceria carniceria-daemon enroll https://carniceria.example.com
npx --package @dioko-ai/carniceria carniceria-daemon run
```

Create a manual trigger from the Triggers page and watch it in Activity. See the [host installation and cutover guide](docs/daemon-cutover.md) for service setup and migration.

## Develop locally

You need Node.js and npm. A fresh checkout runs with an embedded database and no external services:

```sh
npm install
npm run dev
```

Open <http://localhost:3000>. Hub stores the embedded database and its generated authentication secret under `$XDG_DATA_HOME/carniceria`, falling back to `~/.local/share/carniceria`, and keeps both across restarts. Set `CARNICERIA_DATA_DIR` to use a different directory, or set `DATABASE_URL` to use PostgreSQL instead:

```sh
DATABASE_URL=postgres://postgres:postgres@localhost:5432/carniceria npm run dev
```

Embedded mode supports one Hub process per data directory. Docker Compose continues to run Hub with PostgreSQL.

## Run with Docker Compose

You need Docker, Docker Compose, and a public HTTPS URL when connecting external providers.

```sh
git clone https://github.com/dioko-ai/carniceria.git
cd carniceria
cp .env.example .env
```

Set these values in `.env`:

```dotenv
CARNICERIA_APP_URL=https://hub.example.com
CARNICERIA_BOOTSTRAP_ORGANIZATION=My organization
CARNICERIA_BOOTSTRAP_OWNER_EMAIL=me@example.com
CARNICERIA_BOOTSTRAP_OWNER_PASSWORD=replace-with-a-temporary-password
```

Hub generates and stores its authentication secret in the database. Advanced deployments may set
`CARNICERIA_AUTH_SECRET` to override it without replacing the stored secret.

Billing is optional: leave `STRIPE_SECRET_KEY` unset and Hub runs with no billing surface at all. See [docs/billing.md](docs/billing.md).

Email delivery is optional too: set `RESEND_API_KEY` and `RESEND_FROM` to email organization
invitations, signup verification links, and password-reset links through Resend. Configured
instances require new password accounts to verify their email before sign-in. Without delivery
configuration, managers retain the existing copy-and-share invitation workflow.

Sign-in with Google or GitHub is optional. Set `CARNICERIA_AUTH_GOOGLE_CLIENT_ID` and
`CARNICERIA_AUTH_GOOGLE_CLIENT_SECRET`, or `CARNICERIA_AUTH_GITHUB_CLIENT_ID` and
`CARNICERIA_AUTH_GITHUB_CLIENT_SECRET`, to show that provider's button. Hub refuses to start with only
half of a pair. Register `<CARNICERIA_APP_URL>/api/auth/callback/google` or `/github` as the
callback. GitHub sign-in needs its own OAuth App, separate from the GitHub App that sends repository
events. New accounts from a provider follow `CARNICERIA_REGISTRATION_MODE`. A provider sign-in links
to an existing account with the same email only when the provider has verified the address and
the account has verified it in Hub. Hub accepts Google's verification only for Gmail and Workspace
addresses.

Then start Hub and PostgreSQL:

```sh
docker compose up -d
```

Open `CARNICERIA_APP_URL`, sign in with the bootstrap account, and replace its temporary password.
Follow the [daemon installation guide](docs/daemon-cutover.md) on the execution host.

The release image is `ghcr.io/dioko-ai/carniceria:latest`. For Fly, copy `fly.example.toml`
to `fly.toml` and set `app`, `primary_region`, and `CARNICERIA_APP_URL`.

## Provider options and Hub tools

Workflow steps may pass a JSON-compatible, provider-native `agent.options` object. Hub preserves
the names and nesting exactly; the host Codex adapter validates and applies them:

```yaml
agent:
  provider: codex
  model: gpt-5.5
  mode: full-access
  thinkingOptionId: high
  options:
    sandbox_workspace_write:
      writable_roots:
        - /var/cache/npm
      network_access: false
```

Options and modes are specific to the selected provider and are not portable. New triggers require
an explicit `mode`; `thinkingOptionId` may be omitted to use the provider default. Hub always grants
the execution-scoped `finish_execution` tool. Conversational triggers also receive an unlimited
event-native `reply` tool for progress and final responses. Provider or machine policy still
controls every unrelated tool. A read-only provider configuration is defense in depth; Hub output
authorization remains enforced by the execution MCP server.

### Multiple Slack apps

In **Instance → Apps**, use **Add Slack app** to connect another bot. Each app has its own
credentials and delivery status, and multiple apps can be installed in the same workspace.
In the trigger editor, choose an app and workspace under **Connection**. Slack-triggered replies
use the bot that received the event. For scheduled and manual triggers, choose the bot under
**Integration tools** when granting Slack access.

For a webhook app, finish OAuth and copy its **Request URL** from **Instance → Apps**. In
the Slack app’s **Event Subscriptions**, enable events, paste the URL, and save after Slack
verifies it. Each app has its own Request URL.

Slack shows a native **Working…** indicator in the thread while a triggered agent processes a request.
The setup manifests enable Slack's Agent messaging experience. For an existing app, open **Agents**
in the Slack app settings and enable the Agent messaging experience. If Slack prompts you to
reinstall the app, reauthorize the workspace connection in Hub. For Socket Mode, use
**Replace credentials** if Slack gives you a new bot token. The bot must be a member of the channel.

Slack apps without Agent messaging use Slack's compatibility indicator, which can expire after two
minutes. [Slack Agent sessions](https://docs.slack.dev/ai/agent-sessions/)

### Scoped Slack and Discord tools

Open **Integration tools** in the trigger editor, select an integration, enter channel IDs, and
choose **Read**, **Post**, or both. The same grants work in any trigger's `run.tools` block in
`.carniceria/triggers/*.yml`:

```yaml
run:
  tools:
    slack:
      connection: engineering-slack
      actions: [post]
      channels: [C012AB3CD]
    discord:
      connection: community-discord
      actions: [read, post]
      channels: ["123456789012345678"]
```

Use the integration slug and channel IDs. Edit triggers whose grants use anchors or aliases in
YAML. Discord thread and forum post access follows the
allowlist for their parent channel. Use a message URL or provide its channel and message IDs.
To load older messages, pass the tool's returned pagination value to the next read. When a grant
changes, use **New agent** or a new continuation
key for the next run. Hub checks the connection, action, and destination on every call and keeps
provider credentials on the server.

| Grant        | Hub MCP tools                                                                                                                                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack read   | `slack_list_channels` lists granted IDs. `slack_read` reads channel or thread messages.                                                                                                                                                 |
| Slack post   | `slack_post` posts to a channel or replies using its starter's `thread_ts`.                                                                                                                                                             |
| Discord read | `discord_list_channels` lists granted channels and forums. `discord_read` reads an exact ID or URL with thread context and attachment metadata. `discord_latest` scans recent messages, including active and recently archived threads. |
| Discord post | `discord_post` posts to a channel, replies in a thread, or starts a thread on a channel message.                                                                                                                                        |

## Scheduled triggers

Choose Schedule in the trigger editor to run agents daily or on selected weekdays, at one or more
local times. See [scheduled triggers](docs/scheduled-triggers.md) for setup, YAML, timezone rules,
and recovery behavior.

## Public API

Each Hub serves a self-hosted API reference at `/api/reference` and its generated OpenAPI 3.1 contract at `/api/openapi.json`. The short [public API guide](docs/public-api.md) covers CLI login, versioning, credential scopes, and request correlation.

## License

Apache-2.0
