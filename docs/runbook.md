# Runbook

## Processes

| Process | Start | Role |
| --- | --- | --- |
| stdio server | a local MCP client runs `node apps/mcp-stdio/dist/index.js` | one operator, logs on stderr, stdout is the protocol |
| HTTP server | `node apps/mcp-http/dist/index.js` | many callers, bearer auth, scheduler tick, daily snapshots |
| HTTP one-shot | `node apps/mcp-http/dist/index.js --run-due-jobs` | process due announcements once and exit (cron, systemd timer) |
| Gateway worker | `node apps/discord-gateway/dist/index.js` (`ENABLE_GATEWAY=true`) | structural events for analytics, scheduler tick, daily snapshots; set `GATEWAY_HEALTH_PORT` to also serve `GET /healthz` (connection state, shard, heartbeat ping, last dispatch, reconnects) |
| Docker Compose | `docker compose up -d` | HTTP server + optional Gateway worker over one shared SQLite volume (see `docker-compose.yml`) || Policy CLI | `node scripts/policy-cli.mjs <db.sqlite> <command>` | inspect or update stored `guild_config` and `principal_policy` rows without SQL |
| Init wizard | `npx -y @shinzero/discord-mcp init` | validate the bot token, pick guilds and write `.env` plus client configs |
| Approval CLI | `node scripts/approval-cli.mjs <db.sqlite> <command>` | list/approve/reject queued destructive actions (`CONFIRMATION_MODE=queue`) |
| Audit CLI | `node scripts/audit-verify.mjs <db.sqlite>` / `audit-export.mjs` | verify the audit hash chain; export rows as JSONL/CSV |
| Analytics export | `node scripts/analytics-export.mjs <db.sqlite> --guild <id> [--from --to --metrics --source --format json|csv]` | export stored daily aggregates as JSON metric series or CSV rows |
| Live smoke test | `DISCORD_BOT_TOKEN=... node scripts/smoke-live.mjs [--guild <id>] [--timeout <ms>]` | opt-in, read-only live checks: bot identity, allowlist reachability, latency, rate-limit headers |

Run exactly one scheduler per storage file: either `HTTP_RUN_JOBS=true` in one HTTP process, or the one-shot command on a timer, or the Gateway worker. The claim query is transactional, so an overlap cannot post an announcement twice, but there is no reason to invite the contention.

## Health and metrics

- `GET /healthz` on the HTTP port returns `{"ok":true,...}` without authentication. It proves the process answers; it does not prove the Discord token works.
- `GET /healthz` on the Gateway worker's own port (set `GATEWAY_HEALTH_PORT`, e.g. `9101`) additionally reports gateway connection state, shard identity, heartbeat ping, the last dispatch timestamp and the reconnect count. It is unauthenticated, so keep the port private (firewall or reverse proxy) like any other health surface.
- `GET /metrics` exposes Prometheus text (`http_requests_total`, job counters). When `MCP_AUTH_MODE` is `static` or `oidc`, `/metrics` requires a valid bearer token like `/mcp`; in `none` mode it is local-only on the loopback interface. Protect it at the proxy as well if desired.
- A 401 from Discord appears as `DISCORD_AUTH_INVALID` on write calls, which abort before touching state because the bot identity could not be verified. Reads keep working. Regenerate the bot token, update the environment, restart. A Discord outage on the same path yields `DISCORD_API_UNAVAILABLE` instead.

## Storage and migration

`STORAGE_PATH` empty or `:memory:` keeps state in process memory (lost on restart). A file path enables SQLite with WAL mode. Migrations are applied automatically when the storage opens; `npm run storage:migrate -- /path/state.sqlite` applies them without starting a server. Back up the file with `sqlite3 state.sqlite ".backup backup.sqlite"` while the server runs or copy it while stopped (copy `-wal` and `-shm` as well, or stop first).

Retention is enforced, not just configured. Every scheduler tick and every `--run-due-jobs` one-shot purges audit rows (`AUDIT_RETENTION_DAYS`, default 90), analytics (`ANALYTICS_RETENTION_DAYS`, default 365), automation jobs (the audit window) and approval requests (their own expiry). Retention is its own task with its own error handling, so a failed purge is logged without aborting due-job processing. Only the process that owns the scheduler runs retention — see the single-scheduler warning above.

## Operating the allowlists

1. `DISCORD_ALLOWED_GUILD_IDS` lists every guild the server may touch. Add a guild id before the community expects anything from it.
2. `DISCORD_ALLOWED_CHANNEL_IDS` is optional; when set, only those channels are reachable, for reading and writing alike.
3. `DISCORD_DEFAULT_PROFILE` is a hard ceiling; a stored `guild_config.profile` row can only lower it. Use `read_only` for a first deployment; `community_ops` once trusted callers exist; `admin` only for moderators, and then prefer static tokens or OIDC with narrow scopes over the wildcard local operator.

### Editing stored policy rows

Use `scripts/policy-cli.mjs` instead of hand-writing SQL (the file must be on disk, not `:memory:`):

```bash
node scripts/policy-cli.mjs /data/discord-mcp.sqlite list-guilds
node scripts/policy-cli.mjs /data/discord-mcp.sqlite set-guild 123456789012345678 --profile admin --enable
node scripts/policy-cli.mjs /data/discord-mcp.sqlite set-guild 123456789012345678 --allow-channels 234,567
node scripts/policy-cli.mjs /data/discord-mcp.sqlite set-principal static:team-bot 123456789012345678 \
  --scopes discord.guilds.read,discord.messages.read --deny-tools discord_ban_member
node scripts/policy-cli.mjs /data/discord-mcp.sqlite list-principals static:team-bot
node scripts/policy-cli.mjs /data/discord-mcp.sqlite delete-principal static:team-bot 123456789012345678
```

Stop the server before editing rows for a live guild, or accept that a running process only re-reads
some rows on the next call. Invalid profiles, snowflakes, scopes and tool names are rejected before
anything is written.

## Rotating a static token

Edit the tokens file and restart the HTTP process. Tokens are compared in constant time and only their SHA-256 digest ever reaches logs or `AuthInfo`. Set `expiresAt` (ISO date) on tokens handed to short-lived integrations.

## Incident notes

- **Mass mention attempt**: the call fails with `MASS_MENTION_DENIED` and is audited as rejected. No message is sent.
- **Unexpected write**: find the caller in the audit log (`guildId`, `principalId`, `toolName`, `decision`); confirmations are single-use, so a write implies the caller presented a valid token for exactly those arguments.
- **Rate limits**: the REST client waits within `maxRateLimitWaitMs` (5 s) and otherwise returns `DISCORD_RATE_LIMITED` with `retryable: true`. Repeated limits mean the caller should slow down or the bot is shared with another workload.
- **Missing permission**: `DISCORD_PERMISSION_MISSING` names the Discord permission bits that were absent. Fix the bot's role or channel overwrites; the server never escalates. Scheduled announcements run the same preflight at execution time and fail the job instead of posting.
- **Bot identity unavailable**: writes fail with `DISCORD_AUTH_INVALID` (token rejected) or `DISCORD_API_UNAVAILABLE` (Discord unreachable); reads continue. Check the token and Discord's status, then restart.
- **Follow refused**: `CHANNEL_NOT_ALLOWED` means the follow's target channel is outside the allowlist, even though the source announcement channel was allowed.
- **Role deletion refused**: `FORBIDDEN` covers `@everyone` and integration-managed roles; a role at or above the bot's highest role fails as `DISCORD_PERMISSION_MISSING`.
- **Scheduled job fails with `UNAUTHENTICATED`**: the creator could no longer be resolved by the deployment's principal lookup, so the job failed closed; the scopes captured at scheduling time are frozen and are not a credential source.
- **Nothing is listed**: check `DISCORD_DEFAULT_PROFILE` (tools are filtered by profile) and the caller's MCP scopes, which now also filter `tools/list` for visibility. With OIDC, a token without `scope` yields no tools; the executor still authorizes every call.
- **Dry run**: `dry_run: true` on `edit_channel`, `edit_role`, `assign_role`, `remove_role`, `bulk_delete_messages` or `prune_members` runs the full gate including Discord permissions, then returns a diff and changes nothing. The audit row carries `dry_run: true`.
- **What did the agent run?**: `discord_query_mcp_audit` (admin + `discord.audit.read`) searches the server's own content-free audit trail by principal, tool, guild and `since`; `discord://server/status` shows the profile ceiling, feature flags, bot identity and rate-limit health.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Process exits with "Invalid configuration" | The listed variables are missing or malformed | Correct each line printed after the heading |
| `MCP_AUTH_MODE=none is only allowed on a loopback host` | Binding `0.0.0.0` without auth | Use `static` or `oidc` |
| Client gets 401 on every call | Missing or wrong `Authorization: Bearer` header | Check the token and the `MCP_STATIC_TOKENS` file |
| Client gets 403 / 400 before MCP | `Host` or `Origin` not in the allowed list | Set `MCP_HTTP_PUBLIC_URL` and add the proxy hostname to `MCP_HTTP_ALLOWED_HOSTS`/`MCP_HTTP_ALLOWED_ORIGINS` |
| `GUILD_NOT_ALLOWED` for a guild the bot is in | Guild id missing from the allowlist | Add the id and restart |
| `CHANNEL_NOT_ALLOWED` | Channel allowlist set without the addressed channel, or without a follow's target channel | Add the channel or clear `DISCORD_ALLOWED_CHANNEL_IDS` |
| `TOOL_DISABLED` | Profile ceiling below the tool's profile | Raise `DISCORD_DEFAULT_PROFILE` deliberately |
| `FEATURE_DISABLED` | Moderation or member listing is off | `DISCORD_ENABLE_MODERATION=true` or `ENABLE_INTENT_GUILD_MEMBERS=true` |
| `FEATURE_DISABLED` on webhook tools | Webhook reads/creates/deletes are opt-in | `DISCORD_ENABLE_WEBHOOKS=true` plus the `admin` profile; webhook tokens and token-bearing URLs are stripped from every output |
| Messages come back without content | Message content intent off in the portal or in config | Enable `ENABLE_INTENT_MESSAGE_CONTENT` and the privileged intent in the developer portal |
| `FEATURE_DISABLED` on DM tools | Direct messages are off by default | `DISCORD_ENABLE_DIRECT_MESSAGES=true` (admin profile still required) |
| Bulk delete fails on Discord's side | Messages older than 14 days | Split the cleanup or delete messages one by one |
| Crosspost returns `VALIDATION_FAILED` | Not an announcement channel, or the message is not the bot's | Use an announcement channel and a message the bot posted |
| Follow returns `DISCORD_PERMISSION_MISSING` | Bot lacks Manage Webhooks on the target channel | Grant the permission or pick another target |
| Writes return `DISCORD_AUTH_INVALID` or `DISCORD_API_UNAVAILABLE` but reads work | Bot identity could not be verified (rejected token / Discord unreachable) | Fix the token or the network, then restart; the server does not retry a rejected token |
| `FORBIDDEN` on `discord_delete_role` | `@everyone` or an integration-managed role | Pick a normal role; `@everyone` and managed roles are never deletable |
| `DISCORD_PERMISSION_MISSING` on `discord_delete_role` | Role sits at or above the bot's highest role | Raise the bot's position or delete the role in Discord |
| Tool visible in the catalog but missing from `tools/list` | Caller's MCP scopes filter visibility | Grant the scope or narrow the filter deliberately; the executor still authorizes calls |
| `SCOPE_MISSING` from policy | A per-principal row limits scopes; `*` in a row no longer widens them | Narrow or remove the row |
| Scheduled announcement fails with `UNAUTHENTICATED` | Creator could not be re-resolved at execution time | Restore the principal lookup entry; frozen scheduling-time scopes cannot substitute |
| Scheduled announcement fails with `DISCORD_PERMISSION_MISSING` | Discord permission preflight failed at execution time | Fix the bot's permissions in the target guild/channel |
| Process exits at startup with a `jwks_uri` error | OIDC discovery returned a non-HTTPS, malformed, non-string or cross-origin JWKS URL | Fix the identity provider's discovery document or set `MCP_OIDC_JWKS_URI` to a same-origin HTTPS URL |
| `JOB_NOT_EDITABLE` / `JOB_NOT_RETRYABLE` | Job is no longer pending / failed, or a concurrent runner claimed it | List jobs with `discord_list_announcement_jobs` and only edit pending or retry failed jobs |
| Bulk-delete challenge warns about 14-day-old messages | Some selected snowflakes predate Discord's 14-day bulk-delete window | Remove those IDs or pass `dry_run: true` to see exactly which IDs Discord accepts |
| Bans or prune preview return `FEATURE_DISABLED` | Moderation reads sit behind `DISCORD_ENABLE_MODERATION` | Enable the moderation flag and use the `admin` profile |
| Recurring job stops after a downtime | It reached `max_runs` or `ends_at`, or its channel left the allowlist | List jobs with `discord_list_announcement_jobs`; missed ticks coalesce rather than replaying one by one |
| Event reminder vanished | The bound scheduled event was cancelled, completed or deleted | Recreate the reminder with `discord_schedule_announcement` (`event_id` + `offset_minutes`) |
| `AUTOMATION_ALERT_WEBHOOK_URL` refused at startup | Non-HTTPS URL, embedded credentials, loopback/private IP, or missing/short secret | Use a public HTTPS endpoint and set `AUTOMATION_ALERT_WEBHOOK_SECRET` to 16+ characters |
| `npm run openapi:check` fails | A REST path/verb no longer exists in Discord's v10 OpenAPI spec | Update `packages/discord-rest` and refresh `docs/discord-openapi-routes.json` from the official spec |
| `QUOTA_EXCEEDED` from a tool | The caller hit `MCP_QUOTA_WRITES_PER_MINUTE`, `_DESTRUCTIVE_PER_HOUR` or `_MESSAGES_PER_MINUTE` | Wait for the window to reset (see `reset_at`) or raise the quota env |
| Destructive call returns `CONFIRMATION_QUEUED` | `CONFIRMATION_MODE=queue` routes destructive actions through operator approval | Approve via `POST /admin/approvals/<id>/approve` or `scripts/approval-cli.mjs <db> approve <id>`; the caller then replays with the approval id |
| `audit-verify.mjs` reports a broken chain | Rows were edited or deleted (retention deletion truncates the chain by design) | Restore from backup or export with `audit-export.mjs` and investigate the first broken row |
