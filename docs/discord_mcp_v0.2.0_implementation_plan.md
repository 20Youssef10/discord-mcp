# `discord-mcp` v0.2.0 Implementation Plan

**Source:** `docs/discord_mcp_feature_roadmap.md` (brainstorm, 2026-12-31)
**Target:** the roadmap's *Recommended First Milestone (`v0.2.0`)*, fully implemented.
**Baseline:** `fb8c8d3` — 50 tools, 4 prompts, 1 static + 5 template resources, 205 tests / 33 files.

## Decisions on the open design questions

All four open questions are decidable from the roadmap's own principles (fail-closed defaults,
platform neutrality, zero message-content persistence). None of them block the v0.2.0 milestone,
but they are settled now so later phases cannot contradict them.

1. **Storage backend priority** — *Stay SQLite-first.* v0.2.0 keeps `node:sqlite` with zero external
   services (Decision #2). A Postgres/LibSQL adapter stays Phase 4: the `StoragePort` seam already
   isolates every store, and no v0.2.0 feature needs a server database. Adding a second adapter now
   would double the migration and test surface for no milestone value.
2. **Async approval UX** — *HTTP admin API + CLI first, no Discord interactive buttons in the
   initial `CONFIRMATION_MODE=queue`.* Buttons require Gateway interaction plumbing plus signature
   verification inside `apps/discord-gateway`; the HTTP + CLI pair covers the team-deployment use
   case with far less attack surface. This is Phase 4 work and is only decided, not built, here.
3. **Recurring job drift** — *Coalesce: fire once on recovery.* If the process is down across
   several scheduled ticks of a (future) recurring announcement, the most recent missed occurrence
   fires once on recovery; earlier occurrences are skipped. A missed announcement is worse than a
   late one, and firing once per missed tick would spam. Recorded for Phase 2.
4. **Search scope** — *Strictly REST-paginated, hard-capped.* `discord_search_channel_history`
   (post-v0.2.0) will walk `GET /channels/{id}/messages` pages only, with a hard per-call ceiling of
   500 messages, so no call can be tuned into an unbounded scan and no message content is ever
   persisted. Recorded so a future implementation cannot drift.

## Scope

| # | Roadmap item | Where |
| --- | --- | --- |
| 1 | `discord_get_guild_overview` composite read | `catalog/guilds.ts`, `handlers-read.ts` |
| 2 | `discord_list_bans`, `discord_get_ban`, `discord_prune_preview` | `catalog/moderation.ts`, new REST endpoints |
| 3 | `discord_list_active_threads`, `discord_list_pinned_messages`, `discord_unpin_message` | `catalog/channels.ts`, `catalog/messages.ts` |
| 4 | `discord_edit_announcement_job`, `discord_retry_announcement_job` | `catalog/automation.ts`, `AutomationService` |
| 5 | `discord_query_mcp_audit` + `scripts/policy-cli.mjs` | new catalog module, new script |
| 6 | Enriched confirmation diffs + `dry_run: true` on high-impact writes | `core/challenge.ts`, executor, 6 tools |
| 7 | `npx` packaging + `server.json` + `docker-compose.yml` | root `package.json`, `bin/`, new files |
| + | `discord://guilds/{id}/events` and `discord://server/status` resources | `core/resources.ts`, `mcp/server.ts` |

New MCP scopes: `discord.moderation.read` (bans/prune reads). `discord.audit.read` already exists.
New tool count: **60**. New resources: 2 static + 6 templates. Version: 0.1.0 → **0.2.0**.
The publishable npm package is **`@shinzero/discord-mcp`** (npm user `@shinzero`); the GitHub
repository remains `20Youssef10/discord-mcp`, so the MCP Registry `name` stays
`io.github.20youssef10/discord-mcp` (registry namespaces verify against the repository owner).

## Design contracts

### New tools

| Tool | Risk | Profile | Scopes | Flag | Confirm |
| --- | --- | --- | --- | --- | --- |
| `discord_get_guild_overview` | read | `read_only` | `guilds.read` + `channels.read` (AND) | — | no |
| `discord_list_bans` | read | `admin` | `moderation.read` | `moderation` | no |
| `discord_get_ban` | read | `admin` | `moderation.read` | `moderation` | no |
| `discord_prune_preview` | read | `admin` | `moderation.read` | `moderation` | no |
| `discord_list_active_threads` | read | `read_only` | `channels.read` | — | no |
| `discord_list_pinned_messages` | read | `read_only` | `messages.read` | `messageContent` | no |
| `discord_unpin_message` | write | `community_ops` | `messages.write` | — | no |
| `discord_edit_announcement_job` | write | `community_ops` | `automation.write` | — | no |
| `discord_retry_announcement_job` | write | `community_ops` | `automation.write` | — | no |
| `discord_query_mcp_audit` | read | `admin` | `audit.read` | — | no |

`discord_query_mcp_audit` returns only structural audit fields (time, principal, tool, guild,
decision, result, status, correlation id, sanitized metadata). It never returns message content —
the audit rows themselves are content-free by construction.

### REST port additions (verified against the official v10 docs)

| Method | Route | Notes |
| --- | --- | --- |
| `listGuildBans(guildId, {limit?, before?, after?})` | `GET /guilds/{id}/bans` | limit ≤ 1000, ascending by user id |
| `getGuildBan(guildId, userId)` | `GET /guilds/{id}/bans/{userId}` | 404 → `NOT_FOUND` when not banned |
| `countGuildPrune(guildId, {days, includeRoles?})` | `GET /guilds/{id}/prune` | returns `{ pruned }`; needs Manage Guild + Kick Members |
| `listActiveGuildThreads(guildId)` | `GET /guilds/{id}/threads/active` | `{ threads, members }` |
| `listPinnedMessages(channelId, {limit?, before?})` | `GET /channels/{id}/messages/pins` | paginated: `{ items: [{message, pinned_at}], has_more }`, limit ≤ 50, `before` is a pinned-at timestamp |
| `unpinMessage(channelId, messageId)` | `DELETE /channels/{id}/messages/pins/{messageId}` | 204 |
| `getRateLimitHealth()` | none (local limiter state) | bucket counts + global flag for `discord://server/status` |

Permission preflight: ban reads → `BAN_MEMBERS`; prune preview → `KICK_MEMBERS`;
active threads → guild `VIEW_CHANNEL`; pinned reads → channel `VIEW_CHANNEL` +
`READ_MESSAGE_HISTORY`; unpin → channel `VIEW_CHANNEL`, `READ_MESSAGE_HISTORY`, `PIN_MESSAGES`.
`discord_list_pinned_messages` / `discord_unpin_message` are channel-addressed and join
`CHANNEL_ONLY_TOOLS` for guild resolution.

### Dry run

`dry_run: boolean` (optional, default off) is added to `discord_edit_channel`, `discord_edit_role`,
`discord_assign_role`, `discord_remove_role`, `discord_bulk_delete_messages`,
`discord_prune_members`. Semantics, enforced in the executor:

1. Policy, scopes, profile, flags and the **full Discord permission preflight** still run — a dry
   run proves the bot *can* perform the action.
2. The confirmation gate is skipped: a dry run mutates nothing and consumes no token.
3. Handlers return a structured before/after diff (`changes`, plus per-tool summary fields) without
   calling the mutating REST method; the audit row is recorded with `metadata.dry_run = true`.
4. Tools without `dry_run` in their input schema cannot pass it (schemas strip unknown keys), so the
   executor's `args.dry_run === true` check only fires for the six opted-in tools.

### Enriched confirmation challenges

`ConfirmationChallengeSchema` gains optional `changes: {field, after}[]` and `warnings: string[]`.
A pure helper (`core/challenge.ts`) decodes the *arguments only* — no extra Discord reads, so the
challenge stays deterministic and rate-limit free:

- `discord_edit_role` / `discord_edit_channel`: requested fields decoded, permission bitfields
  rendered as permission names.
- `discord_bulk_delete_messages`: deletion count plus a computed warning listing messages whose
  snowflake timestamp is older than 14 days (Discord rejects the whole request for those).
- `discord_prune_members`: inactivity window and role scoping.
- `discord_ban_member` / `discord_timeout_member` / `discord_kick_member`: target, duration and
  message-deletion window.
- `discord_delete_channel` (uses the already-resolved channel), `discord_delete_role`,
  `discord_leave_guild`: irreversibility warnings.

Dry runs carry the full before/after diff (they may read current state); challenges carry the
argument-only summary. The two are complementary, not duplicates.

### Automation service

- `editJob(jobId, {channelId?, runAt?, payload?}, caller)`: only `pending`, only the creator or a
  wildcard caller; re-validates `run_at` (future, ≤ max ahead) exactly like scheduling; atomic
  via `store.update(job, {ifStatus: 'pending'})`; edited channel is re-checked by the executor's
  policy + channel-ownership path before the handler runs.
- `retryJob(jobId, caller, runAt?)`: only `failed` (dead-letter) jobs; resets `attemptCount` to 0,
  keeps `lastErrorCode` visible, sets `run_at` to the argument or `now + 60s`; atomic via
  `{ifStatus: 'failed'}`.

### Resources

- `discord://guilds/{id}/events` — scheduled + active events sorted by start time (≤ 25), gated by
  the `discord_list_scheduled_events` spec.
- `discord://server/status` — bot identity, deployment profile ceiling, feature flags, guild/channel
  allowlist state and REST rate-limit health; no secrets. Gated by `discord_get_current_user`
  (`discord.account.read`), which every default credential holds.
- `ResourceDeps` gains `profile` and `flags` (wired from `config.defaultProfile` / container flags).

### Packaging

- Root package becomes the publishable `@shinzero/discord-mcp` (0.2.0, `private: false`) with
  `bin.discord-mcp` → `bin/discord-mcp.js` (runs the fully bundled `apps/mcp-stdio/dist/index.js`),
  `files` limited to `bin`, the three app bundles, `server.json` and docs. Workspace package names
  are unchanged, so internal imports are untouched.
- `server.json` follows the MCP Registry schema `2025-12-11`
  (`name: io.github.20youssef10/discord-mcp`, npm package `@shinzero/discord-mcp`, stdio
  transport), version-synced with the package.
- `docker-compose.yml`: `mcp-http` + `discord-gateway` + shared SQLite volume + healthchecks,
  Caddy TLS snippet included as a commented block.
- `scripts/policy-cli.mjs`: zero-dependency operator CLI over the SQLite store — list/get/set guild
  configs and principal policy overrides, reusing the storage package directly (same pattern as
  `scripts/migrate.mjs`).

## Test plan

- New `tests/v02-milestone.test.ts`: handler behaviour for all 10 tools (success, denial and
  preflight paths), dry-run on all six tools (asserts the mutating REST method is *not* called and
  the diff is correct), enriched challenge contents, automation edit/retry guards (ownership,
  status, revalidation), the two new resources, `server.json`/version sync.
- `scripts/policy-cli.mjs` exercised against a temp SQLite DB (list → set → verify → reset).
- Existing suites updated: `tools-list.test.ts` read-only count 15 → 18 and the narrow-scope list
  grows to include `discord_get_guild_overview`; `catalog.test.ts` integrity runs automatically.
- REST client request-shape tests for the six new endpoints.
- Full gate: `npm run check` (typecheck, eslint, prettier, vitest) + build + clean, then CI on four
  runners.

## Docs

README (counts, new capabilities, npx/compose/CLI usage), `docs/decisions.md` (the four decisions
plus dry-run/challenge semantics), `docs/plan-and-architecture.md`, `docs/runbook.md` (policy CLI,
compose), `.env.example` unchanged (no new environment variables).
