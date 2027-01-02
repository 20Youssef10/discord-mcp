# discord-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for Discord communities: 86 tools, 8 prompts, 2 static resources and 9 resource templates for guilds, channels, messages, members, roles, moderation, scheduled events, audit logs, analytics, scheduled announcements, community playbooks and the bot account itself (identity, global user lookup, opt-in direct messages, leave guild, prune, bulk delete, reactions, crossposts). High-impact writes support `dry_run` previews, confirmation challenges carry human-readable diffs, and the package is runnable with `npx -y @shinzero/discord-mcp`.

It is platform neutral: standard Node.js (22.18 or newer), stdio or self-hosted Streamable HTTP, SQLite or in-memory storage, no vendor-specific runtime. It runs on Linux, macOS and Windows, bare metal, a container or any Node host.

## How it is organised

| Layer | Package | Role |
| --- | --- | --- |
| Contracts | `packages/contracts` | Tool catalog (Zod schemas), permission bits, ports, error codes |
| Adapters | `packages/discord-rest`, `packages/storage`, `packages/discord-gateway` | Discord REST v10 client, SQLite / memory storage, Gateway worker |
| Domain | `packages/policy`, `packages/audit`, `packages/analytics`, `packages/automation` | Authorization chain, audit trail, daily metrics, scheduled announcements |
| Core | `packages/core` | Tool executor, 86 handlers, resources, prompts, job runner |
| Transport | `packages/mcp`, `packages/runtime` | MCP server factory, HTTP pipeline, auth, configuration, composition root |
| Apps | `apps/mcp-stdio`, `apps/mcp-http`, `apps/discord-gateway` | Entry points |

The design is described in [docs/plan-and-architecture.md](docs/plan-and-architecture.md), the reasons behind it in [docs/decisions.md](docs/decisions.md), and day-to-day operation in [docs/runbook.md](docs/runbook.md).

## Security model in one paragraph

Every tool call passes the same chain: authenticated caller → MCP scope → guild allowlist → profile ceiling → feature flag → channel allowlist → per-caller overrides → confirmation for destructive actions → the bot's own Discord permissions → the Discord API. An empty guild allowlist denies every guild. The default profile is `read_only` and is a hard ceiling (a stored `guild_config` row can only lower it), moderation is off, `@everyone` and mass role mentions are denied, and a confirmation token bound to the exact arguments is required before any destructive tool runs. Write tools additionally need a verified bot identity: if Discord rejects the token or cannot be reached, they abort with `DISCORD_AUTH_INVALID` or `DISCORD_API_UNAVAILABLE` instead of skipping a check; read tools are unaffected. Stored per-principal policy rows can only narrow scopes (`*` in a row never widens them), and OIDC principals never receive the `*` wildcard. `tools/list` is filtered by the caller's MCP scopes for visibility; the policy engine and executor remain the authorization boundary. There is no raw Discord proxy tool. Audit records never contain the bot token or message content.

## Quick start

```bash
npm ci
cp .env.example .env          # fill in DISCORD_BOT_TOKEN
npm run check                 # typecheck, lint, format check, tests
```

Or without cloning, once the package is published to npm (stdio transport; configure with the
environment variables below):

```bash
npx -y @shinzero/discord-mcp
```

Invite the bot with only the permissions your profile needs (read tools: View Channels, Read Message History; `community_ops`: Send Messages, Create Public Threads, Pin Messages, Manage Channels for channel edits, Create Events / Manage Events for events; `admin`: Manage Roles, Moderate Members, Kick Members, Ban Members, View Audit Log).

### stdio (Claude Desktop, Claude Code, Cursor, other local clients)

```json
{
  "mcpServers": {
    "discord": {
      "command": "node",
      "args": ["/absolute/path/to/discord-mcp/apps/mcp-stdio/dist/index.js"],
      "env": {
        "DISCORD_BOT_TOKEN": "...",
        "DISCORD_ALLOWED_GUILD_IDS": "123456789012345678",
        "DISCORD_ALLOWED_CHANNEL_IDS": "234567890123456789",
        "DISCORD_DEFAULT_PROFILE": "community_ops",
        "STORAGE_PATH": "/home/you/.discord-mcp/state.sqlite"
      }
    }
  }
}
```

For development from the TypeScript sources: `npm run dev:stdio`.

### Streamable HTTP

```bash
DISCORD_BOT_TOKEN=... DISCORD_ALLOWED_GUILD_IDS=123 STORAGE_PATH=/var/lib/discord-mcp/state.sqlite \
MCP_HTTP_HOST=0.0.0.0 MCP_HTTP_PORT=3000 MCP_HTTP_PUBLIC_URL=https://mcp.example.com/mcp \
MCP_AUTH_MODE=static MCP_STATIC_TOKENS=/etc/discord-mcp/tokens.json \
node apps/mcp-http/dist/index.js
```

Client configuration for HTTP clients (for example Claude Code):

```bash
claude mcp add --transport http discord https://mcp.example.com/mcp --header "Authorization: Bearer <token>"
```

`MCP_AUTH_MODE=none` is refused unless the host is loopback. Static tokens are a JSON array `[{"token":"<at least 16 chars>","principal":"alice","scopes":["discord.guilds.read","discord.channels.read"]}]` or a path to a file with that JSON. `MCP_AUTH_MODE=oidc` accepts access tokens from your identity provider (`MCP_OIDC_ISSUER`, optional `MCP_OIDC_AUDIENCE`); the server publishes the protected-resource metadata under `/.well-known/oauth-protected-resource`. Callers authenticated by OIDC never receive the `*` wildcard. In `static` and `oidc` modes, `/metrics` requires a bearer token too. Browser clients that need CORS must sit behind a reverse proxy that adds CORS headers and answers `OPTIONS` preflight requests; the server itself emits no CORS headers.

### Docker

```bash
docker build -t discord-mcp .
# The image binds 0.0.0.0 inside the container, so configure static or OIDC auth.
docker run -p 3000:3000 --env-file .env -v discord-mcp-data:/data \
  -e MCP_AUTH_MODE=static -e MCP_STATIC_TOKENS='[{"token":"<at-least-16-chars>","principal":"alice","scopes":["discord.guilds.read"]}]' \
  discord-mcp
```

`MCP_HTTP_HOST=0.0.0.0` is baked into the image; `MCP_AUTH_MODE=none` is refused on a non-loopback host. The image also ships a `HEALTHCHECK` against `GET /healthz`. For a ready-made two-service deployment (HTTP server plus the optional Gateway analytics worker over one shared SQLite volume), see [`docker-compose.yml`](docker-compose.yml).

## Configuration reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `NODE_ENV` | `development` | Informational environment label |
| `DISCORD_BOT_TOKEN` | required | Bot token; sent only to `https://discord.com/api/v10` |
| `DISCORD_APPLICATION_ID` | unset | Application id, informational |
| `DISCORD_DEFAULT_PROFILE` | `read_only` | Hard profile ceiling for every caller: `read_only`, `community_ops`, `admin`; a stored guild row can only lower it |
| `DISCORD_ALLOWED_GUILD_IDS` | empty | Guild allowlist; empty denies all; invalid IDs stop startup |
| `DISCORD_ALLOWED_CHANNEL_IDS` | empty | Channel allowlist; empty allows every channel of an allowed guild; invalid IDs stop startup |
| `DISCORD_ENFORCE_GUILD_ALLOWLIST` | `true` | `false` disables the guild allowlist (only for a single trusted guild) |
| `DISCORD_ENABLE_MODERATION` | `false` | Timeout, kick, ban, unban, prune |
| `DISCORD_ENABLE_DIRECT_MESSAGES` | `false` | Direct-message tools (personal data; admin profile only) |
| `DISCORD_ENABLE_WEBHOOKS` | `false` | Webhook tools (`list`, `create`, confirmed `delete`); webhook tokens/URLs are always stripped from output |
| `DISCORD_MASS_MENTION_MODE` | `deny` | `allow` passes `@everyone` and mass mentions through |
| `DISCORD_PERMISSION_CACHE_SECONDS` | `60` | Shared TTL for cached Discord reads (guilds, channels, roles and computed permissions) |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` / `MCP_HTTP_PATH` | `127.0.0.1` / `3000` / `/mcp` | HTTP bind address and endpoint (`0.0.0.0` in Docker; needs auth) |
| `MCP_HTTP_PUBLIC_URL` | derived | External endpoint URL (behind a proxy) |
| `MCP_HTTP_ALLOWED_HOSTS` / `MCP_HTTP_ALLOWED_ORIGINS` | loopback values | Extra accepted `Host`/`Origin` **hostnames** (no scheme, no port; DNS rebinding protection) |
| `MCP_HTTP_MAX_BODY_BYTES` / `MCP_HTTP_REQUEST_TIMEOUT_MS` | `1048576` / `15000` | Request limits |
| `HTTP_RUN_JOBS` | `true` | Run the announcement scheduler in the HTTP process |
| `MCP_AUTH_MODE` | `none` | `none` (loopback only), `static`, `oidc` |
| `MCP_STATIC_TOKENS` | unset | Static bearer tokens (JSON or file path) |
| `MCP_OIDC_ISSUER` / `MCP_OIDC_JWKS_URI` / `MCP_OIDC_AUDIENCE` | unset | OIDC verification |
| `MCP_LOCAL_PRINCIPAL_ID` | `local` | Principal id of the local operator |
| `MCP_LOCAL_SCOPES` | `*` | Scopes of the local operator identity |
| `MCP_QUOTA_WRITES_PER_MINUTE` / `MCP_QUOTA_DESTRUCTIVE_PER_HOUR` / `MCP_QUOTA_MESSAGES_PER_MINUTE` | `0` (off) | Per-principal execution quotas; `0` disables each cap |
| `MCP_SANITIZE_UNTRUSTED_TEXT` | `false` | Strip zero-width/bidi characters from Discord-authored text fields |
| `CONFIRMATION_MODE` | `inline` | `queue` turns destructive calls into pending approvals via `GET/POST /admin/approvals` and `scripts/approval-cli.mjs` |
| `STORAGE_PATH` | empty | SQLite file; empty or `:memory:` keeps state in memory |
| `STORAGE_POSTGRES_URL` | unset | Use the PostgreSQL adapter instead of SQLite (same `StoragePort`) |
| `AUDIT_RETENTION_DAYS` / `ANALYTICS_RETENTION_DAYS` | `90` / `365` | Retention |
| `ANALYTICS_DAILY_SNAPSHOT` | `true` | Record daily member/presence snapshots while a scheduler runs |
| `CONFIRMATION_TTL_SECONDS` | `120` | Lifetime of a confirmation token (single use) |
| `AUTOMATION_MAX_SCHEDULE_AHEAD_HOURS` | `720` | How far an announcement may be scheduled |
| `AUTOMATION_POLL_INTERVAL_MS` | `1000` | Scheduler tick (retention runs hourly) |
| `AUTOMATION_ALERT_WEBHOOK_URL` / `AUTOMATION_ALERT_WEBHOOK_SECRET` | unset | HTTPS callback for dead-letter jobs and destructive executions; payloads are HMAC-SHA256 signed |
| `ENABLE_GATEWAY` | `false` | Required for the Gateway worker app |
| `GATEWAY_SHARD_ID` / `GATEWAY_SHARD_COUNT` | unset | Gateway sharding; both must be set together (`0 <= id < count`, 1-16 shards) |
| `GATEWAY_HEALTH_PORT` | unset | Optional `GET /healthz` endpoint for the Gateway worker (connection state, shard, ping, last dispatch, reconnects) |
| `ENABLE_INTENT_MESSAGE_CONTENT` / `ENABLE_INTENT_GUILD_MEMBERS` | `false` | Privileged intents (also enabled in the developer portal; the Gateway worker only uses structural intents) |
| `ENABLE_INTENT_GUILD_PRESENCES` | refused | The server does not use presence data |
| `LOG_LEVEL` / `LOG_FORMAT` | `info` / `json` | Logs go to stderr only |

Unknown values, an empty token, `none` auth on a non-loopback host, static mode without tokens, malformed `MCP_HTTP_PUBLIC_URL`, `MCP_HTTP_PATH` without a leading `/`, invalid allowlist snowflakes and `http://` OIDC issuers on a non-loopback address all stop the process with a list of problems.

## Tools

### Account-level and completion tools (13, on top of the 73 guild tools)

Account-level tools act on the bot account, not on a server, so the guild allowlist does not apply
to them; MCP scopes, the profile ceiling and feature flags still do. Direct-message tools hold
personal data and stay hidden until `DISCORD_ENABLE_DIRECT_MESSAGES=true`, and they also need the
admin profile. Every destructive tool follows the standard confirmation flow.

| Tool | Risk | Profile | Scope |
| --- | --- | --- | --- |
| `discord_get_current_user` | read | read_only | `discord.account.read` |
| `discord_get_user` (any user by ID) | read | read_only | `discord.account.read` |
| `discord_list_dm_channels` | read | admin + DM flag | `discord.dm.read` |
| `discord_create_dm` | write | admin + DM flag | `discord.dm.write` |
| `discord_send_dm_message` | write | admin + DM flag | `discord.dm.write` |
| `discord_leave_guild` | destructive | admin + confirmation | `discord.account.write` |
| `discord_prune_members` | destructive | admin + confirmation + moderation flag | `discord.moderation.kick` |
| `discord_bulk_delete_messages` | destructive | admin + confirmation | `discord.messages.write` |
| `discord_delete_role` | destructive | admin + confirmation | `discord.roles.write` |
| `discord_crosspost_message` | write | community_ops | `discord.messages.write` |
| `discord_follow_announcement_channel` | write | admin | `discord.channels.write` |
| `discord_add_reaction` / `discord_remove_reaction` | write | community_ops | `discord.messages.write` |

Limits the tools enforce before Discord rejects the call: bulk delete takes 2-100 messages that are
at most 14 days old (a Discord API limit); prune uses 1-30 inactive days and by default only removes
members with no roles; crosspost only works in announcement channels and only for messages the bot
itself posted; follow requires Manage Webhooks on the target channel; the reaction tools only ever
touch the bot's own reactions.


Read: `list_guilds`, `get_guild`, `get_guild_metrics`, `get_guild_overview` (composite bootstrap read), `get_audit_log`, `list_channels`, `get_channel`, `list_messages`, `get_message`, `get_member`, `list_members`, `list_roles`, `get_role`, `list_scheduled_events`, `get_activity_summary`, `get_growth_summary`, `list_announcement_jobs`, `list_active_threads`, `list_pinned_messages`.
Community: `send_message`, `edit_message`, `delete_message`, `create_thread`, `pin_message`, `unpin_message`, `create_channel`, `edit_channel`, `delete_channel`, `create_scheduled_event`, `edit_scheduled_event`, `delete_scheduled_event`, `schedule_announcement`, `cancel_announcement_job`, `edit_announcement_job`, `retry_announcement_job`.
Admin: `create_role`, `edit_role`, `assign_role`, `remove_role`, `timeout_member`, `kick_member`, `ban_member`, `unban_member`, `list_bans`, `get_ban`, `prune_preview`, `query_mcp_audit`, `list_webhooks` / `create_webhook` / `delete_webhook` (behind `DISCORD_ENABLE_WEBHOOKS`).
(All names carry the `discord_` prefix.) Every tool returns `{ ok, data | error, confirmation? }` and validates its output against a schema; text read from Discord is returned with an untrusted-content note.

### v0.2.0 additions: dry runs, rich challenges and self-service governance

Six high-impact write tools (`edit_channel`, `edit_role`, `assign_role`, `remove_role`,
`bulk_delete_messages`, `prune_members`) accept `dry_run: true`. A dry run executes the full
authorization chain (scopes, policy, bot identity, Discord permission preflight) and then returns a
computed before/after diff instead of touching Discord; no confirmation token is needed. Confirmation
challenges for the destructive tools are enriched: requested role/permission changes are decoded into
permission names, bulk-delete challenges warn about messages older than Discord's 14-day window
(computed from snowflake timestamps), and prune challenges state the inactivity window and point at
`discord_prune_preview` for an exact count.

`discord_get_guild_overview` bootstraps an agent in one call (guild metadata, channel counts, role
count, next events, 7-day activity counters); `discord_query_mcp_audit` searches the server's own
structural audit trail (admin + `discord.audit.read`); `discord_edit_announcement_job` and
`discord_retry_announcement_job` close the automation loop for pending and dead-letter jobs;
`discord://guilds/{id}/events` and `discord://server/status` (identity, profile ceiling, feature
flags, rate-limit health — no secrets) are new resources. Operators edit stored policy rows with
`node scripts/policy-cli.mjs <db.sqlite> <command>` instead of hand-writing SQL.

### v0.3.0 additions: scheduling maturity, bounded reads and onboarding

- **Recurring announcements:** `discord_schedule_announcement` accepts `recurrence` with `cron`
  (5-field local time, `?` for day-of-month/day-of-week, weekday names supported) or
  `interval_hours`, an IANA `timezone`, and `max_runs` / `ends_at` bounds. Every occurrence
  re-authorizes; after downtime, missed ticks coalesce and the most recent missed occurrence fires
  once on recovery.
- **Event-linked reminders:** pass `event_id` with `offset_minutes` (for example `-1440` for T-24h,
  `-60` for T-1h). Editing a scheduled event reschedules linked pending jobs; cancelling or
  deleting the event cancels them, and the runner re-checks the event before every send.
- **Signed failure alerts:** `AUTOMATION_ALERT_WEBHOOK_URL` plus `AUTOMATION_ALERT_WEBHOOK_SECRET`
  enables HMAC-SHA256 signed POST callbacks (`X-Discord-Mcp-Timestamp` and
  `X-Discord-Mcp-Signature`) on dead-letter jobs and destructive tool execution. HTTPS only, no
  loopback/private IP literals, no message content in payloads.
- **Four bounded read tools:** `discord_get_message_context`,
  `discord_search_channel_history` (hard 500-message REST-paginated cap, no content persistence),
  `discord_list_reactions` and `discord_list_scheduled_event_users`.
- **Token efficiency and DX:** `compact: true` on all list tools, four new prompts
  (`discord_permission_audit`, `discord_triage_incident`, `discord_plan_event`,
  `discord_weekly_digest`), `npx -y @shinzero/discord-mcp init` onboarding wizard, and
  `npm run openapi:check` (also run in CI) validating every REST route against Discord's official
  v10 OpenAPI snapshot.

### v0.4.0 additions: community & safety depth, quotas and tamper-evident audit

- **AutoMod CRUD:** `discord_list_automod_rules`, `discord_create_automod_rule`,
  `discord_edit_automod_rule`, `discord_delete_automod_rule` (keyword/harmful-link/spam/
  mention-spam/preset triggers, block/alert/timeout actions, Manage Guild).
- **Channel overwrites:** `discord_edit_channel_permissions` and the confirmed
  `discord_delete_channel_permission`; the bot cannot grant permissions it does not hold.
- **Community tools:** `discord_edit_member`, `discord_list_archived_threads`,
  `discord_update_thread`, `discord_create_forum_post`, `discord_create_poll` /
  `discord_end_poll` / `discord_get_poll_voters`, `discord_list_invites` /
  `discord_create_invite` / `discord_delete_invite`, `discord_list_emojis`,
  `discord_list_stickers` and opt-in `discord_list_webhooks` (webhook tokens are always stripped).
- **Multi-step playbooks:** `discord_run_playbook` executes 2-5 ordered steps (slowmode, notice,
  thread, pin, topic) as one confirmed action; a failing step triggers a reverse-order rollback and
  the result reports every step plus what was undone. `dry_run: true` previews the plan.
- **Per-principal quotas:** `MCP_QUOTA_WRITES_PER_MINUTE`, `MCP_QUOTA_DESTRUCTIVE_PER_HOUR` and
  `MCP_QUOTA_MESSAGES_PER_MINUTE` cap runaway agent loops before any Discord call; denials are
  audited with `QUOTA_EXCEEDED`.
- **Queue approvals:** `CONFIRMATION_MODE=queue` turns destructive calls into pending approvals
  (`CONFIRMATION_QUEUED`) managed through `GET/POST /admin/approvals` (bearer auth) or
  `scripts/approval-cli.mjs`; the original caller replays the call with the approval id.
- **Tamper-evident audit:** audit rows are SHA-256 hash-chained (`prev_hash` -> `row_hash`);
  `scripts/audit-verify.mjs` proves the chain and `scripts/audit-export.mjs` exports filtered
  rows as JSONL or CSV.
- **Scale:** optional PostgreSQL storage adapter (`STORAGE_POSTGRES_URL`, `pg`), Gateway sharding
  (`GATEWAY_SHARD_ID` / `GATEWAY_SHARD_COUNT`) and an activity-summary spike detector
  (`anomalies` in `discord_get_activity_summary`). `MCP_SANITIZE_UNTRUSTED_TEXT=true` strips
  zero-width/bidi characters from Discord-authored text.

### v0.5.0 additions: webhook management, gateway telemetry and operator tooling

- **Webhook management:** `discord_create_webhook` and the confirmed
  `discord_delete_webhook` join opt-in `discord_list_webhooks` behind
  `DISCORD_ENABLE_WEBHOOKS=true` (admin profile, `discord.webhooks.write`). Webhook
  `token` **and** the token-bearing `url` are always stripped from tool output and audit rows.
- **Expanded gateway telemetry:** the Gateway worker now counts member joins/leaves (when the
  members intent is enabled), ban/unban, thread create/delete and Nitro boost changes as
  structural events. `discord_get_activity_summary` returns the new
  `member_events`, `ban_events`, `thread_events` and `boost_changes` series.
- **Gateway health endpoint:** set `GATEWAY_HEALTH_PORT` on the gateway worker to expose
  `GET /healthz` with connection state, shard identity, heartbeat ping, last dispatch
  timestamp and reconnect count — no secrets, no payloads.
- **Operator tooling:** `scripts/analytics-export.mjs` exports stored analytics points as JSON
  metric series or CSV rows for a guild and date range; `scripts/smoke-live.mjs` runs an
  explicit, read-only smoke check against the live Discord API (bot identity, allowlist
  reachability, latency and rate-limit headers — never invoked by tests or CI).
- **Query ergonomics:** `discord_list_announcement_jobs` accepts an optional `channel_id`
  filter on top of the existing `status` filter.

## Client compatibility

The server speaks stdio and the MCP Streamable HTTP transport (spec 2026-07-28) through the
official TypeScript SDK, which negotiates a mutually compatible protocol version with older clients, so it works with current clients: Claude Desktop and Claude Code over
stdio, and Claude for the web, Cursor, VS Code or any MCP 2025-06-18+ HTTP client over Streamable
HTTP. Clients that only speak the removed HTTP+SSE transport are not supported; they need an
upgrade, not a server change.

Beyond the wire protocol, for agent and client compatibility:

- the `initialize` result carries `instructions` that explain the envelope format, the gate order
  and the confirmation flow, so an LLM that never read this README still behaves correctly;
- every tool has a `title`, a `description`, an `inputSchema`, an `outputSchema` and MCP annotations
  (`readOnlyHint`, `destructiveHint`, `idempotentHint`), so clients can sort and warn without
  calling anything;
- every result is JSON with `structuredContent` (the envelope: `ok`, then `data` or `error` with a
  stable code and a readable message), and tool failures are `isError` results rather than protocol
  errors, so agents can read them and recover;
- `tools/list` is deterministic (sorted by name): 86 tools total, 27 visible at the default
  `read_only` profile, and clients can page the list;
- prompts expose argument metadata, and resources are standard `discord://` templates.

## Verification

This delivery was checked on Linux with Node v26.15.1 (engine floor: Node 22.18). `npm run check` is green in all four stages: the TypeScript compiler reports 0 errors, eslint reports 0 problems, Prettier finds no differences, and vitest passes 299 of 299 tests across 37 files (about 74% statement coverage), including the security, protocol, retention, tools/list, shutdown and v0.2.0/v0.3.0/v0.4.0/v0.5.0 milestone suites. `npm run build` bundles all three apps with esbuild, and both transports answer smoke requests: stdio and HTTP both return `instructions` and list tools (27 at the default `read_only` profile), and HTTP serves `GET /healthz`, returns `401` for a wrong bearer token and completes `initialize` and `tools/list` with a static token. The `discord-mcp` bin launcher was exercised over stdio the same way, and `scripts/policy-cli.mjs` was driven against a throwaway SQLite database (set, get, list, delete, invalid-input paths), `discord-mcp init` was exercised non-interactively, `scripts/analytics-export.mjs` was exercised against a seeded SQLite database (JSON and CSV paths), `scripts/smoke-live.mjs` was exercised in its refusal and help modes, and `scripts/check-openapi.mjs` validated all REST routes against Discord's official OpenAPI v10 snapshot. No request was sent to the live Discord API by tests or CI: the REST client is tested against a mock `fetch` and the executor against a fake REST port, so real rate limiting, permissions and intents are covered only as far as the documented behaviour goes (the opt-in `scripts/smoke-live.mjs` is the one supported path to real API checks).

Run `npm run check`. Individually: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`; `npm run build` and `npm run test:coverage` are separate. After building, `node apps/mcp-http/dist/index.js --run-due-jobs` applies pending migrations and processes due announcements once. `npm run storage:migrate` migrates a SQLite file without starting a server.

## Scope limits

No live Discord call is made by the test-suite (a fake REST port and a mock `fetch` stand in for Discord). The Gateway worker needs the privileged intents enabled in the developer portal. Analytics are daily aggregates stored locally; nothing leaves the host except requests to the Discord API.
