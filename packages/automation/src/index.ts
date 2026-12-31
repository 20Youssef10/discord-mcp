/**
 * Scheduled announcements: validation, idempotent scheduling, cancellation and state transitions.
 * The actual sending lives in `core` (it needs the policy engine and the REST port).
 */
import { createHash } from 'node:crypto';
import type {
  AnnouncementPayload,
  AutomationJob,
  AutomationJobStore,
  Clock,
  IdGenerator,
  JobStatus,
  Logger,
  ToolOutput,
} from '@discord-mcp/contracts';
import { DiscordMcpError } from '@discord-mcp/contracts';
import type { scheduleAnnouncement } from '@discord-mcp/contracts';
import { stableStringify } from '@discord-mcp/policy';

export type JobView = ToolOutput<typeof scheduleAnnouncement>['job'];
export type CreatorKind = 'local' | 'static' | 'oidc';

export const MAX_ATTEMPTS = 3;

export interface ScheduleInput {
  readonly guildId: string;
  readonly channelId: string;
  readonly createdBy: string;
  readonly createdByKind: CreatorKind;
  readonly createdByScopes: readonly string[];
  readonly runAt: string;
  readonly payload: AnnouncementPayload;
  readonly idempotencyKey?: string;
}

export interface AutomationDeps {
  readonly store: AutomationJobStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly maxScheduleAheadHours: number;
}

export function toJobView(job: AutomationJob): JobView {
  return {
    job_id: job.jobId,
    guild_id: job.guildId,
    channel_id: job.channelId,
    run_at: job.runAt,
    status: job.status,
    created_by: job.createdBy,
    attempt_count: job.attemptCount,
    last_error_code: job.lastErrorCode,
    content_preview: (job.payload.content ?? '').slice(0, 80),
    idempotency_key: job.idempotencyKey,
    created_at: job.createdAt,
  };
}

export class AutomationService {
  private readonly store: AutomationJobStore;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly logger: Logger;
  private readonly maxScheduleAheadHours: number;

  constructor(deps: AutomationDeps) {
    this.store = deps.store;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
    this.maxScheduleAheadHours = deps.maxScheduleAheadHours;
  }

  async schedule(input: ScheduleInput): Promise<{ job: AutomationJob; created: boolean }> {
    const now = this.clock.now();
    const runAt = Date.parse(input.runAt);
    if (!Number.isFinite(runAt) || runAt <= now.getTime()) {
      throw new DiscordMcpError('VALIDATION_FAILED', 'run_at must be a time in the future.');
    }
    const maxAheadMs = this.maxScheduleAheadHours * 3_600_000;
    if (runAt - now.getTime() > maxAheadMs) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        `run_at is more than ${this.maxScheduleAheadHours} hours ahead, which this server does not allow.`,
      );
    }
    const idempotencyKey =
      input.idempotencyKey ??
      createHash('sha256')
        .update(
          stableStringify([
            input.guildId,
            input.channelId,
            input.createdBy,
            new Date(runAt).toISOString(),
            input.payload.content,
            input.payload.embeds,
            input.payload.allowedMentions,
          ]),
        )
        .digest('hex')
        .slice(0, 40);
    const nowIso = now.toISOString();
    const job: AutomationJob = {
      jobId: this.ids.newId(),
      guildId: input.guildId,
      channelId: input.channelId,
      createdBy: input.createdBy,
      createdByKind: input.createdByKind,
      createdByScopes: [...input.createdByScopes],
      runAt: new Date(runAt).toISOString(),
      status: 'pending',
      payload: input.payload,
      idempotencyKey,
      attemptCount: 0,
      lastErrorCode: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const inserted = await this.store.insert(job);
    this.logger.info('announcement scheduled', {
      job_id: inserted.job.jobId,
      guild_id: job.guildId,
      channel_id: job.channelId,
      run_at: job.runAt,
      created: inserted.inserted,
    });
    return { job: inserted.job, created: inserted.inserted };
  }

  async get(jobId: string): Promise<AutomationJob> {
    const job = await this.store.get(jobId);
    if (!job) throw new DiscordMcpError('NOT_FOUND', 'No announcement job has this ID.');
    return job;
  }

  list(filter: { guildId?: string; status?: JobStatus; limit: number }): Promise<AutomationJob[]> {
    return this.store.list(filter);
  }

  /** Only the creator (or a caller holding the wildcard scope) may cancel, and only while pending. */
  async cancel(
    jobId: string,
    principalId: string,
    isWildcardCaller: boolean,
  ): Promise<AutomationJob> {
    const job = await this.get(jobId);
    if (job.status !== 'pending') {
      throw new DiscordMcpError(
        'JOB_NOT_CANCELLABLE',
        `This job is already ${job.status} and can no longer be cancelled.`,
        { details: { status: job.status } },
      );
    }
    if (job.createdBy !== principalId && !isWildcardCaller) {
      throw new DiscordMcpError(
        'FORBIDDEN',
        'Only the caller who scheduled this job can cancel it.',
      );
    }
    const updated = await this.store.cancelPending(jobId, this.clock.nowIso());
    if (!updated) {
      const current = await this.get(jobId);
      throw new DiscordMcpError(
        'JOB_NOT_CANCELLABLE',
        `This job is already ${current.status} and can no longer be cancelled.`,
        { details: { status: current.status } },
      );
    }
    return updated;
  }

  claimDue(limit: number): Promise<AutomationJob[]> {
    return this.store.claimDue(this.clock.nowIso(), limit);
  }

  async markSucceeded(job: AutomationJob): Promise<void> {
    await this.store.update(
      { ...job, status: 'succeeded', updatedAt: this.clock.nowIso() },
      { ifStatus: 'running' },
    );
  }

  async markFailed(job: AutomationJob, errorCode: string): Promise<void> {
    await this.store.update(
      {
        ...job,
        status: 'failed',
        lastErrorCode: errorCode,
        updatedAt: this.clock.nowIso(),
      },
      { ifStatus: 'running' },
    );
  }

  /** Puts a transiently failed job back to pending with backoff, or fails it after the last attempt. */
  async scheduleRetry(job: AutomationJob, errorCode: string, delayMs: number): Promise<void> {
    if (job.attemptCount >= MAX_ATTEMPTS) {
      await this.markFailed(job, errorCode);
      return;
    }
    const retryAt = new Date(this.clock.now().getTime() + delayMs).toISOString();
    await this.store.update(
      {
        ...job,
        status: 'pending',
        runAt: retryAt,
        lastErrorCode: errorCode,
        updatedAt: this.clock.nowIso(),
      },
      { ifStatus: 'running' },
    );
  }

  async purgeExpired(retentionDays: number): Promise<number> {
    const cutoff = new Date(this.clock.now().getTime() - retentionDays * 86_400_000).toISOString();
    return this.store.purgeTerminalBefore(cutoff);
  }
}
