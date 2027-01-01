/**
 * The tool executor: the one place where every tool call passes the authorization chain,
 * the confirmation gate and the Discord permission pre-flight before reaching a handler.
 */
import { randomBytes } from 'node:crypto';
import type {
  Clock,
  DiscordChannel,
  DiscordRestPort,
  FeatureFlag,
  IdGenerator,
  Logger,
  Principal,
  Profile,
  StoragePort,
  ToolDecision,
  ToolEnvelope,
  ToolInput,
  ToolOutput,
  ToolResult,
  ToolSpec,
} from '@discord-mcp/contracts';
import { DiscordMcpError, toDiscordMcpError } from '@discord-mcp/contracts';
import type { ConfirmationService, PolicyEngine } from '@discord-mcp/policy';
import { hasScope, stableStringify } from '@discord-mcp/policy';
import type { AuditService } from '@discord-mcp/audit';
import type { AnalyticsService } from '@discord-mcp/analytics';
import type { AlertWebhook, AutomationService } from '@discord-mcp/automation';
import { runPermissionPreflight } from './permission-preflight.ts';
import { challengeDetail } from './challenge.ts';

export interface ToolContext {
  readonly rest: DiscordRestPort;
  readonly principal: Principal;
  readonly guildId: string | null;
  readonly channelId: string | null;
  readonly profile: Profile;
  readonly flags: Readonly<Record<FeatureFlag, boolean>>;
  readonly messageContentEnabled: boolean;
  readonly correlationId: string;
  /** Fetched for channel-addressed tools, so handlers do not need a second lookup. */
  readonly resolvedChannel: DiscordChannel | null;
  readonly analytics: AnalyticsService;
  readonly automation: AutomationService;
  readonly policy: PolicyEngine;
  readonly audit: AuditService;
  readonly nowIso: string;
  readonly logger: Logger;
  readonly botUserId: string | null;
  readonly isChannelAllowed: (channelId: string) => boolean;
}

export type AnyHandler = (
  input: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<Record<string, unknown>>;

export interface HandlerEntry {
  readonly spec: ToolSpec;
  readonly handler: AnyHandler;
}

/** Pairs a tool spec with its handler; the handler's input and output are checked against the spec. */
export function defineHandler<S extends ToolSpec>(
  spec: S,
  handler: (input: ToolInput<S>, ctx: ToolContext) => Promise<ToolOutput<S>>,
): HandlerEntry {
  return { spec, handler: handler as unknown as AnyHandler };
}

export interface ExecutionResult {
  readonly envelope: ToolEnvelope;
  readonly isError: boolean;
  readonly decision: ToolDecision;
  readonly result: ToolResult;
  readonly guildId: string | null;
}

export interface ExecutorDeps {
  readonly handlers: readonly HandlerEntry[];
  readonly policy: PolicyEngine;
  readonly confirmations: ConfirmationService;
  readonly audit: AuditService;
  readonly analytics: AnalyticsService;
  readonly automation: AutomationService;
  readonly rest: DiscordRestPort;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly flags: Readonly<Record<FeatureFlag, boolean>>;
  readonly storage: StoragePort;
  /** Optional HMAC-signed webhook for destructive actions. */
  readonly alerts?: AlertWebhook;
  /** Per-principal action quotas; zero values disable the respective quota. */
  readonly quotas?: {
    readonly writesPerMinute: number;
    readonly destructivePerHour: number;
    readonly messagesPerMinute: number;
  };
  /** Inline confirmation tokens (default) or an operator-approved queue. */
  readonly confirmationMode?: 'inline' | 'queue';
  readonly approvalTtlSeconds?: number;
}

/** Tools addressed by channel only: the guild is learned from the channel before the policy runs. */
const CHANNEL_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'discord_add_reaction',
  'discord_bulk_delete_messages',
  'discord_crosspost_message',
  'discord_follow_announcement_channel',
  'discord_remove_reaction',
  'discord_get_channel',
  'discord_edit_channel',
  'discord_delete_channel',
  'discord_edit_channel_permissions',
  'discord_delete_channel_permission',
  'discord_list_archived_threads',
  'discord_update_thread',
  'discord_create_forum_post',
  'discord_create_poll',
  'discord_end_poll',
  'discord_get_poll_voters',
  'discord_create_invite',
  'discord_list_messages',
  'discord_get_message',
  'discord_get_message_context',
  'discord_search_channel_history',
  'discord_list_reactions',
  'discord_list_pinned_messages',
  'discord_unpin_message',
  'discord_send_message',
  'discord_edit_message',
  'discord_delete_message',
  'discord_create_thread',
  'discord_pin_message',
]);

function describeAction(spec: ToolSpec, args: Record<string, unknown>): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args))
    if (key !== 'confirmation_token') rest[key] = value;
  return `${spec.title}: ${stableStringify(rest)}`;
}

function errorEnvelope(error: DiscordMcpError): { envelope: ToolEnvelope; status: number | null } {
  const details = error.details as unknown as Record<string, unknown> | undefined;
  const status = typeof details?.status === 'number' ? details.status : null;
  return {
    envelope: {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(details ? { details } : {}),
      },
    },
    status,
  };
}

/** Discord's 401/403 failures mean the bot token cannot be trusted for identity purposes. */
export function isAuthShapedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    status?: unknown;
    code?: unknown;
    details?: unknown;
  };
  if (candidate.status === 401 || candidate.status === 403) return true;
  if (
    candidate.code === 'DISCORD_AUTH_INVALID' ||
    candidate.code === 401 ||
    candidate.code === 403
  ) {
    return true;
  }
  if (candidate.details && typeof candidate.details === 'object') {
    const details = candidate.details as { status?: unknown };
    if (details.status === 401 || details.status === 403) return true;
  }
  return false;
}

export class ToolExecutor {
  private readonly handlers: Map<string, HandlerEntry>;
  private readonly policy: PolicyEngine;
  private readonly confirmations: ConfirmationService;
  private readonly audit: AuditService;
  private readonly analytics: AnalyticsService;
  private readonly automation: AutomationService;
  private readonly rest: DiscordRestPort;
  private readonly ids: IdGenerator;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly flags: Readonly<Record<FeatureFlag, boolean>>;
  private readonly storage: StoragePort;
  private readonly alerts?: AlertWebhook;
  private readonly quotas?: ExecutorDeps['quotas'];
  private readonly confirmationMode: 'inline' | 'queue';
  private readonly approvalTtlSeconds: number;
  private botUserId: string | null = null;

  constructor(deps: ExecutorDeps) {
    this.handlers = new Map(deps.handlers.map((entry) => [entry.spec.name, entry]));
    this.policy = deps.policy;
    this.confirmations = deps.confirmations;
    this.audit = deps.audit;
    this.analytics = deps.analytics;
    this.automation = deps.automation;
    this.rest = deps.rest;
    this.ids = deps.ids;
    this.clock = deps.clock;
    this.logger = deps.logger;
    this.flags = deps.flags;
    this.storage = deps.storage;
    this.alerts = deps.alerts;
    this.quotas = deps.quotas;
    this.confirmationMode = deps.confirmationMode ?? 'inline';
    this.approvalTtlSeconds = deps.approvalTtlSeconds ?? 900;
  }

  /** Every registered spec, in catalog (alphabetical) order. */
  specs(): ToolSpec[] {
    return [...this.handlers.values()]
      .map((entry) => entry.spec)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Tools this deployment may *list*: feature flag, profile ceiling and (when supplied) caller
   * scopes. This is a visibility filter only — `PolicyEngine.evaluate` and the executor remain the
   * authorization boundary. Passing no scopes keeps the historical, scope-agnostic behavior.
   */
  listable(
    profile: Profile,
    profileRank: Readonly<Record<Profile, number>>,
    scopes?: readonly string[],
    principalKind?: Principal['kind'],
  ): ToolSpec[] {
    return this.specs().filter((spec) => {
      if (
        spec.featureFlag &&
        spec.featureFlag !== 'messageContent' &&
        !this.flags[spec.featureFlag]
      ) {
        return false;
      }
      if (profileRank[spec.minProfile] > profileRank[profile]) return false;
      if (
        scopes !== undefined &&
        !hasScope(scopes, spec.scopes, {
          allowWildcard: scopes.includes('*') && principalKind !== 'oidc',
        })
      ) {
        return false;
      }
      return true;
    });
  }

  /**
   * Learns the bot id on first use and caches successes only. Failures are never cached: a later
   * call may retry. A single immediate retry is allowed for transient (non-auth) failures.
   */
  private async ensureBotIdentity(): Promise<string> {
    if (this.botUserId) return this.botUserId;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        this.botUserId = (await this.rest.getBotIdentity()).id;
        return this.botUserId;
      } catch (error) {
        lastError = error;
        // A rejected token is deterministic: do not spend the retry on it.
        if (isAuthShapedError(error)) break;
      }
    }
    const authFailure = isAuthShapedError(lastError);
    const code = authFailure ? 'DISCORD_AUTH_INVALID' : 'DISCORD_API_UNAVAILABLE';
    throw new DiscordMcpError(
      code,
      authFailure
        ? 'Discord rejected the bot credentials, so the bot identity could not be verified.'
        : 'Discord is unavailable, so the bot identity could not be verified.',
      { cause: lastError, retryable: !authFailure },
    );
  }

  async execute(
    principal: Principal,
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<ExecutionResult> {
    const correlationId = this.ids.newId();
    const startedAt = this.clock.now().getTime();
    const entry = this.handlers.get(toolName);
    const notFound = (name: string): ExecutionResult => ({
      envelope: {
        ok: false,
        error: { code: 'NOT_FOUND', message: `Unknown tool ${name}.`, retryable: false },
      },
      isError: true,
      decision: 'denied',
      result: 'rejected',
      guildId: null,
    });
    if (!entry) {
      await this.audit.record({
        principalId: principal.id,
        toolName,
        guildId: null,
        resourceId: null,
        riskLevel: 'read',
        decision: 'denied',
        result: 'rejected',
        correlationId,
        metadata: { code: 'NOT_FOUND' },
      });
      await this.analytics.recordToolCall(null, { ok: false, code: 'NOT_FOUND' });
      return notFound(toolName);
    }
    const { spec } = entry;
    let decision: ToolDecision = 'allowed';
    let result: ToolResult = 'success';
    let guildId: string | null = null;
    let channelId: string | null = null;
    let resourceId: string | null = null;
    let discordStatus: number | null = null;
    let profile: Profile | null = null;
    let envelope: ToolEnvelope;
    let code: string | null = null;
    let dryRun = false;

    try {
      const parsed = spec.input.safeParse(rawArgs);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ');
        throw new DiscordMcpError(
          'VALIDATION_FAILED',
          `Invalid arguments: ${issues.slice(0, 400)}`,
        );
      }
      const args = parsed.data as Record<string, unknown>;
      guildId = typeof args.guild_id === 'string' ? args.guild_id : null;
      channelId = typeof args.channel_id === 'string' ? args.channel_id : null;
      resourceId =
        channelId ??
        guildId ??
        (typeof args.message_id === 'string'
          ? args.message_id
          : typeof args.user_id === 'string'
            ? args.user_id
            : typeof args.role_id === 'string'
              ? args.role_id
              : typeof args.event_id === 'string'
                ? args.event_id
                : typeof args.job_id === 'string'
                  ? args.job_id
                  : null);

      // Learn the guild of channel-addressed tools before any policy decision. The caller's
      // scopes, profile ceiling and feature flags are checked first so an unauthorized caller
      // cannot probe channel existence or spend Discord rate limit on the lookup.
      let resolvedChannel: DiscordChannel | null = null;
      if (CHANNEL_ONLY_TOOLS.has(spec.name)) {
        if (!channelId) throw new DiscordMcpError('VALIDATION_FAILED', 'channel_id is required.');
        const pre = await this.policy.evaluate({
          principal,
          tool: spec,
          guildId: null,
          channelId: null,
        });
        if (!pre.ok) {
          decision = 'denied';
          throw new DiscordMcpError(pre.code, pre.message, { details: pre.details });
        }
        resolvedChannel = await this.rest.getChannel(channelId);
        if (!resolvedChannel.guild_id) {
          throw new DiscordMcpError(
            'VALIDATION_FAILED',
            'This channel is not inside a guild; DMs are not supported.',
          );
        }
        guildId = resolvedChannel.guild_id;
      } else if (
        (spec.name === 'discord_list_invites' || spec.name === 'discord_list_webhooks') &&
        channelId &&
        !guildId
      ) {
        const pre = await this.policy.evaluate({
          principal,
          tool: spec,
          guildId: null,
          channelId: null,
        });
        if (!pre.ok) {
          decision = 'denied';
          throw new DiscordMcpError(pre.code, pre.message, { details: pre.details });
        }
        resolvedChannel = await this.rest.getChannel(channelId);
        if (!resolvedChannel.guild_id) {
          throw new DiscordMcpError('VALIDATION_FAILED', 'This channel is not inside a guild.');
        }
        guildId = resolvedChannel.guild_id;
      } else if (
        (spec.name === 'discord_schedule_announcement' ||
          spec.name === 'discord_edit_announcement_job') &&
        channelId &&
        guildId
      ) {
        const pre = await this.policy.evaluate({
          principal,
          tool: spec,
          guildId,
          channelId,
        });
        if (!pre.ok) {
          decision = 'denied';
          throw new DiscordMcpError(pre.code, pre.message, { details: pre.details });
        }
        resolvedChannel = await this.rest.getChannel(channelId);
        if (resolvedChannel.guild_id !== guildId) {
          throw new DiscordMcpError(
            'VALIDATION_FAILED',
            'The channel belongs to a different guild than guild_id.',
          );
        }
      }

      const outcome = await this.policy.evaluate({ principal, tool: spec, guildId, channelId });
      if (!outcome.ok) {
        decision = 'denied';
        throw new DiscordMcpError(outcome.code, outcome.message, { details: outcome.details });
      }
      profile = outcome.profile;

      // Write paths need a verified bot identity before any state is touched. Fail here (and audit
      // it as denied) rather than letting a handler skip checks because the id is unknown. Read
      // tools never require it; they reuse a cached id only when one is already available.
      let botUserId: string | null = this.botUserId;
      if (spec.risk !== 'read') {
        try {
          botUserId = await this.ensureBotIdentity();
        } catch (error) {
          decision = 'denied';
          throw error;
        }
      }

      const ctx: ToolContext = {
        rest: this.rest,
        principal,
        guildId,
        channelId,
        profile: outcome.profile,
        flags: this.flags,
        messageContentEnabled: this.flags.messageContent,
        correlationId,
        resolvedChannel,
        analytics: this.analytics,
        automation: this.automation,
        policy: this.policy,
        audit: this.audit,
        nowIso: this.clock.nowIso(),
        logger: this.logger,
        botUserId,
        isChannelAllowed: (id: string) => this.policy.isChannelAllowed(id, outcome.guildConfig),
      };

      // Permission preflight runs before confirmation tokens are consumed or issued, so a
      // human-approved token is not burned by an action the bot cannot perform anyway.
      await runPermissionPreflight(spec, args, ctx);

      // A dry run is a pure preview. Policy, scopes, profile, flags, bot identity and the full
      // permission preflight above have all run — so a dry run proves the bot *can* act — but
      // nothing is mutated and no confirmation token is needed. Handlers branch on `dry_run` and
      // return a before/after diff instead of performing the action.
      dryRun = args.dry_run === true;

      if (spec.requiresConfirmation && !dryRun) {
        const token =
          typeof args.confirmation_token === 'string' ? args.confirmation_token : undefined;
        const fingerprint = stableStringify(
          Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'confirmation_token')),
        );
        if (!token) {
          decision = 'approval_required';
          result = 'rejected';
          if (this.confirmationMode === 'queue') {
            // Approval ids double as bearer confirmation tokens, so they are 128-bit random values.
            const approvalId = `appr_${randomBytes(16).toString('base64url')}`;
            const expiresAt = new Date(
              this.clock.now().getTime() + this.approvalTtlSeconds * 1000,
            ).toISOString();
            await this.storage.approvals.insert({
              approvalId,
              principalId: principal.id,
              toolName: spec.name,
              resourceFingerprint: fingerprint,
              expiresAt,
              status: 'pending',
              createdAt: this.clock.nowIso(),
            });
            const detail = challengeDetail(
              spec.name,
              args,
              resolvedChannel,
              this.clock.now().getTime(),
            );
            envelope = {
              ok: false,
              error: {
                code: 'CONFIRMATION_QUEUED',
                message:
                  `This action is waiting for operator approval (approval_id ${approvalId}). ` +
                  'An operator approves or rejects it through the admin API or approval CLI; then call ' +
                  `${spec.name} again with exactly the same arguments and confirmation_token set to the approval_id.`,
                retryable: true,
                details: { tool: spec.name, approval_id: approvalId, expires_at: expiresAt },
              },
              ...(detail.warnings?.length || detail.changes?.length
                ? {
                    confirmation: {
                      token: approvalId,
                      expires_at: expiresAt,
                      action: describeAction(spec, args),
                      arguments: args,
                      ...(detail.changes?.length ? { changes: [...detail.changes] } : {}),
                      ...(detail.warnings?.length ? { warnings: [...detail.warnings] } : {}),
                    },
                  }
                : {}),
            };
            code = 'CONFIRMATION_QUEUED';
          } else {
            const challenge = await this.confirmations.issue(principal.id, spec.name, args);
            const detail = challengeDetail(
              spec.name,
              args,
              resolvedChannel,
              this.clock.now().getTime(),
            );
            envelope = {
              ok: false,
              error: {
                code: 'CONFIRMATION_REQUIRED',
                message:
                  `This action needs confirmation by a human. Show the action to the user, then call ${spec.name} ` +
                  'again with exactly the same arguments and confirmation_token set to the challenge token.',
                retryable: false,
                details: { tool: spec.name },
              },
              confirmation: {
                token: challenge.token,
                expires_at: challenge.expiresAt,
                action: describeAction(spec, args),
                arguments: args,
                ...(detail.changes?.length ? { changes: [...detail.changes] } : {}),
                ...(detail.warnings?.length ? { warnings: [...detail.warnings] } : {}),
              },
            };
            code = 'CONFIRMATION_REQUIRED';
          }
        } else if (this.confirmationMode === 'queue') {
          const approval = await this.storage.approvals.get(token);
          if (
            !approval ||
            approval.principalId !== principal.id ||
            approval.toolName !== spec.name ||
            approval.resourceFingerprint !== fingerprint
          ) {
            decision = 'denied';
            throw new DiscordMcpError(
              'CONFIRMATION_INVALID',
              'No queued approval matches this caller, tool and arguments.',
            );
          }
          if (approval.status !== 'approved') {
            decision = 'denied';
            if (approval.status === 'pending') {
              throw new DiscordMcpError(
                'CONFIRMATION_QUEUED',
                'This approval request is still waiting for an operator to approve it.',
                { retryable: true, details: { approval_id: approval.approvalId } },
              );
            }
            throw new DiscordMcpError(
              approval.status === 'rejected' ? 'FORBIDDEN' : 'CONFIRMATION_EXPIRED',
              approval.status === 'rejected'
                ? 'The operator rejected this approval request.'
                : 'The approval is no longer valid (expired or already used).',
            );
          }
          const consumed = await this.storage.approvals.consume(token, this.clock.nowIso());
          if (!consumed) {
            decision = 'denied';
            throw new DiscordMcpError(
              'CONFIRMATION_EXPIRED',
              'The approval is no longer valid (expired or already used).',
            );
          }
        } else {
          const verdict = await this.confirmations.verify(principal.id, spec.name, args, token);
          if (!verdict.ok) {
            decision = 'denied';
            throw new DiscordMcpError(verdict.code, verdict.message);
          }
        }
        if (!token) {
          await this.record(
            spec,
            principal,
            decision,
            result,
            guildId,
            channelId,
            resourceId,
            discordStatus,
            correlationId,
            startedAt,
            profile,
            code,
          );
          return { envelope: envelope!, isError: true, decision, result, guildId };
        }
      }

      // Per-principal action quotas run after authorization and before any Discord call, so a
      // denied call costs no rate limit and is audited like any other denial.
      if (this.quotas && spec.risk !== 'read') {
        const checks: { group: string; windowSeconds: number; limit: number }[] = [];
        if (spec.risk === 'destructive' && this.quotas.destructivePerHour > 0) {
          checks.push({
            group: 'destructive',
            windowSeconds: 3600,
            limit: this.quotas.destructivePerHour,
          });
        }
        if (spec.scopes.includes('discord.messages.write') && this.quotas.messagesPerMinute > 0) {
          checks.push({
            group: 'messages',
            windowSeconds: 60,
            limit: this.quotas.messagesPerMinute,
          });
        }
        if (this.quotas.writesPerMinute > 0) {
          checks.push({
            group: 'writes',
            windowSeconds: 60,
            limit: this.quotas.writesPerMinute,
          });
        }
        for (const check of checks) {
          const verdict = await this.storage.quotas.consume({
            principalId: principal.id,
            actionGroup: check.group,
            windowSeconds: check.windowSeconds,
            limit: check.limit,
            nowIso: this.clock.nowIso(),
          });
          if (!verdict.allowed) {
            decision = 'denied';
            throw new DiscordMcpError(
              'QUOTA_EXCEEDED',
              `The caller exceeded the ${check.group} quota (${check.limit} per ${check.windowSeconds}s). Retry after ${verdict.resetAt}.`,
              { retryable: true, details: { quota: check.group, reset_at: verdict.resetAt } },
            );
          }
        }
      }

      const data = await entry.handler(args, ctx);
      const valid = spec.output.safeParse(data);
      if (!valid.success) {
        this.logger.error('tool output failed validation', {
          tool: spec.name,
          correlation_id: correlationId,
          issues: valid.error.issues.map((issue) => issue.path.join('.')),
        });
        throw new DiscordMcpError(
          'INTERNAL',
          'The tool produced an unexpected result; check the server logs with the correlation id.',
        );
      }
      if (spec.risk === 'destructive' && this.alerts) {
        await this.alerts.send({
          type: 'destructive_action',
          occurred_at: this.clock.nowIso(),
          principal_id: principal.id,
          guild_id: guildId,
          tool: spec.name,
          correlation_id: correlationId,
        });
      }
      envelope = { ok: true, data: valid.data };
    } catch (error) {
      const mapped = toDiscordMcpError(error, {
        code: 'INTERNAL',
        message:
          'Unexpected server error. Retry, and check the server logs with the correlation id.',
        retryable: true,
      });
      if (decision === 'allowed') result = 'failed';
      const mappedEnvelope = errorEnvelope(mapped);
      envelope = mappedEnvelope.envelope;
      discordStatus = mappedEnvelope.status;
      this.logger.warn('tool call failed', {
        tool: spec.name,
        correlation_id: correlationId,
        code: mapped.code,
      });
    }
    code = envelope.ok ? null : (envelope.error?.code ?? null);
    await this.record(
      spec,
      principal,
      decision,
      result,
      guildId,
      channelId,
      resourceId,
      discordStatus,
      correlationId,
      startedAt,
      profile,
      code,
      dryRun,
    );
    return { envelope, isError: !envelope.ok, decision, result, guildId };
  }

  private async record(
    spec: ToolSpec,
    principal: Principal,
    decision: ToolDecision,
    result: ToolResult,
    guildId: string | null,
    channelId: string | null,
    resourceId: string | null,
    discordStatus: number | null,
    correlationId: string,
    startedAt: number,
    profile: Profile | null,
    code: string | null,
    dryRun = false,
  ): Promise<void> {
    await this.audit.record({
      principalId: principal.id,
      toolName: spec.name,
      guildId,
      resourceId,
      riskLevel: spec.risk,
      decision,
      result,
      discordStatus,
      correlationId,
      metadata: {
        profile,
        channel_id: channelId,
        code,
        ...(dryRun ? { dry_run: true } : {}),
        duration_ms: this.clock.now().getTime() - startedAt,
      },
    });
    await this.analytics.recordToolCall(guildId, {
      ok: result === 'success',
      code: code ?? undefined,
    });
  }
}
