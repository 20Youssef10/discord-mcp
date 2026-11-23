# Governance

`discord-mcp` is a small, MIT-licensed, maintainer-led open-source project at version 0.1.0. This document describes how decisions are made today; it is intentionally lightweight and may grow as the project grows.

## Roles

- **Maintainers** — responsible for the repository: reviewing and merging changes, cutting releases, triaging security reports, and enforcing the [Code of Conduct](CODE_OF_CONDUCT.md). Maintainers have merge and release permissions.
- **Contributors** — anyone who files an issue, improves docs, reports a bug, or opens a pull request. Contributors propose changes and review each other's work; no formal membership is required.

There is no separate foundation, steering committee, or paid support organization. Vendor-specific or commercial interests do not get priority.

## Decision making

- **Lazy consensus:** a proposal (an issue or PR) is accepted if there is no substantive objection after a reasonable opportunity to review. Small, clearly scoped changes — typo fixes, tests, documentation that matches current behavior — need no extended discussion.
- **Discussion where it matters:** changes to the tool catalog, permission model, policy chain, transport/auth behavior, configuration defaults, or architecture should be described in the PR and left open for comment.
- **Maintainer tie-break:** if consensus does not emerge, a maintainer decides, with a short written rationale on the PR or issue. Security considerations and the fail-closed design take precedence over convenience.
- Disagreements are handled respectfully under the [Code of Conduct](CODE_OF_CONDUCT.md); personal attacks and harassment are not part of technical debate.

## Change process

1. Open an issue for non-trivial work so the approach can be agreed before implementation.
2. Submit a pull request with a clear description, Conventional Commit messages, and updated docs (see [CONTRIBUTING.md](CONTRIBUTING.md)).
3. **The quality gate must pass:** `npm run check` (typecheck, lint, format check, tests) and `npm run build`. CI runs these on Node 22 and 24 plus Windows/macOS on Node 24; a red gate blocks merge.
4. **Review:** at least one maintainer reviews every PR. Behavior changes affecting policy, auth, confirmations, secret handling, or the REST adapter also get a security-focused review per [SECURITY.md](SECURITY.md).
5. A maintainer merges once review is complete and CI is green. Maintainers do not merge their own unreviewed changes when another reviewer is available.
6. Architectural choices are recorded in [docs/decisions.md](docs/decisions.md); operational impact is documented in [docs/runbook.md](docs/runbook.md).

No contributor may merge a change that weakens the fail-closed policy chain, adds a raw Discord proxy tool, leaks tokens or message content into logs/audit output, or removes confirmation from a destructive tool.

## Release process

1. Confirm `main` is green (quality gate and build) and that intended changes are complete.
2. Bump the version in [package.json](package.json) and lockfile, and update the README/relevant docs. Only the latest release is supported (see [SECURITY.md](SECURITY.md)).
3. Write release notes summarizing user-visible changes and any breaking changes or new configuration.
4. Tag the release. CI artifacts and the tag are the source of truth; no unreviewed local builds are published.
5. For a security fix, coordinate disclosure with the reporter per [SECURITY.md](SECURITY.md) before publishing details.

## Community standards

Everyone is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Reports go through the private channel described there; maintainers enforce the four graduated consequences (correction, warning, temporary ban, permanent ban). Enforcement decisions are made by maintainers and kept as private as the situation allows.

## Becoming a maintainer

There is no application form or fixed quota. Contributors who show sustained, high-quality involvement — for example, repeated merged PRs, thoughtful reviews, reliable security reports, or steady help in issues/discussions — may be invited by a maintainer to join. The invitation is based on demonstrated judgment and familiarity with the security model, not on a request alone. Additions are announced in the repository; there is no separate election. Maintainers who are inactive for a long period may be asked to step back so the project remains maintainable.
