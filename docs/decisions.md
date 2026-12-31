# Decisions

Short records of the choices that are not obvious from the code. Each one states the decision, the reason and the price paid.

## 1. Platform neutrality instead of a specific host

The first draft of the blueprint targeted a serverless edge runtime. The server is now plain Node.js (22.18+) with three entry points (stdio, Streamable HTTP, Gateway worker), `node:http` for the HTTP transport, `node:sqlite` for storage and in-memory storage as a zero-dependency fallback. Nothing depends on a vendor API, a container shape or a managed database. The price is that operators run their own process, and that persistence is a local SQLite file rather than a replicated store.

## 2. MCP TypeScript SDK v2 with stateless Streamable HTTP

`createMcpHandler(factory, { legacy: 'stateless' })` and `serveStdio(factory, { legacy: 'serve' })` from `@modelcontextprotocol/server`. Every HTTP request builds a fresh `McpServer` for the principal resolved from the bearer token, so no session state lives in the transport and any number of replicas can sit behind a proxy. Sessions are therefore not resumed across requests (clients simply initialise again); stdio keeps the legacy session behaviour for desktop clients.

## 3. One executor in front of every tool

Handlers never decide whether the caller may use a tool. `ToolExecutor.execute` runs parse → guild resolution → `PolicyEngine.evaluate` → confirmation → bot-identity check for writes → Discord-permission preflight → handler → output validation → audit and analytics. A new tool cannot bypass the chain by forgetting a check, and every response has the same envelope and error codes. Handlers still enforce resource-specific Discord rules that the chain cannot express (role hierarchy, allowed mentions, a follow's target channel); those run after the caller is already authorized.

## 4. Fail-closed allowlists, `read_only` by default

An empty `DISCORD_ALLOWED_GUILD_IDS` denies every guild. `DISCORD_ENFORCE_GUILD_ALLOWLIST=false` is the explicit opt-out for a bot that lives in exactly one trusted guild. The default profile is `read_only`, so a fresh installation cannot write anything until the operator raises the ceiling. This is inconvenient for a quick first run and deliberate.

## 5. Confirmation tokens bound to the arguments

Destructive and elevated tools return a `confirmation` challenge instead of acting. The token is single-use, expires after `CONFIRMATION_TTL_SECONDS`, and is stored with a SHA-256 fingerprint of the tool name and the arguments without the token field. Changing an argument invalidates the token, so an injected "and also delete the other message" cannot ride on a confirmation the user gave for something else. The model sees the exact action it must confirm.

## 6. Deny mass mentions by default

Messages containing `@everyone`, `@here` or more than a handful of role mentions are rejected by `checkMentions` unless the operator sets `DISCORD_MASS_MENTION_MODE=allow`. This is an operator flag, not a caller scope: no Discord permission or MCP scope bypasses the gate. `allowed_mentions.parse` and explicit `users`/`roles` are mutually exclusive in Discord's payload, so the REST client omits `parse` whenever explicit ids are present; the field is optional in the port type. Deny mode emits exactly `{ parse: ['users'], replied_user: false }`, and replies never ping the replied user. The price is that legitimate announcement workflows need the allow mode or explicit roles.

## 7. No raw proxy tool

The blueprint's "http_request" style escape hatch was dropped. A generic proxy would make the whole authorization chain meaningless because it could reach any Discord route. Each of the 50 tools exposes only the fields it needs.

## 8. Audit without content

Audit rows store the caller, tool, guild, channel, risk level, decision, result code and a correlation id. Message content, embeds and tokens are stripped and secrets redacted before anything is written. Operators can answer "who banned whom, when, with what reason" but cannot reconstruct conversations from the audit log.

## 9. Local daily aggregates for analytics

Analytics are per-day counters (tool calls, messages sent, jobs, API errors) plus one member snapshot per guild per day, written by the same process that serves tools. No external analytics service is called. Growth numbers are based on Discord's approximate member counts, so they are indicative, not exact.

## 10. Gateway is optional and narrow

Only the `GUILDS` and `GUILD_SCHEDULED_EVENTS` intents are used by default; `GUILD_MEMBERS` is opt-in and `GUILD_PRESENCES` is refused. The Gateway worker counts structural events (channels, roles, scheduled events) for analytics; it never stores message content and never logs payloads.

## 11. Node type stripping for development, esbuild for delivery

During development the TypeScript sources run directly under Node (`npm run dev:stdio`), which requires erasable syntax only (`erasableSyntaxOnly`). The build bundles each app into `apps/<app>/dist/index.js` with esbuild and keeps third-party packages external, so the artifact is a single readable file per app with a source map.


## 12. Account-level tools pass the allowlist by scope, not by guild

Account tools (`discord_get_current_user`, `discord_get_user`, the DM tools, `discord_leave_guild`)
have no `guild_id`, so the guild allowlist cannot apply to them; the policy already treats a null
guild exactly that way. They are gated by the new scopes (`discord.account.read/write`,
`discord.dm.read/write`), the profile ceiling and, for DMs, a feature flag. `discord_leave_guild`
keeps its `guild_id` input and therefore also stays behind the guild allowlist, because leaving
acts on that guild.

## 13. Direct messages are opt-in and personal

DMs hold personal data of Discord users, so all three DM tools sit at the admin profile AND behind
`DISCORD_ENABLE_DIRECT_MESSAGES` (default off; hidden from tools/list until enabled). The
mass-mention guard applies in DMs too. Opening or listing DM channels sends nothing; only
`discord_send_dm_message` does.

## 14. The destructive gaps are closed, behind the same confirmation gate

`discord_prune_members` (1-30 inactive days, KICK_MEMBERS), `discord_bulk_delete_messages` (2-100
messages, Discord's 14-day window documented in the tool), `discord_delete_role` and
`discord_leave_guild` are destructive and use the standard confirmation flow. `discord_delete_role`
also refuses `@everyone` and integration-managed roles, and checks the role hierarchy so the bot
cannot delete a role at or above its own. Crosspost (announcement
channels, own messages only), follow (Manage Webhooks on the target channel) and own-reaction
add/remove complete the non-destructive gaps. All Discord-permission preflights run in the
executor's requirement switch, like every other tool.

## 15. Agent guidance rides in the initialize result

The v2 SDK's McpServer metadata object cannot carry `instructions`, so the server passes them as
the second constructor argument; the initialize result then explains the envelope, the gate order
and the confirmation flow to any agent. Tools also carry titles, annotations and output schemas for
the same reason. See the README's Client compatibility section for the full matrix.

## 16. Write tools fail closed on bot identity

`ensureBotIdentity` learns the bot id once and caches successes only. A rejected token (401/403) is
not retried and maps to `DISCORD_AUTH_INVALID`; an unreachable Discord maps to
`DISCORD_API_UNAVAILABLE`. Any non-read tool that cannot get an identity is denied and audited before
a handler runs, and `assertBotIdentity` keeps permission and role-hierarchy checks from silently
skipping. Reads are unaffected: they may run without an id and their preflight is opportunistic.
The price is one extra Discord lookup on the first write and hard failure while Discord is down.

## 17. `allowed_mentions` emits one form, never both

`parse` and explicit `users`/`roles` cannot coexist in a Discord payload. The policy decides the
semantics and the REST serializer drops `parse` when explicit ids are present; the port type marks
it optional. In deny mode the emitted object is exactly `{ parse: ['users'], replied_user: false }`
when no explicit user list is supplied, and keeps a caller's explicit `users` list (still with
`replied_user: false`) instead of widening it to every user. This preserves the mass-mention gate
without sending payloads Discord rejects.

## 18. Retention actually runs on the scheduler

`createSchedulerTick` and the `--run-due-jobs` one-shot both call `runRetention`, which purges
audit, analytics, automation jobs and approvals with the configured windows
(`AUDIT_RETENTION_DAYS`, `ANALYTICS_RETENTION_DAYS`). Retention runs as its own task with its own
error handling so a failed purge cannot stop due-job processing. Keeping retention on the single
scheduler avoids a second
timer and a second owner; the price is that retention only runs while that scheduler runs.

## 19. `tools/list` mirrors the caller's scopes for visibility

`executor.listable` now accepts the caller's scopes and `server.ts` passes them in, so a tool whose
scope the caller lacks is not advertised. This is a visibility filter only: `PolicyEngine.evaluate`
and the executor remain the authorization boundary, and a hidden tool name is still rejected if
called directly. It avoids showing callers tools they cannot use, at the cost of a list that depends
on the credential.

## 20. OIDC is validated and fails fast at construction

`oidcTokenVerifier` rejects an `http://` issuer unless it is loopback, validates the `jwks_uri` as
a URL, requires HTTPS, and — for discovered values — requires the same origin as the issuer. Both
discovery and key refresh use an injected `fetch`, and the verified principal rides on `AuthInfo`
instead of a digest-to-principal map. Construction happens before the HTTP port binds, so bad
identity-provider metadata aborts startup rather than failing the first request.

## 21. Scheduled jobs re-authorize at execution time

Each due job re-evaluates the policy for its creator and channel, runs the same mention gate and a
Discord permission preflight, and fails the job instead of posting if any check fails. Frozen
scheduling-time scopes are not a credential source: when a deployment supplies a principal lookup,
an unresolvable creator fails closed with `UNAUTHENTICATED`. This narrows the window between
approval and delivery; the price is that a job can fail for a policy change made after it was
scheduled.
