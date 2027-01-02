/**
 * Analytics: daily counters per guild (UTC days) plus daily member/presence snapshots,
 * and the two summary tools built on them.
 */
import type {
  AnalyticsMetric,
  AnalyticsPointInput,
  AnalyticsStore,
  Clock,
  GetActivitySummaryOutput,
  GetGrowthSummaryOutput,
  Logger,
} from '@discord-mcp/contracts';
import { ANALYTICS_METRICS } from '@discord-mcp/contracts';

export type Granularity = 'day' | 'week' | 'month';

const DAY_MS = 86_400_000;

export function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(day: string, amount: number): string {
  return dayKey(new Date(Date.parse(`${day}T00:00:00Z`) + amount * DAY_MS));
}

/** First day of the bucket that contains `day`. */
export function bucketKey(day: string, granularity: Granularity): string {
  if (granularity === 'month') return `${day.slice(0, 7)}-01`;
  if (granularity === 'week') {
    const date = new Date(`${day}T00:00:00Z`);
    const mondayOffset = (date.getUTCDay() + 6) % 7;
    return addDays(day, -mondayOffset);
  }
  return day;
}

/** Every bucket between two ISO days (inclusive), in order. */
export function enumerateBuckets(from: string, to: string, granularity: Granularity): string[] {
  const buckets: string[] = [];
  let cursor = from;
  let guard = 0;
  while (cursor <= to && guard < 800) {
    const bucket = bucketKey(cursor, granularity);
    if (buckets[buckets.length - 1] !== bucket) buckets.push(bucket);
    cursor = addDays(cursor, 1);
    guard += 1;
  }
  return buckets;
}

export interface AnalyticsDeps {
  readonly store: AnalyticsStore;
  readonly clock: Clock;
  readonly logger: Logger;
}

export class AnalyticsService {
  private readonly store: AnalyticsStore;
  private readonly clock: Clock;
  private readonly logger: Logger;

  constructor(deps: AnalyticsDeps) {
    this.store = deps.store;
    this.clock = deps.clock;
    this.logger = deps.logger;
  }

  private async add(
    guildId: string,
    metricName: AnalyticsMetric,
    source: 'app_interaction' | 'gateway_event' | 'discord_api',
    value: number,
  ): Promise<void> {
    try {
      await this.store.add({
        guildId,
        dayUtc: dayKey(this.clock.now()),
        metricName,
        source,
        value,
        updatedAt: this.clock.nowIso(),
      });
    } catch (error) {
      this.logger.warn('analytics write failed', { metric: metricName, error });
    }
  }

  /** Counts a tool call and, when it failed against Discord, the error and rate-limit counters. */
  async recordToolCall(
    guildId: string | null,
    outcome: { readonly ok: boolean; readonly code?: string },
  ): Promise<void> {
    const scope = guildId ?? '-';
    await this.add(scope, 'tool_calls', 'app_interaction', 1);
    if (outcome.ok) return;
    const code = outcome.code ?? '';
    if (code === 'DISCORD_RATE_LIMITED')
      await this.add(scope, 'rate_limited', 'app_interaction', 1);
    if (code.startsWith('DISCORD_')) await this.add(scope, 'api_errors', 'app_interaction', 1);
  }

  recordMessageSent(guildId: string): Promise<void> {
    return this.add(guildId, 'messages_sent', 'app_interaction', 1);
  }

  recordJob(
    guildId: string,
    event: 'scheduled' | 'succeeded' | 'failed' | 'cancelled',
  ): Promise<void> {
    return this.add(guildId, `jobs_${event}`, 'app_interaction', 1);
  }

  recordGatewayEvent(
    guildId: string,
    kind: 'channel' | 'role' | 'scheduled_event' | 'member' | 'ban' | 'thread' | 'boost',
  ): Promise<void> {
    const metric =
      kind === 'channel'
        ? 'channel_events'
        : kind === 'role'
          ? 'role_events'
          : kind === 'member'
            ? 'member_events'
            : kind === 'ban'
              ? 'ban_events'
              : kind === 'thread'
                ? 'thread_events'
                : kind === 'boost'
                  ? 'boost_changes'
                  : 'scheduled_event_changes';
    return this.add(guildId, metric, 'gateway_event', 1);
  }

  /** Stores today's member and presence counts (or only the ones given). */
  async snapshot(
    guildId: string,
    counts: {
      readonly approximateMemberCount?: number;
      readonly approximatePresenceCount?: number;
    },
  ): Promise<void> {
    const day = dayKey(this.clock.now());
    const updatedAt = this.clock.nowIso();
    const points: AnalyticsPointInput[] = [];
    if (counts.approximateMemberCount !== undefined) {
      points.push({
        guildId,
        dayUtc: day,
        metricName: 'approximate_member_count',
        source: 'discord_api' as const,
        value: counts.approximateMemberCount,
        updatedAt,
      });
    }
    if (counts.approximatePresenceCount !== undefined) {
      points.push({
        guildId,
        dayUtc: day,
        metricName: 'approximate_presence_count',
        source: 'discord_api' as const,
        value: counts.approximatePresenceCount,
        updatedAt,
      });
    }
    if (points.length > 0) await this.store.setMany(points);
  }

  /** Captures a snapshot from a guild object fetched from Discord, without failing the caller. */
  async snapshotFromGuild(guild: {
    id: string;
    approximate_member_count?: number;
    approximate_presence_count?: number;
  }): Promise<void> {
    try {
      await this.snapshot(guild.id, {
        approximateMemberCount: guild.approximate_member_count,
        approximatePresenceCount: guild.approximate_presence_count,
      });
    } catch (error) {
      this.logger.warn('analytics snapshot failed', { guild_id: guild.id, error });
    }
  }

  async activitySummary(input: {
    readonly guildId: string;
    readonly from: string;
    readonly to: string;
    readonly granularity: Granularity;
    readonly metrics?: readonly AnalyticsMetric[];
  }): Promise<GetActivitySummaryOutput> {
    const metrics = input.metrics && input.metrics.length > 0 ? input.metrics : ANALYTICS_METRICS;
    const buckets = enumerateBuckets(input.from, input.to, input.granularity);
    const baselineFrom = addDays(input.from, -14);
    const allPoints = await this.store.query({
      guildId: input.guildId,
      fromDay: baselineFrom,
      toDay: input.to,
    });
    const points = allPoints.filter((point) => point.dayUtc >= input.from);
    const notes: string[] = [];
    // Spike detector: a day whose counter exceeds twice the mean of the previous 7 days.
    const anomalyMetrics = new Set([
      'tool_calls',
      'messages_sent',
      'jobs_failed',
      'api_errors',
      'rate_limited',
    ]);
    const anomalies: {
      metric: AnalyticsMetric;
      day: string;
      value: number;
      baseline_mean: number;
      baseline_days: number;
      ratio: number;
    }[] = [];
    const dailyTotals = new Map<string, Map<string, number>>();
    for (const point of allPoints) {
      if (!anomalyMetrics.has(point.metricName)) continue;
      const perDay = dailyTotals.get(point.metricName) ?? new Map<string, number>();
      perDay.set(point.dayUtc, (perDay.get(point.dayUtc) ?? 0) + point.value);
      dailyTotals.set(point.metricName, perDay);
    }
    for (const [metric, perDay] of dailyTotals) {
      let cursor = input.from;
      let guard = 0;
      while (cursor <= input.to && guard < 800) {
        const value = perDay.get(cursor) ?? 0;
        if (value >= 5) {
          let sum = 0;
          let days = 0;
          for (let offset = 1; offset <= 7; offset += 1) {
            const day = addDays(cursor, -offset);
            if (perDay.has(day)) {
              sum += perDay.get(day) ?? 0;
              days += 1;
            }
          }
          if (days >= 3) {
            const mean = sum / days;
            if (mean > 0 && value > mean * 2) {
              anomalies.push({
                metric: metric as AnalyticsMetric,
                day: cursor,
                value,
                baseline_mean: Number(mean.toFixed(2)),
                baseline_days: days,
                ratio: Number((value / mean).toFixed(2)),
              });
            }
          }
        }
        cursor = addDays(cursor, 1);
        guard += 1;
      }
    }
    anomalies.sort((a, b) => b.ratio - a.ratio);
    const series = metrics.map((metric) => {
      const mine = points.filter((point) => point.metricName === metric);
      if (mine.length === 0) {
        notes.push(`${metric}: no data in this window`);
        return { metric, data_points: [], total: 0 };
      }
      const isSnapshot = metric.startsWith('approximate_');
      const aggregated = new Map<string, { value: number; lastDay: string }>();
      for (const point of mine) {
        const bucket = bucketKey(point.dayUtc, input.granularity);
        const previous = aggregated.get(bucket);
        if (isSnapshot) {
          if (!previous || point.dayUtc >= previous.lastDay)
            aggregated.set(bucket, { value: point.value, lastDay: point.dayUtc });
        } else {
          aggregated.set(bucket, {
            value: (previous?.value ?? 0) + point.value,
            lastDay: point.dayUtc,
          });
        }
      }
      const dataPoints = buckets.map((bucket) => ({
        bucket,
        value: aggregated.get(bucket)?.value ?? 0,
      }));
      const total = isSnapshot
        ? (dataPoints.filter((point) => aggregated.has(point.bucket)).at(-1)?.value ?? 0)
        : dataPoints.reduce((sum, point) => sum + point.value, 0);
      return { metric, data_points: dataPoints, total };
    });
    return {
      guild_id: input.guildId,
      from: input.from,
      to: input.to,
      granularity: input.granularity,
      metrics: series,
      buckets: buckets.length,
      anomalies: anomalies.slice(0, 20),
      note: notes.length
        ? `${notes.join('; ')}. Data starts when the server was first used with the guild.`
        : '',
    };
  }

  async growthSummary(input: {
    readonly guildId: string;
    readonly days: number;
    readonly compareToPrevious: boolean;
  }): Promise<GetGrowthSummaryOutput> {
    const today = dayKey(this.clock.now());
    const start = addDays(today, -(input.days - 1));
    const previousStart = addDays(start, -input.days);
    const previousEnd = addDays(start, -1);
    const all = await this.store.query({
      guildId: input.guildId,
      fromDay: previousStart,
      toDay: today,
      sources: ['discord_api'],
    });
    const pick = (metric: AnalyticsMetric, from: string, to: string) =>
      all
        .filter(
          (point) => point.metricName === metric && point.dayUtc >= from && point.dayUtc <= to,
        )
        .sort((a, b) => a.dayUtc.localeCompare(b.dayUtc));
    const delta = (list: { value: number }[]): number | null =>
      list.length >= 2 ? (list[list.length - 1]?.value ?? 0) - (list[0]?.value ?? 0) : null;
    const members = pick('approximate_member_count', start, today);
    const presence = pick('approximate_presence_count', start, today);
    const previousMembers = input.compareToPrevious
      ? pick('approximate_member_count', previousStart, previousEnd)
      : [];
    const previousPresence = input.compareToPrevious
      ? pick('approximate_presence_count', previousStart, previousEnd)
      : [];
    const byDay = new Map<
      string,
      { date: string; approximate_member_count?: number; approximate_presence_count?: number }
    >();
    for (const point of [...members, ...presence]) {
      const cell = byDay.get(point.dayUtc) ?? { date: point.dayUtc };
      if (point.metricName === 'approximate_member_count')
        cell.approximate_member_count = point.value;
      else cell.approximate_presence_count = point.value;
      byDay.set(point.dayUtc, cell);
    }
    const snapshots = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
    const enough = members.length >= 2 || presence.length >= 2;
    return {
      guild_id: input.guildId,
      window_days: input.days,
      snapshots,
      first_snapshot_date: snapshots[0]?.date ?? null,
      last_snapshot_date: snapshots[snapshots.length - 1]?.date ?? null,
      member_delta: delta(members),
      presence_delta: delta(presence),
      previous_member_delta: input.compareToPrevious ? delta(previousMembers) : null,
      previous_presence_delta: input.compareToPrevious ? delta(previousPresence) : null,
      note: enough
        ? 'Counts are Discord approximations sampled once a day (UTC); a delta of 0 means no change between the first and last sample.'
        : 'Not enough daily snapshots yet: the server records one per day, so a growth comparison needs at least two days of data.',
    };
  }

  async purgeExpired(retentionDays: number): Promise<number> {
    return this.store.purgeBefore(addDays(dayKey(this.clock.now()), -retentionDays));
  }
}
