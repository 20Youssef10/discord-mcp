# `20Youssef10/discord-mcp` Comprehensive Codebase Audit Report

**Repository:** `https://github.com/20Youssef10/discord-mcp`  
**Revision Audited:** `main` @ `1e263fd`  
**Audit Date:** 2026-12-31  
**Toolchain:** Node `v26.15.1` (system `/usr/bin/node` is `v18.20.4`; repo requires `>=22.13.0`), `vitest 5.1.1`, `esbuild 0.28.2`, `eslint 10.15.0`, `prettier`, `tsc`  
**Codebase Size:** 54 non-test `.ts` files (10,268 LOC) · 29 `*.test.ts` files (3,381 LOC) · 50 registered MCP tools · 6 MCP resources (1 static + 5 templates)

---

## Executive Summary

`discord-mcp` is a cleanly architected TypeScript monorepo implementing a policy-enforced Discord MCP server (`mcp-stdio`, `mcp-http`, and `discord-gateway` worker) with strong foundational security design: strict TypeScript settings, parameterized SQLite queries, `timingSafeEqual` SHA-256 static token checks, `UNTRUSTED CONTENT` boundaries, Host/Origin validation, fixed Discord API v10 base URL with `redirect: 'error'`, fail-closed non-loopback auth checks, and 100% passing `typecheck`, `lint`, `format:check`, `build`, and `vitest` (139/139 tests across 29 files).

However, this full-repo scan and live execution uncovered **1 Critical defect**, **12 High-severity issues**, and **76 Medium/Low/Info findings** across Discord API correctness, security/policy logic, Docker packaging, scripts, workspace manifests, docs drift, and test coverage:

- **Broken Docker build (`CI-01`, Critical):** `Dockerfile:4-8` never copies `scripts/` before running `npm run build` (`node scripts/build.mjs`), so `docker build` fails unconditionally.
- **Broken Discord REST calls (`REST-01`, `REST-02`, High):** `followChannel` sends the wrong HTTP method/path (`PUT /channels/{src}/followers/{dst}` with no body instead of `POST /channels/{src}/followers` with `{ webhook_channel_id }`), and `banMember` sends `reason` in the JSON body (removed in v10) instead of `X-Audit-Log-Reason`.
- **Thread-type & privacy bug (`CONTRACTS-01`, `CORE-01`, High):** `createThread` maps `type: 'private'` to `11` (**public thread**!) and `type: 'public'` to `10` (announcement thread!) instead of `12` / `11` because `DiscordRestPort.createThread` omits `12`.
- **Policy, permission & mention bypasses (`POLICY-01`, `CORE-02`, `CORE-03`, `CORE-04`, `CFG-01`, High):** `checkMentions` ignores `embed.fields`; `banMember` breaks on non-members and ignores `context.isOwner`; `pinMessage` skips `PIN_MESSAGES` on own messages; single-use confirmation tokens are burned before permission preflight; invalid snowflakes in `DISCORD_ALLOWED_CHANNEL_IDS` are silently dropped (**fails open** to all channels!).
- **Live-proven script bug (`SCR-01`, High):** `npm run clean` prints `clean done`, exits `0`, and leaves all 3 `apps/*/dist` directories untouched on disk.
- **Severe handler test gap (`TEST-01`, High):** While all 139 tests pass, **28 of 50 tools** are never exercised by name in tests (`handlers-read.ts` = **5.76%** stmt coverage; `handlers-write.ts` = **12.4%** stmt coverage).

### Findings Breakdown by Severity

| Severity | Apps / MCP / Runtime / Discord | Core / Policy / Contracts / Storage / Ops | Docs / CI / Scripts / Configs / Tests | Total |
| :--- | :---: | :---: | :---: | :---: |
| **Critical** | 0 | 0 | 1 | **1** |
| **High** | 2 | 6 | 4 | **12** |
| **Medium** | 11 | 15 | 9 | **35** |
| **Low** | 13 | 14 | 6 | **33** |
| **Info** | 3 | 1 | 2 | **6** |
| **Total** | **29** | **36** | **22** | **87** |

*(Two duplicate observations across tracks—gateway close code `4014` in `GW-04`/`DOC-07`, and `config.ts` invalid snowflakes/URL parsing in `RT-01`/`CFG-02` & `RT-04`/`CFG-01`—are cross-referenced rather than double-counted.)*

---

## Live Build, Typecheck, Lint, Format, Test & Coverage Results

| Check | Command | Result | Notes |
| :--- | :--- | :--- | :--- |
| Typecheck | `npm run typecheck` (`tsc -p tsconfig.json`) | **PASS** (exit 0) | Clean on strict TS config |
| Lint | `npm run lint` (`eslint .`) | **PASS** (exit 0) | Zero errors or warnings |
| Format | `npm run format:check` (`prettier --check .`) | **PASS** (exit 0) | Note: omitted in `.github/workflows/ci.yml` (`CI-05`) |
| Build | `npm run build` (`node scripts/build.mjs`) | **PASS** (exit 0) | Bundled `mcp-stdio` (219.3 KB), `mcp-http` (231.6 KB), `discord-gateway` (221.5 KB) |
| Clean Script | `npm run clean` (`node scripts/clean.mjs`) | **FAIL** (silent!) | Printed `clean done` (exit 0) while leaving **3/3** `apps/*/dist` directories on disk (`SCR-01`) |
| Unit/Integration Tests | `npm test` (`vitest run`, Node `v26.15.1`) | **PASS** (29/29 files, **139/139** tests, `10.14s`) | Fails on system Node `v18.20.4` (`SyntaxError: styleText`); repo requires `>=22.13.0` |
| Coverage (`npm run test:coverage`) | Measured per-file highlights | **Partial / Skewed** | See table below |

### Measured Coverage Highlights (`vitest` coverage run)

| File | Statements | Branches | Functions | Lines |
| :--- | ---: | ---: | ---: | ---: |
| `packages/core/src/handlers-read.ts` | **5.76%** | 2.08% | 8.00% | 6.25% |
| `packages/core/src/handlers-write.ts` | **12.40%** | 7.84% | 8.82% | 12.71% |
| `packages/core/src/role-guards.ts` | **35.48%** | 30.00% | 62.50% | 33.33% |
| `packages/observability/src/index.ts` | 49.05% | 33.33% | 43.75% | 51.16% |
| `packages/core/src/views.ts` | 51.61% | 35.43% | 56.25% | 57.14% |
| `packages/core/src/runner.ts` | 54.76% | 44.44% | 100.00% | 53.65% |
| `packages/discord-rest/src/index.ts` | 57.97% | 55.00% | 29.16% | 62.22% |
| `packages/core/src/resources.ts` | 60.00% | 49.23% | 53.33% | 66.66% |
| `packages/discord-gateway/src/index.ts` | 67.47% | 37.68% | 77.27% | 68.14% |
| `packages/core/src/permission-preflight.ts` | 71.11% | 50.00% | 87.50% | 70.00% |
| `packages/storage/src/index.ts` | 74.19% | 57.79% | 65.06% | 73.68% |
| `packages/runtime/src/config.ts` | 76.08% | 66.98% | 75.00% | 77.77% |
| `packages/core/src/handlers-extra.ts` | 85.29% | 67.39% | 86.66% | 84.84% |
| `packages/core/src/executor.ts` | 87.50% | 76.92% | 83.33% | 90.83% |
| `packages/mcp/src/http.ts` | 84.93% | 84.00% | 100.00% | 86.76% |
| `packages/mcp/src/auth.ts` | 89.47% | 73.46% | 88.88% | 90.56% |
| `packages/policy/src/mentions.ts` | 96.00% | 97.22% | 100.00% | 95.65% |
| `packages/mcp/src/server.ts` | 96.29% | 90.00% | 80.00% | 96.15% |
| `packages/policy/src/confirmation.ts` | 95.00% | 90.47% | 100.00% | 97.14% |
| `packages/policy/src/scopes.ts` | 100.00% | 100.00% | 100.00% | 100.00% |

---

## Section 1: Critical & High Findings (Deep Dive)

### `CI-01` — Critical · CI/CD / Docker
- **Location:** `Dockerfile:4-8`
- **Evidence:** The build stage copies `package.json`, `package-lock.json`, `apps`, `packages`, and `tsconfig.json`, then runs `RUN npm ci && npm run build`. It never copies `scripts/`, yet `package.json:16` runs `"build": "node scripts/build.mjs"`.
- **Impact:** `docker build -t discord-mcp .` unconditionally fails with `Cannot find module '/app/scripts/build.mjs'`.
- **Fix:** Add `COPY scripts ./scripts` before `RUN npm ci && npm run build`.

### `REST-01` — High · Bug (Discord API v10)
- **Location:** `packages/discord-rest/src/index.ts:739-749`
- **Evidence:** `followChannel` sends:
  ```ts
  this.request('PUT', `/channels/${sourceChannelId}/followers/${targetChannelId}`, { reason })
  ```
- **Impact:** Discord API v10 defines Follow Announcement Channel as `POST /channels/{channel.id}/followers` with JSON body `{ "webhook_channel_id": targetChannelId }`. The current call always fails with 404/405.
- **Fix:** Change to `POST /channels/${sourceChannelId}/followers` with `{ body: { webhook_channel_id: targetChannelId }, reason }`.

### `REST-02` — High · Old Backend (Discord API v10)
- **Location:** `packages/discord-rest/src/index.ts:628-636`
- **Evidence:** `banMember` sends `reason` inside the JSON body:
  ```ts
  body: { delete_message_seconds: params.deleteMessageSeconds ?? 0, reason: params.reason }
  ```
- **Impact:** The `reason` body field on `PUT /guilds/{guild.id}/bans/{user.id}` was removed in Discord API v10. Audit-log reasons on bans are silently dropped (or rejected).
- **Fix:** Move `reason: params.reason` out of `body` and pass it as `RequestInitEx.reason` (`X-Audit-Log-Reason`).

### `CONTRACTS-01` & `CORE-01` — High · Bug (Privacy Risk)
- **Location:** `packages/contracts/src/ports.ts:224`, `packages/core/src/handlers-write.ts:193`
- **Evidence:** `DiscordRestPort.createThread` restricts `type` to `10 | 11` (omitting `12 = PRIVATE_THREAD`). `handlers-write.ts:193` maps:
  ```ts
  const type: 10 | 11 = input.message_id ? 10 : input.type === 'private' ? 11 : 10;
  ```
- **Impact:** Requesting `type: 'public'` sends `10` (`announcement_thread`) instead of `11`; requesting `type: 'private'` sends `11` (**public thread**!) instead of `12`, potentially exposing private discussion in a public thread.
- **Fix:** Widen `ports.ts:224` to `type?: 10 | 11 | 12`, then map `'private' -> 12` and `'public' -> 11` (and derive `10` vs `11` from parent channel type when `message_id` is supplied).

### `CORE-02` — High · Bug
- **Location:** `packages/core/src/handlers-write.ts:107-134, 365-366`
- **Evidence:** `banMember` unconditionally calls `moderationGuard`, which fetches `getGuildMember` and checks `memberTop >= context.botTop` without checking `if (!context.isOwner)`.
- **Impact:** Pre-emptive bans of non-members (by user ID) fail with 404 (contradicting `catalog/moderation.ts:70-71`: *"when the user is a member"*), and a guild-owner bot is erroneously blocked by role hierarchy.
- **Fix:** Skip hierarchy check in `banMember` when `getGuildMember` returns `NOT_FOUND`, and exempt `context.isOwner` from `memberTop >= context.botTop`.

### `CORE-03` — High · Security (Permission Preflight Gaps)
- **Location:** `packages/core/src/handlers-write.ts:220-222`, `packages/core/src/permission-preflight.ts:103-113`
- **Evidence:** `pinMessage` skips `PIN_MESSAGES` when `message.author.id === ctx.botUserId`; `discord_create_thread` with `message_id` omits `CREATE_PUBLIC_THREADS`; `discord_follow_announcement_channel` has no preflight entry (checked in handler at `handlers-extra.ts:193`).
- **Impact:** Discord requires `PIN_MESSAGES` to pin *any* message (including the bot's own), and `CREATE_PUBLIC_THREADS` for message-attached threads.
- **Fix:** Require `PIN_MESSAGES` unconditionally, add `CREATE_PUBLIC_THREADS` for message-attached threads, and add preflight coverage for `discord_follow_announcement_channel`.

### `CORE-04` — High · Logic
- **Location:** `packages/core/src/executor.ts:354-404`
- **Evidence:** `confirmations.verify(...)` consumes the single-use confirmation token (line 380) **before** `runPermissionPreflight` (line 404) and handler execution.
- **Impact:** If permission preflight denies the action or Discord fails transiently, the human-approved token is permanently burned, forcing a fresh confirmation roundtrip.
- **Fix:** Run `runPermissionPreflight` before consuming (or issuing) confirmation tokens.

### `POLICY-01` — High · Security (Mass-Mention Bypass)
- **Location:** `packages/policy/src/mentions.ts:58-62`
- **Evidence:** `checkMentions` scans `[embed.title, embed.description, embed.footer?.text, embed.author?.name]` and omits `embed.fields`.
- **Impact:** In `deny` mode, `@everyone`, `@here`, and `<@&roleId>` inside embed field `name` or `value` bypass the mass-mention guard.
- **Fix:** Append `...(embed.fields ?? []).flatMap((f) => [f.name, f.value])` to `embedText`.

### `SCR-01` — High · Script Bug (Live-Proven)
- **Location:** `scripts/clean.mjs:7-15`
- **Evidence:** Splits `'apps/*/dist'` on `path.sep` and destructures `const [group, , name] = target.split(path.sep)` (giving `name = 'dist'`), then calls `rm(path.join(root, group, 'dist', 'dist'))`. Live run printed `clean done` (exit `0`) while leaving all 3 `apps/*/dist` directories intact.
- **Fix:** Iterate subdirectories via `readdir` and remove `path.join(root, group, entry.name, 'dist')`.

### `CFG-01` — High · Misleading API/Config (Fail-Open Allowlist)
- **Location:** `packages/runtime/src/config.ts:212-217`
- **Evidence:** `DISCORD_ALLOWED_GUILD_IDS` and `DISCORD_ALLOWED_CHANNEL_IDS` silently drop invalid IDs via `.filter((id) => /^\d{1,20}$/.test(id))`.
- **Impact:** A typo in the sole entry of `DISCORD_ALLOWED_CHANNEL_IDS` yields an empty `Set`, which **fails open** to allow all channels in allowed guilds (`README.md:88`).
- **Fix:** Push invalid snowflake entries into `problems` so `loadConfig` fails startup with `ConfigError`.

### `PKG-01` — High · Packaging / Workspace Manifests
- **Location:** `packages/runtime/package.json`, `packages/observability/package.json`, `packages/discord-gateway/package.json`, `apps/*/package.json`
- **Evidence:** Multiple packages directly import sibling `@discord-mcp/*` packages not listed in their `dependencies` (e.g., `runtime` omits 8 sibling packages; `apps/mcp-http` omits `contracts`, `mcp`, `observability`).
- **Impact:** Works only via npm workspace hoisting and esbuild bundling; breaks under strict package managers (pnpm, Yarn PnP) or standalone publishing.
- **Fix:** Declare every directly imported workspace package in each package's `dependencies` (or `devDependencies` for type-only imports).

### `DOC-01` — High · Docs Drift
- **Location:** `.env.example:1-65`, `README.md:80-110` vs `packages/runtime/src/config.ts:101-266`
- **Evidence:** Missing from **both** `.env.example` and `README.md`: `ANALYTICS_DAILY_SNAPSHOT`, `MCP_LOCAL_PRINCIPAL_ID`, `DISCORD_PERMISSION_CACHE_SECONDS`, `NODE_ENV`. Missing from `.env.example` only: `MCP_HTTP_MAX_BODY_BYTES`, `MCP_HTTP_REQUEST_TIMEOUT_MS`, `ENABLE_INTENT_GUILD_PRESENCES`.
- **Impact:** Contradicts `CONTRIBUTING.md:21` (*"lists every supported variable"*); operators cannot discover key tuning/identity variables.
- **Fix:** Add all missing env vars with defaults and descriptions to `.env.example` and `README.md`.

### `TEST-01` — High · Test Gap (Live-Proven)
- **Location:** `tests/`, `packages/core/src/handlers-{read,write}.ts`
- **Evidence:** **28 of 50 tools** are never referenced by name in any test file (`discord_ban_member`, `discord_kick_member`, `discord_timeout_member`, `discord_unban_member`, `discord_create_thread`, `discord_create_role`, `discord_edit_role`, `discord_assign_role`, `discord_remove_role`, `discord_create_channel`, `discord_edit_channel`, `discord_delete_channel`, `discord_pin_message`, `discord_edit_message`, `discord_schedule_announcement`, `discord_cancel_announcement_job`, `discord_list_announcement_jobs`, `discord_create_scheduled_event`, `discord_edit_scheduled_event`, `discord_delete_scheduled_event`, `discord_get_activity_summary`, `discord_get_growth_summary`, `discord_get_audit_log`, `discord_get_member`, `discord_list_members`, `discord_list_messages`, `discord_get_role`, `discord_list_roles`). Coverage confirmed `handlers-read.ts` at **5.76%** and `handlers-write.ts` at **12.40%**.
- **Fix:** Add focused handler tests via `tests/harness.ts` starting with moderation, thread creation, role hierarchy, and scheduling paths.

---

## Section 2: Apps, MCP Transport/Auth, Runtime, Discord REST/Gateway & Observability

*(All `REST-01`, `REST-02` High findings detailed in Section 1; remaining 27 findings below.)*

| ID | Sev | Category | Location | Title & Impact | Recommended Fix |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `REST-03` | Medium | Bug | `packages/discord-rest/src/index.ts:267` | `X-Audit-Log-Reason` is not URL-encoded; non-ASCII/emoji reasons cause undici `TypeError` before reaching Discord. | `encodeURIComponent(init.reason).slice(0, 512)` (code-point safe). |
| `REST-04` | Medium | Race/Leak | `packages/discord-rest/src/index.ts:173-210` | `RateLimiter.waitFor` has no concurrency serialization or optimistic decrement, allowing parallel 429 bursts. | Queue per bucket key or optimistically decrement `remaining`. |
| `REST-05` | Medium | Race/Leak | `packages/discord-rest/src/index.ts:225,253-256,358-359` | Unbounded in-memory `cache` Map with no eviction/max size; still inserts immediately-expired entries when `cacheTtlMs === 0`. | Skip caching when `<= 0`, prune expired entries, cap size. |
| `REST-06` | Info | Misleading API/Config | `packages/discord-rest/src/index.ts:41` | `USER_AGENT` uses placeholder `.invalid` domain (`https://discord-mcp.invalid/client`). | Use repo URL or make configurable. |
| `GW-01` | Medium | Bug | `packages/discord-gateway/src/index.ts:192-198,257-263` | `RESUME` ignores `resume_gateway_url` and never handles `RESUMED` dispatch event. | Store `resume_gateway_url`, reconnect to it on resume, handle `RESUMED`. |
| `GW-02` | Medium | Bug | `packages/discord-gateway/src/index.ts:181-191,222-244` | Missing `op: 11` Heartbeat ACK zombie detection and `op: 1` immediate heartbeat request handling. | Track `heartbeatAcked`; reconnect on missed ACK; respond to `op: 1`. |
| `GW-03` | Medium | Bug | `packages/discord-gateway/src/index.ts:182` | Uncaught `socket.send()` inside heartbeat timer callback can crash worker if socket closed mid-tick. | Guard with `try/catch` and check `this.socket === socket`. |
| `GW-04` | Low | Misleading API/Config | `packages/discord-gateway/src/index.ts:14-30` | Misaligned `GATEWAY_CLOSE_CODES` labels (`4006`–`4009`, `4014` labeled `'Disconnected'` instead of `'Disallowed intent(s)'`). | Sync table with Discord Gateway Close Event Codes. |
| `GW-05` | Low | Code Quality | `packages/discord-gateway/src/index.ts:221,232-238` | Fragile cast `(data as unknown) !== true` on `op: 9` payload. | Check `payload.d !== true` before casting to record. |
| `MCP-01` | Medium | Security | `packages/mcp/src/http.ts:138-142` | `/metrics` is served unauthenticated even when `authMode` is `'static'` or `'oidc'`. | Require auth on `/metrics` when `authMode !== 'none'` or use a separate internal port. |
| `MCP-02` | Medium | Security | `packages/mcp/src/auth.ts:90-100` | OIDC discovery `fetchImpl` lacks timeout, `redirect: 'error'`, and guarded `response.json()`. | Pass `{ redirect: 'error', signal: AbortSignal.timeout(5_000) }` and wrap JSON parse. |
| `MCP-03` | Medium | Bug | `packages/mcp/src/http.ts:211-215` | `createNodeServer` returns HTTP `400` for all caught errors (timeouts/oversized bodies) and writes JSON even after `res.headersSent`. | Map timeouts→`408`, body-limit→`413`, internal→`500`; destroy/end cleanly if headers sent. |
| `MCP-04` | Low | Security | `packages/mcp/src/auth.ts:82` | Case-sensitive `issuer.startsWith('http:')` check (`HTTP://` bypasses early guard). | Parse via `new URL(issuer)` and check `protocol !== 'https:'`. |
| `MCP-05` | Low | Code Quality | `packages/mcp/src/http.ts:220-230` | `sendWebResponse` buffers entire response via `arrayBuffer()`, preventing SSE streaming and collapsing duplicate headers. | Stream `response.body` via `Readable.fromWeb`. |
| `MCP-06` | Info | Auth/Mounting | `packages/mcp/src/http.ts:130-182` | No CORS headers or `OPTIONS` preflight handler (browser MCP clients need reverse proxy). | Document or add scoped CORS handling for allowed origins. |
| `RT-01` | Medium | Bug | `packages/runtime/src/config.ts:195,203` | Unguarded `new URL(publicUrl).hostname` throws raw `TypeError` instead of `ConfigError` (`CFG-02`). | Validate with `try/catch` and push to `problems`. |
| `RT-02` | Low | Security | `packages/runtime/src/config.ts:164-166,245` | Case-sensitive `oidcIssuer.startsWith('http:')`; sets `insecureIssuer: true` even for `https://localhost`. | Check `parsed.protocol === 'http:'` via `URL`. |
| `RT-03` | Low | Misleading API/Config | `packages/runtime/src/config.ts:183` | `MCP_HTTP_PATH` not validated to start with `/` (breaks route matching and `.well-known` path). | Require `path.startsWith('/')`. |
| `RT-04` | Low | Misleading API/Config | `packages/runtime/src/config.ts:212-217` | Invalid snowflakes silently dropped (cross-ref `CFG-01`, High for fail-open impact on channel allowlist). | Reject invalid IDs in `ConfigError`. |
| `RT-05` | Low | Misleading API/Config | `packages/runtime/src/container.ts:69` | `DISCORD_PERMISSION_CACHE_SECONDS` drives global REST `cacheTtlMs` (guilds, channels, roles, permissions). | Split TTL or document shared behavior. |
| `APP-01` | Medium | Race/Leak | `apps/discord-gateway/src/index.ts:26-41`; `apps/mcp-http/src/lifecycle.ts:80-102` | Scheduler `setInterval` has no overlap guard and runs `runRetention()` every `pollIntervalMs` (default 1s → 86,400 `DELETE` sweeps + info logs/day). | Add `inFlight` guard and run retention hourly/daily. |
| `APP-02` | Medium | Race/Leak | `apps/discord-gateway/src/index.ts:44-53` | `SIGINT`/`SIGTERM` handlers lack re-entrancy guard (duplicate signals race `container.close()`). | Share single `shutdown()` guarded by `closing` flag. |
| `APP-03` | Low | Misleading API/Config | `apps/discord-gateway/src/index.ts:14-17` | `ENABLE_INTENT_MESSAGE_CONTENT` is loaded, though gateway worker only subscribes to structural intents. | Clarify in docs/comments. |
| `APP-04` | Low | Race/Leak | `apps/mcp-http/src/index.ts:76-87` | Scheduler `timer` is never cleared in `shutdown` (can fire during 5s graceful drain). | Call `clearInterval(timer)` at shutdown start. |
| `APP-05` | Low | Race/Leak | `apps/mcp-http/src/lifecycle.ts:46-56` | `createShutdown` lacks re-entrancy guard (concurrent duplicate signals). | Memoize in-flight shutdown Promise. |
| `OBS-01` | Low | Code Quality | `packages/observability/src/index.ts:43-69` | `redactValue` lacks `WeakSet` cycle tracking (safe via `MAX_DEPTH = 6`, just expands unnecessarily). | Track visited objects with `WeakSet`. |
| `OBS-02` | Info | Code Quality | `packages/observability/src/index.ts:203-212` | `MetricsRegistry.cells` is unbounded `Map` (bounded today by callers). | Document bounded-label contract. |

---

## Section 3: Core, Policy, Contracts, Storage, Audit, Automation & Analytics

*(All 6 High findings—`CONTRACTS-01`, `CORE-01`..`CORE-04`, `POLICY-01`—detailed in Section 1; remaining 30 findings below.)*

| ID | Sev | Category | Location | Title & Impact | Recommended Fix |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `CONTRACTS-02` | Medium | Bug | `packages/contracts/src/catalog/analytics.ts:31-33` | `IsoDate` accepts impossible dates (e.g., `2026-02-31` rolls over to `2026-03-03` in `Date.parse`). | Verify round-trip `toISOString().slice(0, 10) === value`. |
| `CONTRACTS-03` | Medium | Misleading API/Config | `packages/contracts/src/catalog/automation.ts:103` | `cancelAnnouncementJob.input.job_id` uses `Snowflake`, whereas `JobView.job_id` is `z.string()` generated by `IdGenerator.newId()`. | Change `job_id` schema to `z.string().min(1).max(128)`. |
| `CONTRACTS-04` | Low | Misleading API/Config | `packages/contracts/src/catalog/common.ts:377-380` | `UNTRUSTED_NOTE` regex only covers 11 read tools; omits `get_audit_log`, `get_user`, `list_dm_channels`, `list_announcement_jobs`. | Include all tools returning untrusted text. |
| `CONTRACTS-05` | Low | Code Quality | `packages/contracts/src/ports.ts:337-344` | `AnalyticsPoint` redundantly redeclares all fields of `AnalyticsPointInput`. | Use `export type AnalyticsPoint = AnalyticsPointInput;`. |
| `CONTRACTS-06` | Low | Misleading API/Config | `packages/contracts/src/catalog/messages.ts:122-128`; `ports.ts:214-218` | `editMessage` validates mentions (`handlers-write.ts:167`) then discards `allowedMentions` (not forwarded to Discord). | Forward `allowedMentions` or document validation-only behavior. |
| `CORE-05` | Medium | Security | `packages/core/src/executor.ts:296-314`; `resources.ts:98` | External `getChannel` / `automation.get` run **before** `policy.evaluate`, leaking resource existence and consuming rate limits for unauthorized callers. | Check scope/profile/flags before external lookups. |
| `CORE-06` | Medium | Logic | `packages/core/src/executor.ts:214` | `listable` honors `'*'` wildcard even for OIDC principals (unlike `PolicyEngine.evaluate` at line 122). | Pass `allowWildcard` / `principal.kind` into `listable`. |
| `CORE-07` | Medium | Security | `packages/core/src/handlers-extra.ts:114-123` | `deleteRole` wraps `roleContext` / `listGuildRoles` in empty `catch {}`, bypassing managed/hierarchy guards on API errors. | Fail closed on unexpected errors; reuse fetched roles. |
| `CORE-08` | Medium | Bug | `packages/core/src/runner.ts:154-159` | Transient `getBotIdentity()` failure permanently marks all claimed jobs failed with `DISCORD_PERMISSION_MISSING`. | Distinguish auth vs transient errors and retry with backoff. |
| `CORE-09` | Medium | Bug | `packages/core/src/views.ts:198-204` | `changeView` spreads `oldValue` then `newValue`, so `newValue.truncated` overwrites `oldValue.truncated`. | Set `truncated: Boolean(oldValue?.truncated \|\| newValue?.truncated)`. |
| `CORE-10` | Low | Code Quality | `role-guards.ts:55-57`; `handlers-write.ts:301-302`; `core/src/time.ts:6-8` | Duplicate `listGuildRoles` fetches per role op; `addDays` duplicated across `core` and `analytics`. | Reuse roles from `RoleContext`; share `addDays`. |
| `CORE-11` | Low | Logic | `resources.ts:46-53`; `executor.ts:268,470` | `ResourceReader.read` doesn't require `discord://` prefix; unknown tool calls aren't audited; `resourceId` omits non-channel IDs. | Validate prefix, optionally audit unknown tools, map entity IDs. |
| `POLICY-02` | Medium | Security | `packages/policy/src/mentions.ts:81-89` | In `deny` mode, caller's `allowedMentions.users` is discarded and widened to `{ parse: ['users'] }`. | Preserve explicit `requested.users` when valid. |
| `POLICY-03` | Medium | Logic | `packages/policy/src/policy-engine.ts:132-154,176-187` | When `enforceGuildAllowlist` is `false`, `guildConfig.get` is skipped—ignoring per-guild `profile` and `enabled: false`. | Always load `guildConfig` row; gate only allowlist rejection on flag. |
| `POLICY-04` | Low | Logic | `packages/policy/src/scopes.ts:22-24` | `missingScopes` always honors `'*'` with no `ScopeOptions`. | Accept `ScopeOptions` matching `hasScope`. |
| `POLICY-05` | Low | Code Quality | `packages/policy/src/policy-engine.ts:190` | Uses `Date.now()` directly instead of injected `Clock`. | Inject optional `Clock`. |
| `POLICY-06` | Low | Code Quality | `packages/policy/src/index.ts:4-5` | Redundant re-export after `export * from './scopes.ts'`. | Remove line 5. |
| `STORAGE-01` | Medium | Bug | `packages/storage/src/index.ts:611` | Empty `params.sources: []` produces invalid SQL `AND source IN ()` (diverges from `MemoryStorage`). | Short-circuit and return `[]`. |
| `STORAGE-02` | Medium | Race/Leak | `packages/storage/src/index.ts:730-735`; `confirmation.ts:100-109` | `approvals.setStatus` checks `status = 'pending'` without checking `expires_at > nowIso` (TOCTOU). | Add atomic `consume(id, nowIso)` checking both. |
| `STORAGE-03` | Low | Race/Leak | `packages/storage/src/index.ts:247-248` | `MemoryStorage` caps only `auditEvents` (100k); `points`/`jobs`/`approvalRows` grow unbounded without `purge*`. | Document retention or add soft caps. |
| `STORAGE-04` | Low | Bug | `packages/storage/src/index.ts:436-439` | `applyMigrations` calls `ROLLBACK` unconditionally in `catch`, masking original error if auto-rolled back. | Nest `try/catch` around `ROLLBACK`. |
| `STORAGE-05` | Low | Code Quality | `packages/storage/src/index.ts:687-697` | SQLite `claimDue` uses `RETURNING *` without sorting `run_at ASC` (unlike `MemoryStorage`). | Sort rows by `runAt`. |
| `AUDIT-01` | Medium | Security | `packages/audit/src/index.ts:31-41` | `DROPPED_KEYS` only filters top-level keys and omits camelCase/common variants (`confirmationToken`, `botToken`, `messageText`, `access_token`, `refresh_token`, `api_key`). | Expand `DROPPED_KEYS`. |
| `AUDIT-02` | Info | Logic | `packages/audit/src/index.ts:67-90` | Intentional fail-open audit persistence swallows storage errors after logging. | Consider failure counter metric. |
| `AUTO-01` | Medium | Bug | `packages/automation/src/index.ts:87-101` | Auto `idempotencyKey` uses `JSON.stringify` (key-order sensitive) and omits `allowedMentions`. | Use `stableStringify` and include `allowedMentions`. |
| `AUTO-02` | Medium | Race/Leak | `packages/automation/src/index.ts:141-163` | `cancel()` uses non-atomic read-check-write; can overwrite `'running'` with `'cancelled'`. | Add atomic `cancelPending(jobId, updatedAt)`. |
| `AUTO-03` | Low | Logic | `packages/automation/src/index.ts:169-196` | `markSucceeded`/`markFailed`/`scheduleRetry` overwrite without checking `status === 'running'`. | Guard updates with `WHERE status = 'running'`. |
| `ANALYTICS-01` | Medium | Bug | `packages/analytics/src/index.ts:180-185` | `activitySummary` passes `fromDay: buckets[0]` (snapped to Monday/1st of month), pulling pre-window events into `total`. | Pass `fromDay: input.from`. |
| `ANALYTICS-02` | Low | Bug | `packages/analytics/src/index.ts:212-214` | Snapshot `total` uses final zero-filled bucket, reporting `0` if today's snapshot hasn't run yet. | Use last non-empty bucket. |
| `ANALYTICS-03` | Low | Code Quality | `packages/analytics/src/index.ts:135-153` | `snapshot()` writes member & presence counts without a transaction. | Wrap in transaction if strict pair consistency matters. |

---

## Section 4: Docs, CI/CD, Scripts, Packaging & Test Findings

*(All Critical/High items—`CI-01`, `SCR-01`, `PKG-01`, `CFG-01`, `DOC-01`, `TEST-01`—detailed in Section 1; remaining 16 findings below.)*

| ID | Sev | Category | Location | Title & Impact | Recommended Fix |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `CI-02` | Medium | CI/CD | `Dockerfile:14-17` | Runtime image copies full `.ts` trees; omits `HEALTHCHECK` and `MCP_HTTP_HOST` (defaults to `127.0.0.1`, breaking `docker run -p 3000:3000`). | Copy manifests only, add `HEALTHCHECK`, document `MCP_HTTP_HOST=0.0.0.0` + auth. |
| `CI-03` | Low | CI/CD | `Dockerfile:2,11` | Base image `node:24-bookworm-slim` is not digest-pinned. | Pin `@sha256:...`. |
| `CI-04` | Low | CI/CD | `.dockerignore:1-11` | Does not exclude `tests/`, `docs/`, `*.md`, `.github/`. | Add exclusions to shrink context. |
| `CI-05` | Medium | CI/CD | `.github/workflows/ci.yml:27-31` | CI omits `npm run format:check` despite `npm run check` being documented as mandatory gate. | Add `npm run format:check` step. |
| `CI-06` | Low | Security | `.github/workflows/ci.yml:22-23` | `actions/checkout@v4` and `actions/setup-node@v4` use mutable major tags; no top-level `permissions: contents: read`. | Pin full SHAs and declare read-only permissions. |
| `SCR-02` | Medium | Script Bug | `scripts/migrate.mjs:12-14` | Resolves `packages/storage/src/index.ts` relative to `process.cwd()` instead of `import.meta.url`. | Resolve from script directory. |
| `SCR-03` | Medium | Script Bug | `scripts/dev-stdio.mjs:3`; `migrate.mjs:12-14`; `package.json:9` | Imports `.ts` directly without `--experimental-strip-types` while declaring Node `>=22.13.0` (type stripping unflagged only in `>=22.18.0`). | Bump `engines.node` to `>=22.18.0` or pass flag. |
| `PKG-02` | Low | Dead Code | `packages/*/package.json`, `apps/mcp-http/package.json` | Unused direct deps (`zod` in `policy`/`runtime`, `@discord-mcp/policy` in `mcp`, `@discord-mcp/observability` in 5 packages). | Prune unused declarations. |
| `CFG-02` | Medium | Misleading API/Config | `packages/runtime/src/config.ts:195,203` | Unguarded `new URL(publicUrl)` throws raw `TypeError` (cross-ref `RT-01`). | Validate and append to `problems`. |
| `CFG-03` | Low | Code Quality | `apps/discord-gateway/src/index.ts:25-39` | `runRetention()` logs at `info` every second (cross-ref `APP-01`). | Run retention on coarser cadence. |
| `DOC-02` | Medium | Docs Drift | `README.md:14`; `docs/decisions.md:31` | Stale count `37 handlers` / `37 tools` (actual: **50**). | Update to `50`. |
| `DOC-03` | Medium | Docs Drift | `README.md:3`; `CONTRIBUTING.md:3`; `docs/plan-and-architecture.md:12` | Says "6 resource templates" (actual: **1 static resource + 5 templates**). | Reword accurately. |
| `DOC-04` | Medium | Docs Drift | `.env.example:17`; `docs/plan-and-architecture.md:124,155-193` | Omits `discord_prune_members` under moderation flag and 13 newer tools from architecture table. | Add `prune` and 13 tools. |
| `DOC-05` | Medium | Docs Drift | `README.md:22,86`; `CONTRIBUTING.md:85` vs `policy-engine.ts:98` | Docs call `DISCORD_DEFAULT_PROFILE` a hard ceiling, but stored `guild_config.profile` overrides it (can raise or lower). | Clarify override semantics or enforce `min(default, row)`. |
| `DOC-06` | Low | Docs Drift | `docs/plan-and-architecture.md:68,311` | Refers to `test/` instead of `tests/`. | Rename to `tests/`. |
| `DOC-07` | Low | Docs Drift | `docs/plan-and-architecture.md:269` | Gateway close code `4014` labeled `"Disconnected"` (actual: `"Disallowed intent(s)"`; cross-ref `GW-04`). | Fix label in doc and code. |
| `TEST-02` | Medium | Test Gap | `apps/*`, `tests/http-shutdown.test.ts` | Zero colocated tests for `apps/*`; shutdown test omits timeout force-exit and double-call idempotency. | Add timeout/idempotency tests. |
| `TEST-03` | Info | Test Gap | 7 packages | No colocated `*.test.ts` (covered partly by `tests/`); zero skipped/focused tests across all 29 files (139 tests match docs). | Keep coverage consistent. |

---

## Section 5: Verified-Clean Areas

- **Exact catalog ↔ handler parity:** All **50** tools in `TOOL_NAMES` match `packages/contracts/src/catalog/` and `packages/core/src/handlers-{read,write,extra}.ts` 1:1 (zero missing/extra tools, zero `TODO`/`FIXME`/`HACK`/`XXX`/`STUB` comments).
- **SQL injection safety:** Every SQLite query in `packages/storage/src/index.ts` uses parameterized `?` bindings.
- **Auth & transport hardening:** `StaticTokenVerifier` uses SHA-256 + `timingSafeEqual`; `MCP_AUTH_MODE=none` is blocked on non-loopback hosts; `ENABLE_INTENT_GUILD_PRESENCES` is rejected; `defaultProfile` defaults to `read_only`; Host and Origin validation run before auth/MCP handling.
- **Discord REST SSRF & retry safety:** Fixed `https://discord.com/api/v10` base URL, `redirect: 'error'`, request timeout via `AbortSignal.timeout`, and no auto-retry of `POST` on network/5xx errors.
- **Current Discord v10 endpoints:** `/guilds/{id}/permissions/member/{user}`, `/channels/{id}/permissions/member/{user}`, and `/channels/{id}/messages/pins/{msg}` are valid current v10 endpoints.
- **Stdio hygiene:** `apps/mcp-stdio/src/index.ts` routes logs strictly to stderr, reserves stdout for JSON-RPC, and has a proper `closing` re-entrancy guard.
- **Test hygiene & doc counts:** Zero `.skip`/`.only`/`.todo` modifiers across all 29 test files; `139` tests across `29` files match docs verbatim; `typecheck`, `lint`, `format:check`, and `build` all pass cleanly.

---

## Section 6: Prioritized Remediation Roadmap

1. **P0 (Immediate — Broken Builds, APIs & Security Bypasses):**
   - `CI-01`: Add `COPY scripts ./scripts` to `Dockerfile`.
   - `REST-01` & `REST-02`: Fix `followChannel` (`POST` + JSON body) and `banMember` (`X-Audit-Log-Reason` header).
   - `CONTRACTS-01` & `CORE-01`: Widen `createThread` `type` to `10 | 11 | 12` and fix `'private' -> 12`, `'public' -> 11`.
   - `POLICY-01`: Scan `embed.fields` in `checkMentions`.
   - `CFG-01`: Reject invalid snowflakes in `DISCORD_ALLOWED_GUILD_IDS`/`DISCORD_ALLOWED_CHANNEL_IDS` instead of silently filtering (prevents fail-open).
   - `SCR-01`: Fix `scripts/clean.mjs` directory enumeration so `npm run clean` actually deletes `dist/`.
2. **P1 (Short-Term — Policy, Auth & Reliability):**
   - `CORE-02`, `CORE-03`, `CORE-04` (ban non-member/owner, preflight gaps, consume confirmation after preflight).
   - `CORE-05`, `CORE-06`, `CORE-07`, `CORE-08`, `POLICY-02`, `POLICY-03`.
   - `MCP-01` (`/metrics` auth), `MCP-02` (OIDC discovery timeout/`redirect: 'error'`), `MCP-03` (proper `408`/`413`/`500` & `headersSent` guard).
   - `REST-03` (URL-encode `X-Audit-Log-Reason`), `REST-04` (rate-limiter serialization), `REST-05` (bounded cache), `GW-01`/`GW-02`/`GW-03` (resume URL, heartbeat ACK, safe send).
   - `APP-01`/`APP-02`/`APP-04`/`APP-05` (retention cadence, overlap guard, shutdown re-entrancy, clear timer).
   - `STORAGE-01`/`STORAGE-02`, `AUTO-01`/`AUTO-02`, `ANALYTICS-01`, `AUDIT-01`, `CONTRACTS-02`/`CONTRACTS-03`.
3. **P2 (Tests & Workspace Hygiene):**
   - `TEST-01` & `TEST-02`: Add handler tests covering the 28 untested tools (especially moderation, roles, threads, scheduling) and shutdown timeout/idempotency tests.
   - `PKG-01`/`PKG-02`, `CI-02`..`CI-06`, `SCR-02`/`SCR-03`.
4. **P3 (Docs & Housekeeping):**
   - `DOC-01`..`DOC-07`, `GW-04`, `REST-06`, `RT-02`/`RT-03`/`RT-05`.

---

## Section 7: Unverified Scope & Environment Limitations

- **Node version mismatch in sandbox:** System `/usr/bin/node` is `v18.20.4`; tests and build were verified using Node `v26.15.1` (`/home/spark/.local/node-26/bin/node`). Node `22.13.x–22.17.x` strip-types behavior (`SCR-03`) was verified by spec, not executed on a 22.13 binary.
- **Docker daemon:** `docker build` was not executed (verified `Dockerfile:4-8` statically against `package.json:16`).
- **Live Discord API:** No live bot token was provided; Discord API v10 endpoint discrepancies (`REST-01`, `REST-02`, `GW-04`) were checked against official Discord Developer documentation.
