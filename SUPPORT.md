# Support

This project is maintained on a best-effort basis. There is no commercial support, SLA, or dedicated support channel.

## Where to get help

| Need | Where |
| --- | --- |
| Something is broken (bug) | Open a **GitHub Issue** using the template below |
| Configuration, usage, or "how do I…" questions | Start a **GitHub Discussion** |
| Operating the server (processes, health checks, allowlists, token rotation, migration, troubleshooting) | Read [docs/runbook.md](docs/runbook.md) |
| Understanding the design or why a choice was made | [docs/plan-and-architecture.md](docs/plan-and-architecture.md) and [docs/decisions.md](docs/decisions.md) |
| Setup and contribution workflow | [README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md) |
| A vulnerability, token leak, or policy bypass | **Do not open a public issue** — use private reporting per [SECURITY.md](SECURITY.md) |
| Code of Conduct concern | Private reporting per [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |

Before opening an issue, check existing issues and discussions, confirm you are on the latest release (only 0.1.x is supported — see [SECURITY.md](SECURITY.md)), run `npm run check`, and try the troubleshooting table in [docs/runbook.md](docs/runbook.md).

## Required information in a bug report

Include all of the following. **Redact secrets before posting** (see below).

1. **Node version:** output of `node --version` (must be 22.13+).
2. **OS and runtime:** OS and version, architecture, and whether you run bare metal, Docker, or another Node host.
3. **Project version / commit:** release tag or commit SHA.
4. **Transport and auth mode:** stdio or Streamable HTTP; for HTTP, `MCP_AUTH_MODE` (`none`, `static`, `oidc`).
5. **Relevant configuration:** the non-secret parts of `.env` (profiles, allowlists, feature flags, transport host/port/path, retention). **Secrets REDACTED.**
6. **Steps to reproduce:** minimal tool call or request sequence, with ids you are comfortable sharing.
7. **Expected vs. actual behavior**, including any error code (for example `GUILD_NOT_ALLOWED`, `DISCORD_AUTH_INVALID`, `MASS_MENTION_DENIED`).
8. **Logs:** relevant stderr/HTTP logs with **all tokens redacted**. Logs go to stderr only; stdout is the protocol on stdio.
9. **What you already tried** (runbook steps, restart, token rotation, allowlist changes).

### Redaction is mandatory

Replace every secret with a placeholder before posting:

- Bot token (`DISCORD_BOT_TOKEN`) → `DISCORD_BOT_TOKEN=<REDACTED>`
- Static tokens and auth headers → `Bearer <REDACTED>`
- OIDC/JWKS URLs and client secrets → `<REDACTED>`
- Real guild, channel, and user ids you do not want public → `<REDACTED>`
- Message content and any user-generated text → `<REDACTED>`

**Issues that contain unredacted tokens, bearer credentials, or logs with secrets may be closed without a response.** If you accidentally post a credential, rotate it immediately (regenerate the bot token in the developer portal or replace the static token) and say in the issue that it was rotated; maintainers may redact or remove the content. If the leak is security-relevant, follow [SECURITY.md](SECURITY.md) instead of discussing it in public.

## What is not supported

- **No live Discord credentials are provided by the maintainers.** You must supply your own bot token, application id and guild/channel ids. Maintainers cannot test against your guild, invite the bot, or grant permissions for you.
- **No custom deployments.** We do not design, host, or maintain deployments, reverse-proxy setups, OIDC integrations, schedulers, or Docker/container orchestration for you. Generic deployment guidance and operational procedures are in [docs/runbook.md](docs/runbook.md) and [README.md](README.md); beyond that, use GitHub Discussions for community help.
- **No help obtaining Discord permissions** or changing Discord's platform behavior, rate limits, or privileged-intent approvals — those are controlled by Discord.
- **No client-side MCP client support.** Questions about Claude Desktop, Claude Code, Cursor, VS Code, or other clients belong with those vendors; we can only help with the server side of the wire protocol.
- **No guaranteed response time.** Issues and discussions are triaged as volunteer time allows; security reports follow the separate, best-effort process in [SECURITY.md](SECURITY.md).

If you are reporting a bug that involves credentials or a guild you cannot redact cleanly, reproduce it first with the offline test fakes described in [CONTRIBUTING.md](CONTRIBUTING.md) — the test suite makes no live Discord calls — and include that reproducer instead.
