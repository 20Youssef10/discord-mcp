/** Background work: sending due announcements and taking daily member/presence snapshots. */
import type {
  AutomationJob,
  Clock,
  DiscordRestPort,
  Logger,
  Principal,
} from '@discord-mcp/contracts';
import { DiscordMcpError, sendMessage, toDiscordMcpError } from '@discord-mcp/contracts';
import type { AlertWebhook, AutomationService } from '@discord-mcp/automation';
import { MAX_ATTEMPTS } from '@discord-mcp/automation';
import { checkMentions } from '@discord-mcp/policy';
import type { PolicyEngine } from '@discord-mcp/policy';
import type { AuditService } from '@discord-mcp/audit';
import type { AnalyticsService } from '@discord-mcp/analytics';
import { dayKey } from '@discord-mcp/analytics';
import { runPermissionPreflight } from './permission-preflight.ts';
import { isAuthShapedError } from './executor.ts';

export interface RunnerDeps {
  readonly automation: AutomationService;
  readonly policy: PolicyEngine;
  readonly rest: DiscordRestPort;
  readonly analytics: AnalyticsService;
  readonly audit: AuditService;
  readonly logger: Logger;
  readonly clock: Clock;
  /**
   * Optional live principal lookup. Creator scopes are frozen when a job is scheduled; there is no
   * built-in credential store to re-authenticate against. When a deployment supplies this hook, a
   * job whose creator can no longer be resolved fails closed instead of posting.
   */
  readonly resolvePrincipal?: (principalId: string) => Promise<Principal | null>;
  /** Optional HMAC-signed webhook for dead-letter failures. */
  readonly alerts?: AlertWebhook;
}

export interface RunSummary {
  readonly claimed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly retried: number;
}

/**
 * Sends due announcements. Each job is re-authorized at execution time against the current policy,
 * guild/channel allowlists and the bot's Discord permissions. There is no live credential source to
 * re-authenticate the creator against: the scopes captured at scheduling time are frozen, so a
 * supplied `resolvePrincipal` hook is consulted and a creator that cannot be resolved fails closed.
 */
export class AutomationRunner {
  private readonly deps: RunnerDeps;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  async runDueJobs(limit = 20): Promise<RunSummary> {
    const jobs = await this.deps.automation.claimDue(limit);
    const summary = { claimed: jobs.length, succeeded: 0, failed: 0, retried: 0 };
    // The bot identity is stable for a run: learn it once and share it with every job's preflight.
    let botUserId: string | null = null;
    let identityError: unknown = null;
    if (jobs.length > 0) {
      try {
        botUserId = (await this.deps.rest.getBotIdentity()).id;
      } catch (error) {
        identityError = error;
        this.deps.logger.warn('could not verify the bot identity for this run', { error });
      }
    }
    for (const job of jobs) {
      try {
        if (!botUserId) {
          const outcome = await this.handleIdentityFailure(job, identityError);
          summary[outcome] += 1;
          continue;
        }
        const outcome = await this.runJob(job, botUserId);
        summary[outcome] += 1;
      } catch (error) {
        this.deps.logger.error('job crashed', { job_id: job.jobId, error });
        summary.failed += 1;
      }
    }
    return summary;
  }

  /**
   * A transient identity lookup failure is retried with backoff instead of failing every claimed
   * job permanently; a rejected token fails them with an auth error.
   */
  private async handleIdentityFailure(
    job: AutomationJob,
    error: unknown,
  ): Promise<'failed' | 'retried'> {
    const authFailure = isAuthShapedError(error);
    const code = authFailure ? 'DISCORD_AUTH_INVALID' : 'DISCORD_API_UNAVAILABLE';
    if (!authFailure && job.attemptCount < MAX_ATTEMPTS) {
      await this.deps.automation.scheduleRetry(job, code, 30_000 * 2 ** (job.attemptCount - 1));
      await this.record(job, 'denied', 'failed', code);
      return 'retried';
    }
    await this.deps.automation.markFailed(job, code);
    await this.deps.analytics.recordJob(job.guildId, 'failed');
    await this.record(job, 'denied', 'failed', code);
    return 'failed';
  }

  private async record(
    job: AutomationJob,
    decision: 'allowed' | 'denied',
    result: 'success' | 'failed',
    code: string | null,
  ) {
    await this.deps.audit.record({
      principalId: job.createdBy,
      toolName: 'discord_schedule_announcement',
      guildId: job.guildId,
      resourceId: job.channelId,
      riskLevel: 'write',
      decision,
      result,
      correlationId: `job:${job.jobId}`,
      metadata: { job_id: job.jobId, attempt: job.attemptCount, code },
    });
  }

  /** Marks a job permanently failed and emits the optional dead-letter alert. */
  private async terminalFailure(
    job: AutomationJob,
    code: string,
    decision: 'allowed' | 'denied',
  ): Promise<'failed'> {
    const { automation, analytics } = this.deps;
    await automation.markFailed(job, code);
    await analytics.recordJob(job.guildId, 'failed');
    await this.record(job, decision, 'failed', code);
    if (this.deps.alerts) {
      await this.deps.alerts.send({
        type: 'job_dead_letter',
        occurred_at: this.deps.clock.nowIso(),
        principal_id: job.createdBy,
        guild_id: job.guildId,
        job_id: job.jobId,
        error_code: code,
        correlation_id: `job:${job.jobId}`,
      });
    }
    return 'failed';
  }

  /**
   * Verifies that an event-linked job's Discord Scheduled Event still exists and still starts at
   * the expected time. Cancelled/deleted events cancel the job; reschedules push it to the new
   * time (coalesced) without posting a stale reminder.
   */
  private async checkEventBinding(job: AutomationJob): Promise<'ok' | 'removed' | 'rescheduled'> {
    if (!job.eventBinding) return 'ok';
    const binding = job.eventBinding;
    let event;
    try {
      event = await this.deps.rest.getScheduledEvent(job.guildId, binding.eventId);
    } catch (error) {
      if (error instanceof DiscordMcpError && error.code === 'NOT_FOUND') {
        await this.deps.automation.syncEventJobs(job.guildId, binding.eventId, null);
        return 'removed';
      }
      throw error;
    }
    if (event.status === 3 || event.status === 4) {
      await this.deps.automation.syncEventJobs(job.guildId, binding.eventId, null);
      return 'removed';
    }
    if (event.scheduled_start_time !== binding.originalStartTime) {
      await this.deps.automation.syncEventJobs(
        job.guildId,
        binding.eventId,
        event.scheduled_start_time,
      );
      return 'rescheduled';
    }
    return 'ok';
  }

  private async runJob(
    job: AutomationJob,
    botUserId: string,
  ): Promise<'succeeded' | 'failed' | 'retried'> {
    const { policy, rest, automation, analytics } = this.deps;
    const eventState = await this.checkEventBinding(job);
    if (eventState !== 'ok') return 'succeeded';

    let principal: Principal = {
      id: job.createdBy,
      kind: job.createdByKind,
      scopes: job.createdByScopes,
    };
    // Frozen creator scopes cannot be re-authenticated without a live credential source. If the
    // deployment supplies one, re-resolve the creator and fail closed when it is gone.
    if (this.deps.resolvePrincipal) {
      const current = await this.deps.resolvePrincipal(job.createdBy);
      if (!current || current.scopes.length === 0) {
        return this.terminalFailure(job, 'UNAUTHENTICATED', 'denied');
      }
      principal = current;
    }
    const outcome = await policy.evaluate({
      principal,
      tool: sendMessage,
      guildId: job.guildId,
      channelId: job.channelId,
    });
    if (!outcome.ok) {
      return this.terminalFailure(job, outcome.code, 'denied');
    }
    const mentions = job.payload.allowedMentions;
    const verdict = checkMentions(
      {
        content: job.payload.content,
        embeds: job.payload.embeds,
        allowedMentions: {
          parse: mentions.parse,
          users: mentions.users,
          roles: mentions.roles,
          repliedUser: mentions.repliedUser,
        },
      },
      policy.massMentionMode,
    );
    if (!verdict.ok) {
      return this.terminalFailure(job, 'MASS_MENTION_DENIED', 'denied');
    }
    // Background jobs have no interactive caller to surface a 403 to: verify the bot's Discord
    // permissions before sending and fail the job instead of posting.
    try {
      await runPermissionPreflight(
        sendMessage,
        { channel_id: job.channelId, embeds: job.payload.embeds },
        {
          rest,
          botUserId,
          guildId: job.guildId,
          channelId: job.channelId,
          resolvedChannel: null,
        },
      );
    } catch (error) {
      const mapped = toDiscordMcpError(error, {
        code: 'DISCORD_PERMISSION_MISSING',
        message: 'The bot lacks the Discord permissions needed to send this announcement.',
      });
      return this.terminalFailure(job, mapped.code, 'denied');
    }
    try {
      await rest.sendMessage({
        channelId: job.channelId,
        content: job.payload.content || undefined,
        embeds: job.payload.embeds,
        allowedMentions: verdict.allowedMentions,
      });
      if (job.recurrence) {
        await automation.completeRecurring(job);
      } else {
        await automation.markSucceeded(job);
      }
      await analytics.recordJob(job.guildId, 'succeeded');
      await analytics.recordMessageSent(job.guildId);
      await this.record(job, 'allowed', 'success', null);
      return 'succeeded';
    } catch (error) {
      const mapped = toDiscordMcpError(error, {
        code: 'INTERNAL',
        message: 'Unexpected error while sending.',
        retryable: true,
      });
      if (mapped.retryable && job.attemptCount < MAX_ATTEMPTS) {
        await automation.scheduleRetry(job, mapped.code, 30_000 * 2 ** (job.attemptCount - 1));
        await this.record(job, 'allowed', 'failed', mapped.code);
        return 'retried';
      }
      return this.terminalFailure(job, mapped.code, 'allowed');
    }
  }
}

/** Records one member/presence snapshot per guild per UTC day. */
export class DailySnapshots {
  private readonly rest: DiscordRestPort;
  private readonly analytics: AnalyticsService;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private lastDay: string | null = null;

  constructor(deps: Pick<RunnerDeps, 'rest' | 'analytics' | 'logger' | 'clock'>) {
    this.rest = deps.rest;
    this.analytics = deps.analytics;
    this.logger = deps.logger;
    this.clock = deps.clock;
  }

  /** Runs at most once per UTC day; returns the number of guilds sampled (0 when skipped). */
  async runIfDue(guildIds: readonly string[]): Promise<number> {
    const today = dayKey(this.clock.now());
    if (this.lastDay === today) return 0;
    let sampled = 0;
    for (const guildId of guildIds) {
      try {
        await this.analytics.snapshotFromGuild(
          await this.rest.getGuild(guildId, { withCounts: true }),
        );
        sampled += 1;
      } catch (error) {
        this.logger.warn('daily snapshot failed', { guild_id: guildId, error });
      }
    }
    // Only advance the day when at least one guild was sampled (or there was nothing to sample).
    // A total failure must be retried on the next tick instead of being silently skipped.
    if (sampled > 0 || guildIds.length === 0) this.lastDay = today;
    return sampled;
  }
}

export { DiscordMcpError };
