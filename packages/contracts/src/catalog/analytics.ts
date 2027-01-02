import { z } from 'zod/v4';
import { GuildId, defineTool } from './common.ts';

/** Metrics the activity summary can return. Names match the counters written by the server. */
export const ANALYTICS_METRICS = [
  'tool_calls',
  'messages_sent',
  'jobs_scheduled',
  'jobs_succeeded',
  'jobs_failed',
  'jobs_cancelled',
  'api_errors',
  'rate_limited',
  'channel_events',
  'role_events',
  'scheduled_event_changes',
  'member_events',
  'ban_events',
  'thread_events',
  'boost_changes',
  'approximate_member_count',
  'approximate_presence_count',
] as const;

export type AnalyticsMetric = (typeof ANALYTICS_METRICS)[number];

/** Widest window the summary accepts, in days. */
export const MAX_SUMMARY_RANGE_DAYS = 366;
/** Longest growth window, in days. */
export const MAX_GROWTH_DAYS = 365;

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine(
    (value) => {
      const parsed = new Date(`${value}T00:00:00Z`);
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    },
    { message: 'not a real calendar date' },
  );

const Granularity = z.enum(['day', 'week', 'month']);
const DAY_MS = 24 * 60 * 60 * 1000;

const dateRange = (from: string, to: string) =>
  Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);

const DataPoint = z.object({
  bucket: z
    .string()
    .describe(
      'Start of the bucket: an ISO date (day), a Monday (week) or the first day of a month',
    ),
  value: z.number(),
});

const MetricSeries = z.object({
  metric: z.enum(ANALYTICS_METRICS),
  data_points: z.array(DataPoint),
  total: z.number().describe('Sum of the series in the window'),
});

export const getActivitySummary = defineTool({
  name: 'discord_get_activity_summary',
  title: 'Get activity summary',
  description:
    "Returns time series of this server's own activity for one guild: tool calls, messages sent by the bot, " +
    'scheduled jobs, Discord API errors and rate limits, structural changes seen by the Gateway, and daily member ' +
    'and presence counts. Data starts when the server was first used with the guild; a series with no data ' +
    'is returned empty and the note field says so.',
  risk: 'read',
  scopes: ['discord.analytics.read'],
  minProfile: 'read_only',
  requiresConfirmation: false,
  featureFlag: null,
  input: z
    .object({
      guild_id: GuildId,
      from: IsoDate.describe('First day of the window, inclusive'),
      to: IsoDate.describe('Last day of the window, inclusive'),
      granularity: Granularity.default('day'),
      metrics: z
        .array(z.enum(ANALYTICS_METRICS))
        .min(1)
        .optional()
        .describe('Defaults to every metric'),
    })
    .refine((value) => dateRange(value.from, value.to) >= 0, {
      message: 'from must not be after to',
    })
    .refine((value) => dateRange(value.from, value.to) < MAX_SUMMARY_RANGE_DAYS * DAY_MS, {
      message: `the window must be at most ${MAX_SUMMARY_RANGE_DAYS} days`,
    }),
  output: z.object({
    guild_id: GuildId,
    from: IsoDate,
    to: IsoDate,
    granularity: Granularity,
    metrics: z.array(MetricSeries),
    buckets: z.number().int().describe('Number of buckets in the window'),
    anomalies: z
      .array(
        z.object({
          metric: z.enum(ANALYTICS_METRICS),
          day: IsoDate,
          value: z.number(),
          baseline_mean: z.number(),
          baseline_days: z.number().int(),
          ratio: z.number(),
        }),
      )
      .describe('Days whose counter exceeded twice the previous 7-day baseline (spike detector)'),
    note: z.string().describe('Data availability notes; empty when every series is complete'),
  }),
});

const Snapshot = z.object({
  date: IsoDate,
  approximate_member_count: z.number().int().optional(),
  approximate_presence_count: z.number().int().optional(),
});

export const getGrowthSummary = defineTool({
  name: 'discord_get_growth_summary',
  title: 'Get growth summary',
  description:
    "Compares the guild's approximate member and present-member counts between the start and the end of a " +
    "window, using the daily snapshots this server records from the Discord API. Numbers are Discord's " +
    'approximations, not exact counts.',
  risk: 'read',
  scopes: ['discord.analytics.read'],
  minProfile: 'read_only',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    guild_id: GuildId,
    days: z
      .number()
      .int()
      .min(1)
      .max(MAX_GROWTH_DAYS)
      .default(30)
      .describe(`Window length in days, 1-${MAX_GROWTH_DAYS}`),
    compare_to_previous: z
      .boolean()
      .default(true)
      .describe('Also report the change of the equally long window before this one'),
  }),
  output: z.object({
    guild_id: GuildId,
    window_days: z.number().int(),
    snapshots: z.array(Snapshot),
    first_snapshot_date: IsoDate.nullable(),
    last_snapshot_date: IsoDate.nullable(),
    member_delta: z.number().int().nullable(),
    presence_delta: z.number().int().nullable(),
    previous_member_delta: z.number().int().nullable(),
    previous_presence_delta: z.number().int().nullable(),
    note: z.string(),
  }),
});

export type GetActivitySummaryInput = z.infer<typeof getActivitySummary.input>;
export type GetActivitySummaryOutput = z.infer<typeof getActivitySummary.output>;
export type GetGrowthSummaryInput = z.infer<typeof getGrowthSummary.input>;
export type GetGrowthSummaryOutput = z.infer<typeof getGrowthSummary.output>;
