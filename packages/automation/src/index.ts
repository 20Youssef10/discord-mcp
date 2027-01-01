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
  EventBinding,
  IdGenerator,
  JobStatus,
  Logger,
  RecurrenceSpec,
  ToolOutput,
} from '@discord-mcp/contracts';
import { DiscordMcpError } from '@discord-mcp/contracts';
import type { scheduleAnnouncement } from '@discord-mcp/contracts';
import { stableStringify } from '@discord-mcp/policy';
import { nextOccurrence, validateRecurrence } from './recurrence.ts';

export * from './recurrence.ts';
export * from './alerts.ts';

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
  readonly recurrence?: RecurrenceSpec;
  readonly eventBinding?: EventBinding;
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
    run_count: job.runCount,
    last_error_code: job.lastErrorCode,
    content_preview: (job.payload.content ?? '').slice(0, 80),
    idempotency_key: job.idempotencyKey,
    ...(job.recurrence ? { recurrence: job.recurrence } : {}),
    ...(job.eventBinding
      ? {
          event_binding: {
            event_id: job.eventBinding.eventId,
            offset_minutes: job.eventBinding.offsetMinutes,
            original_start_time: job.eventBinding.originalStartTime,
          },
        }
      : {}),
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
            input.recurrence ?? null,
            input.eventBinding ?? null,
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
      runCount: 0,
      lastErrorCode: null,
      ...(input.recurrence ? { recurrence: input.recurrence } : {}),
      ...(input.eventBinding ? { eventBinding: input.eventBinding } : {}),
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

  /** Shared ownership gate for edit/retry: only the creator or a wildcard caller may touch a job. */
  private assertEditableBy(
    job: AutomationJob,
    principalId: string,
    isWildcardCaller: boolean,
  ): void {
    if (job.createdBy !== principalId && !isWildcardCaller) {
      throw new DiscordMcpError(
        'FORBIDDEN',
        'Only the caller who scheduled this job can modify it.',
      );
    }
  }

  /** Validates a run time exactly like scheduling does (future, within the operator's horizon). */
  private validateRunAt(runAt: string): string {
    const now = this.clock.now().getTime();
    const parsed = Date.parse(runAt);
    if (!Number.isFinite(parsed) || parsed <= now) {
      throw new DiscordMcpError('VALIDATION_FAILED', 'run_at must be a time in the future.');
    }
    const maxAheadMs = this.maxScheduleAheadHours * 3_600_000;
    if (parsed - now > maxAheadMs) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        `run_at is more than ${this.maxScheduleAheadHours} hours ahead, which this server does not allow.`,
      );
    }
    return new Date(parsed).toISOString();
  }

  /**
   * Updates a pending job in place. Ownership and status are checked, then the update is applied
   * atomically (ifStatus: 'pending'); a concurrent runner claim or cancellation surfaces as a
   * conflict instead of a lost update.
   */
  async editJob(
    jobId: string,
    caller: { readonly principalId: string; readonly isWildcardCaller: boolean },
    patch: {
      readonly channelId?: string;
      readonly runAt?: string;
      readonly recurrence?: RecurrenceSpec | null;
      readonly payload?: AnnouncementPayload;
    },
  ): Promise<{ job: AutomationJob; changed: string[] }> {
    const job = await this.get(jobId);
    if (job.status !== 'pending') {
      throw new DiscordMcpError(
        'JOB_NOT_EDITABLE',
        `This job is already ${job.status} and can no longer be edited.`,
        { details: { status: job.status } },
      );
    }
    this.assertEditableBy(job, caller.principalId, caller.isWildcardCaller);

    const changed: string[] = [];
    const updated: AutomationJob = { ...job };
    if (patch.channelId !== undefined && patch.channelId !== job.channelId) {
      updated.channelId = patch.channelId;
      changed.push('channel_id');
    }
    if (patch.runAt !== undefined) {
      const runAt = this.validateRunAt(patch.runAt);
      if (runAt !== job.runAt) {
        updated.runAt = runAt;
        changed.push('run_at');
      }
    }
    if (patch.recurrence !== undefined) {
      if (patch.recurrence === null) {
        if (updated.recurrence) {
          delete updated.recurrence;
          changed.push('recurrence');
        }
      } else {
        validateRecurrence(patch.recurrence, this.clock.now().getTime());
        if (stableStringify(patch.recurrence) !== stableStringify(updated.recurrence)) {
          updated.recurrence = patch.recurrence;
          changed.push('recurrence');
        }
      }
    }
    if (patch.payload !== undefined) {
      const payload = patch.payload;
      if (payload.content !== job.payload.content) changed.push('content');
      if (stableStringify(payload.embeds) !== stableStringify(job.payload.embeds))
        changed.push('embeds');
      if (stableStringify(payload.allowedMentions) !== stableStringify(job.payload.allowedMentions))
        changed.push('allowed_mentions');
      if (!payload.content && payload.embeds.length === 0) {
        throw new DiscordMcpError(
          'VALIDATION_FAILED',
          'The announcement must keep content, embeds or both.',
        );
      }
      updated.payload = payload;
    }
    if (changed.length === 0) return { job, changed: [] };

    updated.updatedAt = this.clock.nowIso();
    const applied = await this.store.update(updated, { ifStatus: 'pending' });
    if (!applied) {
      const current = await this.get(jobId);
      throw new DiscordMcpError(
        'JOB_NOT_EDITABLE',
        `This job is already ${current.status} and can no longer be edited.`,
        { details: { status: current.status } },
      );
    }
    this.logger.info('announcement job edited', {
      job_id: jobId,
      guild_id: updated.guildId,
      changed,
    });
    return { job: updated, changed: changed.sort() };
  }

  /**
   * Requeues a dead-letter (failed) job: attempt counter reset, run time now or caller-chosen.
   * `lastErrorCode` stays visible so the operator can still see why it died.
   */
  async retryJob(
    jobId: string,
    caller: { readonly principalId: string; readonly isWildcardCaller: boolean },
    runAt?: string,
  ): Promise<AutomationJob> {
    const job = await this.get(jobId);
    if (job.status !== 'failed') {
      throw new DiscordMcpError(
        'JOB_NOT_RETRYABLE',
        `Only failed jobs can be retried; this job is ${job.status}.`,
        { details: { status: job.status } },
      );
    }
    this.assertEditableBy(job, caller.principalId, caller.isWildcardCaller);
    const nextRunAt =
      runAt !== undefined
        ? this.validateRunAt(runAt)
        : new Date(this.clock.now().getTime() + 60_000).toISOString();
    const updated: AutomationJob = {
      ...job,
      status: 'pending',
      runAt: nextRunAt,
      attemptCount: 0,
      updatedAt: this.clock.nowIso(),
    };
    const applied = await this.store.update(updated, { ifStatus: 'failed' });
    if (!applied) {
      const current = await this.get(jobId);
      throw new DiscordMcpError(
        'JOB_NOT_RETRYABLE',
        `Only failed jobs can be retried; this job is ${current.status}.`,
        { details: { status: current.status } },
      );
    }
    this.logger.info('announcement job requeued', {
      job_id: jobId,
      guild_id: updated.guildId,
      run_at: updated.runAt,
    });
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

  /**
   * Advances a recurring job after a successful occurrence. `nextOccurrence` is computed from the
   * actual execution time, so missed ticks during downtime coalesce into one delivery on recovery.
   */
  async completeRecurring(job: AutomationJob): Promise<{ job: AutomationJob; completed: boolean }> {
    const nowIso = this.clock.nowIso();
    const runCount = job.runCount + 1;
    const next = job.recurrence ? nextOccurrence(job.recurrence, nowIso, runCount) : null;
    const updated: AutomationJob = next
      ? {
          ...job,
          status: 'pending',
          runAt: next,
          attemptCount: 0,
          runCount,
          updatedAt: nowIso,
        }
      : {
          ...job,
          status: 'succeeded',
          attemptCount: 0,
          runCount,
          updatedAt: nowIso,
        };
    await this.store.update(updated, { ifStatus: 'running' });
    return { job: updated, completed: next === null };
  }

  /**
   * Reconciles event-linked jobs when a Discord Scheduled Event is edited or deleted. A null
   * `startTimeIso` cancels every active linked job; a changed start time recomputes their run time
   * with coalescing (an already-imminent reminder fires once on recovery).
   */
  async syncEventJobs(
    guildId: string,
    eventId: string,
    startTimeIso: string | null,
  ): Promise<{ cancelled: number; rescheduled: number }> {
    const jobs = await this.store.list({ guildId, limit: 1000 });
    const nowMs = this.clock.now().getTime();
    const nowIso = this.clock.nowIso();
    let cancelled = 0;
    let rescheduled = 0;
    for (const job of jobs) {
      if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled')
        continue;
      if (job.eventBinding?.eventId !== eventId) continue;
      if (startTimeIso === null) {
        await this.store.update({ ...job, status: 'cancelled', updatedAt: nowIso });
        cancelled += 1;
        continue;
      }
      if (job.eventBinding.originalStartTime === startTimeIso) continue;
      const targetMs = Date.parse(startTimeIso) + job.eventBinding.offsetMinutes * 60_000;
      const runAt = new Date(
        Math.max(Number.isFinite(targetMs) ? targetMs : nowMs, nowMs),
      ).toISOString();
      await this.store.update(
        {
          ...job,
          status: 'pending',
          runAt,
          attemptCount: 0,
          eventBinding: { ...job.eventBinding, originalStartTime: startTimeIso },
          updatedAt: nowIso,
        },
        { ifStatus: job.status },
      );
      rescheduled += 1;
    }
    return { cancelled, rescheduled };
  }

  async purgeExpired(retentionDays: number): Promise<number> {
    const cutoff = new Date(this.clock.now().getTime() - retentionDays * 86_400_000).toISOString();
    return this.store.purgeTerminalBefore(cutoff);
  }
}
