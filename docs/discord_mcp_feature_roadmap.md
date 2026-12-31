# `20Youssef10/discord-mcp` Feature Brainstorm & Enhancement Plan

**Repository:** `20Youssef10/discord-mcp` (`fb8c8d3`, `v0.1.0`)  
**Current Baseline:** 50 MCP tools · 4 prompts · 1 static + 5 template resources · 3 apps (`mcp-stdio`, `mcp-http`, `discord-gateway`) · 205 passing tests across 33 files  
**Date:** 2026-12-31

## Guiding Design Principles

Every proposed feature respects the architecture already documented in `docs/decisions.md` and `README.md`:

- **No raw proxy tool (Decision #7):** Every new Discord route is exposed as a typed, Zod-validated tool with explicit scopes and profile ceilings.
- **Executor-enforced security (Decision #3):** New tools pass through `ToolExecutor.execute` (parse, guild resolution, policy, confirmation, bot identity, permission preflight, handler, output validation, audit, analytics).
- **Fail-closed defaults (Decision #4):** Powerful or personal-data capabilities ship behind explicit feature flags and `read_only` / `community_ops` / `admin` ceilings.
- **Zero message content persistence (Decisions #8 & #10):** Audit trails, analytics, and Gateway workers never store message bodies, embeds, or tokens.
- **Platform neutrality (Decision #1):** New adapters remain optional and plug into existing `packages/contracts/src/ports.ts` interfaces so stdio + in-memory/SQLite still works with zero external services.

## 1. Discord API v10 Tool Expansion

The current 50-tool catalog covers core guilds, channels, messages, members, roles, moderation, scheduled events, DMs, and bot account actions. The highest-value missing Discord v10 domains are grouped below.

### 1.1 Moderation, Safety & AutoMod

| Proposed Tool | Risk | Profile | Scope | Purpose & Notes |
| --- | --- | --- | --- | --- |
| `discord_list_bans` / `discord_get_ban` | read | `admin` | `discord.moderation.read` | Inspect existing bans and reasons (`ban_member`/`unban_member` exist today, but there is no read path). |
| `discord_list_automod_rules` | read | `read_only` | `discord.automod.read` | Read guild Auto Moderation rules for safety reviews and incident triage. |
| `discord_create_automod_rule` / `discord_edit_automod_rule` | write | `admin` | `discord.automod.write` | Configure keyword, spam, mention-spam, and preset filters natively on Discord without storing message content. |
| `discord_delete_automod_rule` | destructive | `admin` + confirm | `discord.automod.write` | Remove an AutoMod rule behind the standard confirmation flow. |
| `discord_prune_preview` | read | `admin` + mod flag | `discord.moderation.read` | Wraps `GET /guilds/{id}/prune` to return exact affected-member count before running `discord_prune_members`. |
| `discord_edit_member` | write | `admin` | `discord.members.write` | Update nickname, voice mute/deafen, or move voice channel (currently only role assignment and timeouts exist). |

### 1.2 Threads, Forums & Message Context

| Proposed Tool | Risk | Profile | Scope | Purpose & Notes |
| --- | --- | --- | --- | --- |
| `discord_list_active_threads` | read | `read_only` | `discord.channels.read` | List active threads across a guild to surface live discussions. |
| `discord_list_archived_threads` | read | `read_only` | `discord.channels.read` | Inspect public/private archived threads in a channel with cursor pagination. |
| `discord_update_thread` | write | `community_ops` | `discord.channels.write` | Archive, unarchive, lock, unlock, rename, or adjust slowmode/auto-archive duration on a thread. |
| `discord_create_forum_post` | write | `community_ops` | `discord.messages.write` | Create a starter post in a forum/media channel with `applied_tags` support. |
| `discord_list_pinned_messages` / `discord_unpin_message` | read / write | `read_only` / `community_ops` | `discord.messages.read` / `write` | Completes `pin_message` with full pin lifecycle management. |
| `discord_list_reactions` | read | `read_only` | `discord.messages.read` | Return users who reacted with a given emoji (useful for quick RSVP or feedback tallies). |
| `discord_get_message_context` | read | `read_only` | `discord.messages.read` | Composite read fetching N messages before and after a target message ID in one call, reducing agent roundtrips. |
| `discord_search_channel_history` | read | `read_only` | `discord.messages.read` | Bounded local scan over `list_messages` pages (query substring, author, has-attachment, date range) since Discord does not expose guild-wide search to standard bots. |

### 1.3 Channel Overwrites, Webhooks & Invites

| Proposed Tool | Risk | Profile | Scope | Purpose & Notes |
| --- | --- | --- | --- | --- |
| `discord_edit_channel_permissions` | write | `admin` | `discord.channels.write` | Set role/member allow/deny permission overwrites (lets agents apply recommendations from `discord_review_channel_setup`). |
| `discord_delete_channel_permission` | destructive | `admin` + confirm | `discord.channels.write` | Remove a permission overwrite from a channel or category. |
| `discord_list_webhooks` | read | `admin` | `discord.webhooks.read` | Audit channel/guild webhooks; **always mask or strip webhook `token`** in tool output and audit rows. |
| `discord_create_webhook` / `discord_delete_webhook` | write / destructive | `admin` | `discord.webhooks.write` | Manage integration webhooks (opt-in behind `DISCORD_ENABLE_WEBHOOKS=false`). |
| `discord_list_invites` / `discord_create_invite` / `discord_delete_invite` | read / write / destructive | `community_ops` / `admin` | `discord.invites.read` / `write` | Audit invite sprawl, create expiring single-use/event invites, and revoke leaked links. |

### 1.4 Polls, Event RSVPs & Community Assets

| Proposed Tool | Risk | Profile | Scope | Purpose & Notes |
| --- | --- | --- | --- | --- |
| `discord_create_poll` / `discord_end_poll` / `discord_get_poll_voters` | write / read | `community_ops` / `read_only` | `discord.messages.write` / `read` | Native Discord Polls for community feedback without ad-hoc reaction parsing. |
| `discord_list_scheduled_event_users` | read | `read_only` | `discord.events.read` | View members who marked themselves interested in a scheduled event. |
| `discord_list_emojis` / `discord_list_stickers` | read | `read_only` | `discord.guilds.read` | Discover custom guild emojis and stickers so agents reference valid IDs in messages and reactions. |

## 2. Agent & MCP Ergonomics Enhancements

Improvements focused on making `discord-mcp` dramatically more reliable and token-efficient for LLM clients (Claude Desktop, Claude Code, Cursor, VS Code):

- **Composite `discord_get_guild_overview` tool:** Returns guild metadata, category/channel tree summary, role count, active scheduled events, and 7-day activity counters in a single call instead of 5 sequential calls.
- **Dry-run preview mode (`dry_run: true`):** Add optional `dry_run` support to high-impact mutations (`edit_channel`, `edit_role`, `assign_role`, `remove_role`, `bulk_delete_messages`, `prune_members`). Returns a structured before/after diff and impacted resource list without mutating Discord or consuming a confirmation token.
- **Enriched confirmation challenges:** Include human-readable diffs in the `confirmation` payload (for example, `old_name -> new_name`, permission bit names added/removed, message age warning for `bulk_delete_messages`) so models and users approve exact changes rather than raw snowflakes.
- **Field projection & compact output modes:** Add optional `compact: true` on `list_members`, `list_channels`, and `list_messages` to strip verbose metadata and stay within tight LLM context budgets on large servers.
- **Additional MCP resources (`packages/core/src/resources.ts`):**
  - `discord://guilds/{id}/events` — upcoming scheduled events.
  - `discord://guilds/{id}/threads/active` — live threads snapshot.
  - `discord://guilds/{id}/automod` — active AutoMod rule summary.
  - `discord://guilds/{id}/audit-summary` — recent guild audit log digest.
  - `discord://server/status` — bot identity, active profile ceiling, enabled feature flags, and rate-limit bucket health (no secrets).
- **Additional MCP prompts (`PROMPT_DEFINITIONS`):**
  - `discord_permission_audit` — inspects roles and overwrites for risky flags (`ADMINISTRATOR`, `MANAGE_GUILD`, `MENTION_EVERYONE`, overly permissive `@everyone`).
  - `discord_triage_incident` — guides raid/spam triage across audit logs, bans, AutoMod rules, and slowmode changes without acting prematurely.
  - `discord_plan_event` — drafts event metadata, announcement copy, and scheduled reminder cadence.
  - `discord_weekly_digest` — synthesises 7-day growth, activity, scheduled jobs, and upcoming events.

## 3. Automation & Scheduling Upgrades (`packages/automation`)

Today `packages/automation` supports single-shot scheduled announcements (`run_at`) with idempotency keys and execution-time re-authorization (Decision #21).

- **Recurring schedules:** Add optional `recurrence` (`cron` or `interval_hours`, IANA timezone, and `max_runs` / `ends_at` bounds) to `discord_schedule_announcement`. Keep the execution-time policy re-check on every run so revoked scopes immediately halt future posts.
- **Event-linked announcements:** Allow optional `event_id` binding with relative offsets (for example, `T-24h` and `T-1h` before a Discord Scheduled Event). Sync cancellations automatically if the event is deleted or rescheduled.
- **Full job lifecycle tooling:**
  - `discord_edit_announcement_job` — update content, embeds, or `run_at` on a pending job without cancel-and-recreate.
  - `discord_retry_announcement_job` — manually requeue a permanently failed (dead-letter) job after fixing permissions or configuration.
  - Status/channel filtering on `discord_list_announcement_jobs` (currently limited to listing jobs without rich DLQ views).
- **Multi-step community playbooks:** Declarative, atomic-feeling workflows (for example, "enable slowmode on channel -> post maintenance notice -> create follow-up thread") gated by a single bound confirmation challenge with clear rollback instructions if step N fails.
- **Outbound failure webhooks:** Optional HMAC-signed POST callback (`AUTOMATION_ALERT_WEBHOOK_URL`) when a scheduled job hits `MAX_ATTEMPTS` and fails permanently, or when a destructive action is executed.

## 4. Security, Policy & Governance Hardening

Building directly on the existing fail-closed security model:

- **Per-principal action quotas (rate limits inside `packages/policy`):** Protect against runaway agent loops even when Discord's global rate limits allow more traffic (for example, max N bans, kicks, channel deletes, or messages per caller per sliding window).
- **Async human-in-the-loop approval mode:** In addition to inline single-use confirmation tokens (TTL 120s), add an opt-in `CONFIRMATION_MODE=queue` mode for team HTTP deployments. Destructive calls enqueue a pending approval record approved by an operator via CLI, protected HTTP admin endpoint, or a dedicated Discord `#mcp-approvals` channel.
- **Tamper-evident audit chain & query tool:**
  - Add SHA-256 hash chaining (`prev_hash` -> `row_hash`) to SQLite audit entries so unexpected edits/truncations are detectable.
  - Expose `discord_query_mcp_audit` (gated by `admin` + `discord.audit.read`) so operators can ask *"what tools did the agent run today?"* without opening SQLite directly.
  - Add `scripts/audit-export.mjs` to export filtered MCP audit logs as JSONL or CSV.
- **Local guild policy CLI (`scripts/policy-cli.mjs`):** Provide a clean operator CLI for viewing and editing stored `guild_config` rows (per-guild profile cap, allowed channels, enabled toggle) and principal policy overrides without hand-writing SQL.
- **Prompt-injection hygiene helpers:** Optional sanitizer normalizing zero-width characters and bidirectional override characters (`\u202E`, etc.) in untrusted Discord text fields (`username`, `topic`, `audit_reason`, message snippets), while keeping original content untouched for exact ID/hash logic.

## 5. Analytics, Gateway & Storage Scalability

- **Expanded structural Gateway telemetry (`packages/discord-gateway`):** Keep message content off; optionally count `GUILD_MEMBER_ADD`/`REMOVE` deltas (when `ENABLE_INTENT_GUILD_MEMBERS=true`), `GUILD_BAN_ADD`/`REMOVE`, thread create/delete events, and Nitro boost tier/count changes.
- **Anomaly detection in analytics:** Add a lightweight spike detector in `packages/analytics` comparing today's counters (`api_errors`, `rate_limited`, `messages_sent`, bans/joins when enabled) against a rolling 7/14-day baseline, surfacing anomalies directly in `discord_get_activity_summary`.
- **Sharding support & Gateway health endpoint:** Add `GATEWAY_SHARD_ID` / `GATEWAY_SHARD_COUNT` config plus `/healthz` fields for Gateway connection status, WebSocket ping latency, last dispatch timestamp, and reconnect count.
- **Pluggable Postgres / LibSQL storage adapter:** Because `packages/contracts/src/ports.ts` already isolates `AuditStore`, `AnalyticsStore`, `AutomationJobStore`, `ApprovalStore`, and `GuildConfigStore`, adding an optional `packages/storage-postgres` (or LibSQL) adapter unlocks true multi-replica HTTP deployments matching Decision #2's stateless transport.
- **Analytics export:** Add CSV/JSON export support (CLI or tool output) for `activity_summary` and `growth_summary` date ranges.

## 6. Distribution, Testing & Developer Experience

- **npm package publication & MCP Registry manifest:** Add `bin` entry points and a `server.json` manifest so users can run `npx -y @20youssef10/discord-mcp` without cloning, building, and wiring absolute paths manually.
- **Interactive onboarding wizard (`discord-mcp init`):** Validates `DISCORD_BOT_TOKEN`, lists guilds the bot belongs to so the user picks `DISCORD_ALLOWED_GUILD_IDS`, selects a profile ceiling, and prints ready-to-paste JSON configs for Claude Desktop, Claude Code, Cursor, and VS Code.
- **Discord OpenAPI contract validation in CI:** Add a CI test validating `packages/discord-rest` request paths, HTTP methods, and payload keys against Discord's official OpenAPI spec (prevents v10 API drift such as wrong HTTP methods or removed body fields).
- **Production `docker-compose.yml` template:** Ship a ready-to-use Compose setup combining `mcp-http`, `discord-gateway`, shared SQLite volume, and optional Caddy TLS/CORS proxy snippet.
- **Opt-in live read-only smoke test (`scripts/smoke-live.mjs`):** Run safe read-only checks against a real sandbox guild when explicitly invoked with a token, verifying bot identity, permission calculation, rate-limit headers, and latency.

## Prioritised Implementation Roadmap

| Phase | Horizon | Focus Areas | Key Deliverables | Effort | Impact |
| --- | --- | --- | --- | --- | --- |
| **Phase 1: Core Ergonomics & Quick Wins** | Short-term (1–2 weeks) | High-value read/write gaps & agent UX | `discord_get_guild_overview`, `discord_list_bans`/`get_ban`, `discord_list_active_threads`, `discord_list_pinned_messages`/`unpin_message`, `discord_prune_preview`, `discord_list_scheduled_event_users`, `discord_query_mcp_audit`, enriched confirmation diffs, `discord://guilds/{id}/events` & `discord://server/status` | Low–Medium | Very High |
| **Phase 2: Ops, Automation & DX** | Medium-term (3–4 weeks) | Scheduling maturity & easy adoption | Recurring announcements (`cron`/interval + timezone), `discord_edit_announcement_job`, `discord_retry_announcement_job`, `scripts/policy-cli.mjs`, `discord-mcp init` wizard, `npx` packaging + `server.json`, `docker-compose.yml`, OpenAPI contract tests | Medium | High |
| **Phase 3: Advanced Community & Safety** | Medium-term (4–6 weeks) | Deep moderation & governance | AutoMod CRUD tools, channel permission overwrites CRUD, `discord_edit_member`, polls, forum posts, invites, opt-in webhooks (token-redacted), per-principal action quotas, prompt-injection char normalization, 4 new prompts | Medium–High | High |
| **Phase 4: Enterprise Scale & Multi-Replica** | Longer-term (6–10 weeks) | Distributed HTTP & async approvals | Async human approval queue (`CONFIRMATION_MODE=queue`), hash-chained audit logs, Postgres/LibSQL storage adapter, Gateway sharding + expanded structural metrics, anomaly detection, outbound alert webhooks | High | Medium–High |

## Recommended First Milestone (`v0.2.0`)

To deliver immediate impact with minimal surface-area risk, target a focused `v0.2.0` release:

1. `discord_get_guild_overview` (single-call context bootstrapper for agents).
2. `discord_list_bans` / `discord_get_ban` and `discord_prune_preview` (closing moderation read gaps).
3. `discord_list_active_threads`, `discord_list_pinned_messages`, and `discord_unpin_message` (completing thread/pin ergonomics).
4. `discord_edit_announcement_job` and `discord_retry_announcement_job` (closing the automation DLQ loop).
5. `discord_query_mcp_audit` + `scripts/policy-cli.mjs` (self-service governance without manual SQLite access).
6. Enriched diff previews in confirmation challenges + `dry_run: true` on high-impact write tools.
7. `npx` binary packaging + `server.json` MCP Registry metadata + `docker-compose.yml`.

## Open Design Questions to Settle Before Coding

- **Storage backend priority:** Stay SQLite-first with LibSQL/Turso, or go straight to a `pg`-based PostgreSQL adapter for Phase 4?
- **Async approval UX:** Should `CONFIRMATION_MODE=queue` expose approvals via an HTTP admin API + CLI first, or also ship a Discord interactive button handler inside `apps/discord-gateway`?
- **Recurring job drift:** If the process is down during multiple scheduled ticks of a recurring announcement, should it fire once on recovery (coalesce) or skip missed occurrences?
- **Search scope:** Confirm whether `discord_search_channel_history` should stay strictly REST-paginated (for example, capped at 500 messages per call) to honour zero message-content persistence.
