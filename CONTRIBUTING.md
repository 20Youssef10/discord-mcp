# Contributing

Thanks for helping improve `discord-mcp`. This project is a platform-neutral Discord MCP server (64 tools, 8 prompts, 2 static resources and 6 resource templates, stdio and Streamable HTTP transport, MCP spec 2026-07-28). It is licensed under the MIT license — see [LICENSE](LICENSE).

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Prerequisites

- **Node.js 22.18 or newer** (`engines.node` in [package.json](package.json); CI runs Node 22 and 24 on Linux, plus Node 24 on Windows and macOS).
- **npm** (the repo uses an npm workspace lockfile — `package-lock.json`).
- A text editor with TypeScript support. No vendor-specific runtime, database server, or Discord credentials are needed for development: the test suite never contacts the live Discord API.

## Setup

```bash
npm ci                 # install exactly what package-lock.json pins
cp .env.example .env   # template for local configuration; fill in only what you need
npm run check          # typecheck + lint + format check + tests (the mandatory quality gate)
```

`.env.example` lists every supported variable with its default and a comment on its purpose. Never commit a real token; `.env` is git-ignored. The default profile is `read_only`, the guild allowlist is empty (which denies every guild — fail closed), moderation and direct-message tools are off.

Useful scripts (all defined in [package.json](package.json)):

| Command | What it does |
| --- | --- |
| `npm run check` | `typecheck && lint && format:check && test` — run before every PR |
| `npm run typecheck` | `tsc -p tsconfig.json` |
| `npm run lint` | `eslint .` |
| `npm run format` / `npm run format:check` | Prettier write / check |
| `npm test` / `npm run test:watch` | `vitest run` / watch mode |
| `npm run test:coverage` | Vitest with v8 coverage |
| `npm run build` | esbuild bundles all three apps into their `dist/` folders |
| `npm run dev:stdio` | Run the stdio app from TypeScript sources with `--watch-path` |
| `npm run storage:migrate` | Apply SQLite migrations without starting a server |

For operator tasks (processes, health endpoints, allowlists, token rotation, troubleshooting), see [docs/runbook.md](docs/runbook.md). Design rationale lives in [docs/decisions.md](docs/decisions.md) and [docs/plan-and-architecture.md](docs/plan-and-architecture.md).

## Repository layout

```
apps/                        entry points
  mcp-stdio/                 stdio transport app
  mcp-http/                  Streamable HTTP app (auth, jobs, health/metrics)
  discord-gateway/           optional Gateway worker for structural analytics
packages/                    workspaces, each with src/ (and colocated *.test.ts)
  contracts/                 tool catalog (Zod specs), ToolName union, permissions, ports, error codes
  discord-rest/              Discord REST v10 adapter (the only place HTTP calls to Discord are made)
  storage/                   SQLite / in-memory storage adapter
  discord-gateway/           Gateway client adapter
  policy/                    authorization chain, confirmation service
  audit/  analytics/  automation/   domain services
  core/                      tool executor, handlers, resources, prompts, job runner
  mcp/                       MCP server factory, HTTP pipeline and auth
  runtime/                   configuration, composition root
tests/                       cross-package integration tests and shared harness.ts
scripts/                     build, clean, dev-stdio and migration helpers
```

Imports use the `@discord-mcp/<package>` path aliases (and `@discord-mcp/<package>/testing` for test doubles), configured in [tsconfig.json](tsconfig.json) and [vitest.config.ts](vitest.config.ts).

## The mandatory quality gate

Every change must pass the same gate CI runs:

```bash
npm run check    # typecheck, lint, format check, 263 tests across 35 files
npm run build    # esbuild must bundle all three apps
```

A PR is not ready for review until both commands succeed on a clean checkout. CI also runs them on Node 22 and 24 (plus Windows and macOS on Node 24). Do not weaken or skip a gate to land a change; fix the cause instead.

## Testing conventions

- Vitest, `environment: 'node'`. Tests live colocated as `packages/*/src/**/*.test.ts` / `apps/*/src/**/*.test.ts` or as `tests/**/*.test.ts`. See [vitest.config.ts](vitest.config.ts).
- **No live Discord calls, ever.** Use the fake REST port from `@discord-mcp/contracts/testing` (`createFakeRest`), a mock `fetch`, and the in-memory storage adapter. `tests/harness.ts` wires a fake REST client, `FakeClock`, `SequenceIds`, memory storage, the real policy/audit/analytics/automation services, and the real tool executor so integration tests exercise the whole chain offline.
- Use the shared test doubles in `packages/contracts/src/testing.ts` (`FakeClock`, `SequenceIds`, `createFakeRest`, `createSilentLogger`) rather than reaching for the system clock or network.
- Test behavior, not implementation: envelope shape (`{ ok, data | error, confirmation? }`), error codes, authorization decisions, confirmation binding, retention, and output-schema validation.
- Do not add real bot tokens, bearer tokens, or production guild/channel ids to fixtures. Keep logs and fixtures free of message content that isn't a test fixture.

## Coding conventions

- **Strict TypeScript**: `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax` and `erasableSyntaxOnly` are all on in [tsconfig.json](tsconfig.json). Use `import type` for type-only imports and write code that erases cleanly to JavaScript (no parameter properties or enums that require emit-time transforms).
- **No raw Discord proxy tool.** There is deliberately no generic "call the Discord API" tool. Add narrow, typed tools with a catalog spec instead.
- **Fail-closed policy chain.** Every tool call passes: authenticated caller → MCP scope → guild allowlist → profile ceiling → feature flag → channel allowlist → per-caller overrides → confirmation for destructive tools → the bot's own Discord permissions → the Discord API. The deployment profile is a hard ceiling; a stored guild row can only lower it. An empty guild allowlist denies all guilds. New code must not introduce a path that skips a stage or defaults to permissive.
- **Destructive tools require confirmation.** Destructive and sensitive tools must issue a single-use token bound to the caller, the tool name and the exact arguments (SHA-256 fingerprint; see `packages/policy/src/confirmation.ts`) and re-check it at execution time. Never accept a caller-supplied "skip confirmation" flag.
- **Audit without content or secrets.** Audit records must not contain the bot token, bearer tokens, or message content; record `principalId`, `toolName`, `guildId`, decision and error codes instead.
- Keep the layering: contracts define the shape, adapters talk to the outside world, domain services hold rules, `core` composes them, `mcp`/`runtime` expose them. Do not import transport concerns into domain packages.

## How to add a new tool

1. **Catalog spec.** Add a `ToolSpec` export to the matching module under `packages/contracts/src/catalog/` (`guilds.ts`, `messages.ts`, `moderation.ts`, `account.ts`, …). It needs a unique `name` (`discord_…`), Zod `input`/`output` schemas, `risk`, description/title, MCP annotations, and the required profile. Add the name to the `ToolName` union / `TOOL_NAMES` in `packages/contracts/src/types.ts`. `catalogIntegrity()` in `packages/contracts/src/catalog/index.ts` and `tests/catalog.test.ts` catch missing, duplicate, or inconsistent specs.
2. **Permissions and policy.** Assign the narrowest scope bit in `packages/contracts/src/permissions.ts`, pick the correct profile ceiling and feature flag, and add a confirmation flow for any destructive action. Respect the fail-closed chain described above.
3. **Handler.** Implement the typed handler in `packages/core/src/handlers-read.ts`, `handlers-write.ts`, or `handlers-extra.ts`, using the injected REST port (never a raw HTTP call). Export it through `ALL_HANDLERS` from `packages/core/src/index.ts` so the executor registers it.
4. **Tests.** Add colocated or `tests/` cases for success, validation failure, authorization denial, confirmation (including altered-argument rejection), and the output schema. Use the fakes in `tests/harness.ts` / `@discord-mcp/contracts/testing`; no live Discord calls.
5. **Docs.** Update the tool table and counts in [README.md](README.md), and [docs/runbook.md](docs/runbook.md) if the tool has operational impact. If the change alters an architectural decision, record it in [docs/decisions.md](docs/decisions.md).

Run `npm run check && npm run build` when done.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages: `feat: add scheduled event lookup`, `fix: reject altered confirmation arguments`, `docs: add contributing guide`, `test: cover guild allowlist`, `chore: bump dev dependencies`. A `!` or `BREAKING CHANGE:` footer marks breaking changes.
- Keep changes focused and reviewable; one logical change per PR. Explain the motivation, the behavior change, and how you verified it (paste the `npm run check` and `npm run build` results).
- Link the issue the PR addresses when there is one. Call out any new configuration variable, tool, or permission requirement in the PR description.
- Behavior changes (policy, auth, confirmation, REST adapters) get a security-focused review in addition to the normal review — see [SECURITY.md](SECURITY.md). A maintainer merges once review is complete and the quality gate is green.
- Update docs in the same PR as the behavior they describe.

## Security issues

Do **not** open a public issue for a vulnerability, token leak, or policy bypass. Follow [SECURITY.md](SECURITY.md) and use the repository's private vulnerability reporting / security advisory feature. Report suspected Code of Conduct violations privately as described in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
