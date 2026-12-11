# Install and migrate the Carniceria daemon

Run the daemon as the account that owns the workspace and Codex session files. On
`dko-box`, verify `node --version`, `git --version`, `codex --version`, and
`codex login status` as that account. Use Node 22 and Codex 0.176.0 or 0.177.1 for the initial
cutover. Preserve `CODEX_HOME` if the old service sets it.

## Fresh enrollment

From the release checkout on the host, build the daemon and approve enrollment
as an organization operator.

```sh
npm ci
npm run build:node
node bin/carniceria-daemon.js enroll https://carniceria.example.com
node bin/carniceria-daemon.js run
```

The command prints an approval URL. Select the organization that owns the
triggers. Confirm the host is ready under **Instance → Daemons**, then stop the
foreground command and configure the service below. The identity and local
conversation history live under `${XDG_STATE_HOME:-$HOME/.local/state}/carniceria-daemon`
unless you set `CARNICERIA_DAEMON_DATA_DIR`.

## Upgrade an existing host

Record the enabled triggers and their current revisions before pausing intake.

```sh
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT organization_id, id, name, active_revision_id
FROM organization_triggers WHERE enabled ORDER BY organization_id, name;
SQL
```

Pause event delivery at each source, or park events durably at the sender until
the service is back. Use the Triggers page to disable scheduled and manual
triggers during the window. Keep the recorded list for reopening intake.
Wait until both counts below reach zero. Resolve any remaining runs in
Activity and confirm the old host is idle before stopping it.

```sh
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT 'workflow runs' AS queue, count(*) FROM trigger_runs WHERE status = 'running'
UNION ALL
SELECT 'agent executions', count(*) FROM agent_executions
WHERE status IN ('spawning', 'running');
SQL
```

Stop the previous daemon without disconnecting or revoking its enrollment.
Back up Postgres, the previous daemon state, Codex state, and worktrees. Keep
the existing daemon ID and slug so stored trigger targets resolve to the same
host.

Before starting the new web release, migrate deployed environment variables to their
new names in `.env.example`. Copy the existing values for the app URL, auth secret,
database connection, registration policy, and OAuth credentials. For embedded
deployments, set `CARNICERIA_DATA_DIR` to the existing data directory or move the
directory while the previous web service is stopped. Update provider callbacks
if the public hostname changes. Rename new repository configuration to
`.carniceria/` and use the `carniceria.` expression namespace when editing it.
Previously stored expressions and repository bundles remain readable during the
transition.

On a machine with read-only Postgres access, export the execution index for the
daemon ID in the previous host's `hub-relationship.json`. The export contains identifiers and hashes of the submitted prompts. Transfer it to the original host.

```sh
umask 077
psql "$DATABASE_URL" -X -qAt -v ON_ERROR_STOP=1 -v daemon_id='<existing daemon UUID>' > execution-index.json <<'SQL'
SELECT coalesce(json_agg(json_build_object(
  'executionId', id,
  'agentId', daemon_agent_id,
  'requiresExecutionPrefix', coalesce(jsonb_typeof(launch_intent -> 'continuation') = 'object', false),
  'promptSha256', encode(sha256(convert_to(launch_intent ->> 'prompt', 'UTF8')), 'hex')
) ORDER BY id), '[]'::json)
FROM agent_executions
WHERE daemon_id = :'daemon_id'::uuid AND daemon_agent_id IS NOT NULL;
SQL
```

From the new release checkout, dry-run the import using the previous daemon's
state directory and the intended Carniceria origin. Review the missing session
report, including any workflows using a different provider, before cutover.
The dry run checks that Codex can read the native thread on this host and that
its workspace matches the saved record.

```sh
npm ci
npm run build:node
node bin/carniceria-daemon.js import https://carniceria.example.com /path/to/previous-state execution-index.json
node bin/carniceria-daemon.js import https://carniceria.example.com /path/to/previous-state execution-index.json --apply
```

The importer reads the old agent records and preserves the original workspace
paths. The new daemon opens the native Codex history from the original account.
Keep the previous daemon stopped while the new daemon uses that identity.

Review enabled triggers before switching intake. The first daemon adapter runs
Codex and declines approvals that require a human. Verify workflows that rely on
other providers, custom MCP configuration, provider options, or workspace setup
before enabling them on the new host. An active Codex turn keeps the model and reasoning it started with. A settings change takes effect on the next turn.

The importer recognizes the prior host state format and retains stable daemon,
agent, and execution references. Existing credential prefixes and provider
installation identifiers are accepted during the transition. Keep applied
database migrations intact.

## Supervise the daemon

Save the unit as `~/.config/systemd/user/carniceria-daemon.service`. Use an
absolute release directory and the Node executable available to the service.
Set `CARNICERIA_CODEX_BINARY` to an absolute, version-pinned executable or add the directory containing Codex to `PATH`. Carry
over any needed `CODEX_HOME` or workspace environment settings.

```ini
[Unit]
Description=Carniceria daemon

[Service]
WorkingDirectory=/absolute/path/to/release
ExecStart=/absolute/path/to/node bin/carniceria-daemon.js run
Environment=CARNICERIA_CODEX_BINARY=/absolute/path/to/codex
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now carniceria-daemon.service
systemctl --user status carniceria-daemon.service
journalctl --user -u carniceria-daemon.service -n 50
```

If the service must run before the operator signs in, enable lingering for its
account with `loginctl enable-linger <service-user>`.

The daemon keeps its Activity journal and dispatch receipts on disk. Retention is
operator-managed with no automatic expiry in this release. Include the host
state in backups and monitor available space. Historical Codex turns remain
available while the native session files are present and the turn can be
matched to the run.

## Verify and reopen intake

Check an enrolled host in Carniceria before running a manual trigger, a
scheduled trigger, and an existing Slack continuation. Open Activity to verify
host history, live updates, and steering. Confirm provider webhooks are
delivered to the new hostname and Slack app selection still routes replies.
Reenable the triggers from the recorded list and resume provider deliveries
once the checks pass. Previously posted execution links can expire. Historical
runs are available from Activity.

For rollback, keep intake paused and stop the Carniceria daemon. Restore the
previous service and backups according to the cutover rehearsal. Reconcile any
work submitted since the snapshots before reopening intake.
