# Security Policy

## Supported versions

This project is at **0.1.0**. Only the latest release is supported.

| Version | Supported |
| --- | --- |
| 0.1.x (latest release) | ✅ |
| Older releases | ❌ |

There is no long-term support branch and no backporting of fixes at this stage. Upgrade to the latest release before reporting a reproducible issue.

## Reporting a vulnerability

Please report vulnerabilities **privately**:

- Use GitHub's **private vulnerability reporting** on this repository (**Security → Report a vulnerability**), which opens a private security advisory, or
- Follow the private contact path in the repository's security policy.

Do **not** open a public issue, discussion, or pull request for a security finding, and do not include real tokens in a report. If you need to include a redacted configuration or log excerpt, replace tokens, bearer credentials, guild/channel names, and message content with placeholders. See [SUPPORT.md](SUPPORT.md) for the redaction conventions used in this project.

### What to include

- A clear description of the issue and the affected version/commit.
- The affected component (for example, MCP scope handling, HTTP auth, policy chain, confirmation service, REST adapter, storage, automation scheduler).
- Exact steps to reproduce, including a minimal configuration with secrets redacted and, if relevant, a minimal tool-call sequence.
- Observed vs. expected behavior, with error codes and redacted logs.
- The impact you believe is possible (what an attacker could read or change, and under which profile/auth mode).
- Any suggested fix, if you have one.
- Whether you have already disclosed the finding elsewhere.

### Response expectations

This is a volunteer-maintained 0.1.0 project; timelines are **best effort**, not a guarantee:

- **Acknowledgement:** within 7 days where possible.
- **Triage and severity assessment:** as time permits after acknowledgement; we may ask for a minimal reproducer or more detail.
- **Fix and disclosure:** coordinated with the reporter. We will agree on disclosure timing before publishing details, and will credit reporters who wish to be credited.

If you do not receive an acknowledgement, re-send through the same private channel once rather than opening a public issue.

## Safe harbor

We support good-faith security research. If you make a good-faith effort to avoid privacy violations, data destruction, service disruption, and access to data you are not authorized to access, we will not pursue legal action against you for that research and will work with you to remediate the issue promptly. Do not exfiltrate real user data, do not test against third-party systems or guilds you do not control, and stop testing once you have demonstrated the issue. This safe harbor does not apply to extortion, harassment, or violations of the [Code of Conduct](CODE_OF_CONDUCT.md).

## Scope

**In scope** (provided the finding is reproducible against this codebase):

- Authentication and session handling: HTTP bearer auth (`static`, `oidc`), token comparison and hashing, loopback-only `none` mode, `Host`/`Origin` validation and DNS-rebinding protection, `MCP_LOCAL_SCOPES` handling.
- Authorization and policy bypass: MCP scopes, guild/channel allowlists, profile ceilings, feature flags, per-caller overrides, mass-mention denial, and any path that skips a stage of the fail-closed chain.
- Confirmation service: token forgery, replay, cross-caller or cross-tool reuse, argument substitution, expiry, and single-use enforcement for destructive tools.
- Secret leakage: bot tokens, bearer tokens, or message content appearing in logs, audit rows, error messages, analytics, or tool output.
- Injection and untrusted content: prompt injection through Discord-sourced text, unsafe handling of untrusted content notes, output-schema validation gaps, command or path injection in storage/migration/scheduler paths.
- Privilege escalation through tools, resources, prompts, or the automation scheduler; denial of service reachable through MCP inputs.

**Out of scope**:

- Issues in the Discord platform, Discord's official apps, or the Model Context Protocol specification/SDK themselves — report those to their respective vendors.
- Social engineering, phishing, or attacks that require compromising a maintainer, a caller, or a host out of band.
- Findings that require a valid bot token, guild, or credentials that the maintainers do not possess and cannot be reproduced with fakes/mocks.
- Purely theoretical weaknesses with no demonstrated impact, dependency CVEs with no reachable code path in this project, and misconfiguration of a deployment you control (see [docs/runbook.md](docs/runbook.md) for secure operation).
- Reports of behavior that is intentional and documented, such as the absence of a raw Discord proxy tool or the empty-guild-allowlist default.

## Threat model (what the design already assumes)

- **The bot token never leaves the host.** It is read from configuration and sent only to `https://discord.com/api/v10`; it is never exposed through a tool, resource, prompt, log, or audit record.
- **No raw Discord proxy.** There is no generic "call the API" tool; every action is a narrow, schema-validated tool behind the policy chain.
- **Confirmation tokens are bound to arguments.** A single-use token is tied to the caller, the tool name and a SHA-256 fingerprint of the exact arguments; changing an argument after issuance invalidates it.
- **Audit without message content.** Audit records capture principal, tool, guild, decision and error codes, not message bodies or secrets.

Reports that identify a violation of one of these properties are especially welcome.
