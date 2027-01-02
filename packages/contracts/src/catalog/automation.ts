import { z } from 'zod/v4';
import {
  AllowedMentionsInputSchema,
  ChannelId,
  CompactFlag,
  EmbedsInput,
  EventId,
  GuildId,
  IsoDateTime,
  JobStatusSchema,
  JobView,
  MAX_EMBED_TOTAL_CHARS,
  MessageContentInput,
  RecurrenceView,
  embedTotalCharacters,
  defineTool,
} from './common.ts';

export const IdempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,128}$/, 'use 8-128 characters: letters, digits, "_" or "-"')
  .describe(
    'Your own key for this job; repeating a call with the same key returns the existing job instead of scheduling a second one',
  );

export const RecurrenceInput = RecurrenceView.extend({
  timezone: z
    .string()
    .min(1)
    .max(64)
    .describe('IANA timezone for cron evaluation, e.g. Europe/London or America/New_York'),
  expression: z
    .string()
    .max(100)
    .optional()
    .describe(
      '5-field local-time cron: minute hour day-of-month month day-of-week; use ? for DOM or DOW',
    ),
});

const EventOffset = z
  .number()
  .int()
  .min(-10080)
  .max(10080)
  .describe(
    'Minutes relative to the scheduled event start; negative means before, e.g. -1440 for T-24h and -60 for T-1h',
  );

const JobContent = z
  .object({
    content: MessageContentInput.optional(),
    embeds: EmbedsInput.optional(),
  })
  .refine((value) => Boolean(value.content || value.embeds?.length), {
    message: 'pass content, embeds or both',
  })
  .refine((value) => embedTotalCharacters(value.embeds ?? []) <= MAX_EMBED_TOTAL_CHARS, {
    message: `the embeds exceed ${MAX_EMBED_TOTAL_CHARS} characters in total`,
  });

export const scheduleAnnouncement = defineTool({
  name: 'discord_schedule_announcement',
  title: 'Schedule announcement',
  description:
    "Schedules a message to be posted by the bot at a future time (at most 720 hours ahead, or the operator's " +
    'limit). Pass run_at for a one-shot announcement, recurrence for a repeating schedule (5-field cron or ' +
    'interval_hours with an IANA timezone and optional max_runs/ends_at), or event_id with offset_minutes ' +
    'for an event-linked reminder (for example T-24h or T-1h). Recurring jobs re-authorize on every run and ' +
    'coalesce on recovery: after downtime, only the most recent missed occurrence fires once. Event-linked jobs ' +
    'are cancelled when their event is cancelled/deleted and rescheduled when the event time changes. ' +
    'The channel must be on the server allowlist; mass mentions are rejected unless the operator allowed them.',
  risk: 'write',
  scopes: ['discord.automation.write', 'discord.messages.write'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z
    .object({
      guild_id: GuildId,
      channel_id: ChannelId,
      run_at: IsoDateTime.optional().describe(
        'First run time (ISO 8601, with offset); required unless recurrence or event_id is given',
      ),
      recurrence: RecurrenceInput.optional().describe(
        'Repeating schedule (cron or interval_hours); mutually exclusive with run_at and event_id',
      ),
      event_id: EventId.optional().describe(
        'Discord scheduled event to bind this announcement to (requires offset_minutes)',
      ),
      offset_minutes: EventOffset.optional(),
      content: MessageContentInput.optional(),
      embeds: EmbedsInput.optional(),
      allowed_mentions: AllowedMentionsInputSchema.optional(),
      idempotency_key: IdempotencyKey.optional(),
    })
    .refine((value) => Boolean(value.content || value.embeds?.length), {
      message: 'pass content, embeds or both',
    })
    .refine((value) => embedTotalCharacters(value.embeds ?? []) <= MAX_EMBED_TOTAL_CHARS, {
      message: `the embeds exceed ${MAX_EMBED_TOTAL_CHARS} characters in total`,
    })
    .refine(
      (value) =>
        (value.run_at !== undefined ? 1 : 0) +
          (value.recurrence !== undefined ? 1 : 0) +
          (value.event_id !== undefined ? 1 : 0) ===
        1,
      {
        message:
          'pass exactly one scheduling mode: run_at, recurrence, or event_id (+ offset_minutes)',
      },
    )
    .refine((value) => Boolean(value.event_id) === Boolean(value.offset_minutes), {
      message: 'event_id and offset_minutes must be passed together',
    })
    .refine((value) => value.recurrence?.kind !== 'cron' || Boolean(value.recurrence.expression), {
      message: 'recurrence.kind "cron" requires expression',
    })
    .refine(
      (value) =>
        value.recurrence?.kind !== 'interval_hours' ||
        (value.recurrence.interval_hours !== undefined &&
          Number.isInteger(value.recurrence.interval_hours)),
      { message: 'recurrence.kind "interval_hours" requires interval_hours (1-720)' },
    ),
  output: z.object({
    job: JobView,
    created: z.boolean().describe('False when the idempotency key matched an existing job'),
  }),
});

export const listAnnouncementJobs = defineTool({
  name: 'discord_list_announcement_jobs',
  title: 'List announcement jobs',
  description: 'Lists scheduled announcement jobs of one guild, soonest first.',
  risk: 'read',
  scopes: ['discord.automation.read'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    guild_id: GuildId,
    status: JobStatusSchema.optional().describe('Only jobs in this status'),
    channel_id: ChannelId.optional().describe('Only jobs announcing into this channel'),
    limit: z.number().int().min(1).max(100).default(25),
    compact: CompactFlag,
  }),
  output: z.object({
    guild_id: GuildId,
    jobs: z.array(
      z.union([
        JobView,
        z.object({ job_id: z.string(), status: JobStatusSchema, run_at: IsoDateTime }),
      ]),
    ),
    count: z.number().int(),
  }),
});

export const cancelAnnouncementJob = defineTool({
  name: 'discord_cancel_announcement_job',
  title: 'Cancel announcement job',
  description:
    'Cancels a scheduled announcement that has not started yet. Jobs that are running, succeeded, failed or already ' +
    'cancelled cannot be cancelled.',
  risk: 'write',
  scopes: ['discord.automation.write'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    guild_id: GuildId,
    job_id: z.string().min(1).max(128).describe('Job ID returned by discord_schedule_announcement'),
  }),
  output: z.object({ job: JobView }),
});

export const editAnnouncementJob = defineTool({
  name: 'discord_edit_announcement_job',
  title: 'Edit announcement job',
  description:
    'Updates a pending scheduled announcement without cancelling and recreating it: new content, embeds, allowed ' +
    'mentions, run time or channel. Only pending jobs can be edited and only by the caller who scheduled them ' +
    '(or a wildcard operator). The same content rules as scheduling apply, and the job is re-checked against ' +
    'policy when it runs.',
  risk: 'write',
  scopes: ['discord.automation.write'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z
    .object({
      guild_id: GuildId,
      job_id: z
        .string()
        .min(1)
        .max(128)
        .describe('Job ID returned by discord_schedule_announcement'),
      run_at: IsoDateTime.optional().describe(
        'New run time (ISO 8601, with time zone); must stay in the future',
      ),
      channel_id: ChannelId.optional().describe('Move the announcement to this channel'),
      recurrence: RecurrenceInput.nullable()
        .optional()
        .describe('New recurrence, or null to turn a recurring job into a one-shot job'),
      content: MessageContentInput.optional(),
      embeds: EmbedsInput.optional(),
      allowed_mentions: AllowedMentionsInputSchema.optional(),
    })
    .refine(
      (value) =>
        value.run_at !== undefined ||
        value.channel_id !== undefined ||
        value.recurrence !== undefined ||
        value.content !== undefined ||
        value.embeds !== undefined ||
        value.allowed_mentions !== undefined,
      { message: 'pass at least one field to change' },
    )
    .refine((value) => embedTotalCharacters(value.embeds ?? []) <= MAX_EMBED_TOTAL_CHARS, {
      message: `the embeds exceed ${MAX_EMBED_TOTAL_CHARS} characters in total`,
    }),
  output: z.object({ job: JobView, changed: z.array(z.string()) }),
});

export const retryAnnouncementJob = defineTool({
  name: 'discord_retry_announcement_job',
  title: 'Retry announcement job',
  description:
    'Requeues a permanently failed announcement job (dead letter) after the underlying problem was fixed, for ' +
    'example a channel that left the allowlist or a revoked permission. Only failed jobs can be retried; the ' +
    'attempt counter is reset. Only the caller who scheduled the job (or a wildcard operator) may retry it.',
  risk: 'write',
  scopes: ['discord.automation.write'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    guild_id: GuildId,
    job_id: z.string().min(1).max(128).describe('Job ID returned by discord_schedule_announcement'),
    run_at: IsoDateTime.optional().describe(
      'When to post after requeueing (ISO 8601, with time zone); defaults to about one minute from now',
    ),
  }),
  output: z.object({ job: JobView }),
});

export type ScheduleAnnouncementInput = z.infer<typeof scheduleAnnouncement.input>;
export type ScheduleAnnouncementOutput = z.infer<typeof scheduleAnnouncement.output>;
export type ListAnnouncementJobsOutput = z.infer<typeof listAnnouncementJobs.output>;
export type CancelAnnouncementJobOutput = z.infer<typeof cancelAnnouncementJob.output>;
export type EditAnnouncementJobOutput = z.infer<typeof editAnnouncementJob.output>;
export type RetryAnnouncementJobOutput = z.infer<typeof retryAnnouncementJob.output>;
export { JobContent };
