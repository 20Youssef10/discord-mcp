/**
 * Recurring announcement schedules: a deliberately bounded 5-field cron subset plus fixed
 * `interval_hours`, evaluated in an IANA timezone with `max_runs` / `ends_at` bounds.
 *
 * Coalesce-on-recovery (decision #24): the next occurrence is always computed from the actual
 * execution time, so if the process was down across several ticks only the most recent missed
 * occurrence fires once on recovery.
 */
import type { RecurrenceSpec } from '@discord-mcp/contracts';
import { DiscordMcpError } from '@discord-mcp/contracts';

export type { RecurrenceSpec };

interface FieldSet {
  readonly values: number[];
  readonly unrestricted: boolean;
  readonly question: boolean;
}

export interface CronFields {
  readonly minute: FieldSet;
  readonly hour: FieldSet;
  readonly dayOfMonth: FieldSet;
  readonly month: FieldSet;
  readonly dayOfWeek: FieldSet;
}

const BOUNDS = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

function parseField(raw: string, min: number, max: number, allowQuestion: boolean): FieldSet {
  if (raw === '?' && allowQuestion) return { values: [], unrestricted: true, question: true };
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const [range, stepRaw] = part.split('/');
    if (!range) throw new Error('empty range');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1)
      throw new Error(`invalid step in "${raw}"`);
    let from: number;
    let to: number;
    if (range === '*') {
      from = min;
      to = max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      from = Number(a);
      to = Number(b);
      if (range.split('-').length !== 2) throw new Error(`invalid range in "${raw}"`);
    } else {
      from = Number(range);
      to = stepRaw === undefined ? from : max;
    }
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < min || to > max || from > to)
      throw new Error(`out-of-range value in "${raw}"`);
    for (let value = from; value <= to; value += step) values.add(value);
  }
  if (values.size === 0) throw new Error(`empty field "${raw}"`);
  return {
    values: [...values].sort((a, b) => a - b),
    unrestricted: raw === '*',
    question: false,
  };
}

const DAY_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

/** Replaces three-letter weekday names with cron numbers (e.g. `MON-FRI` -> `1-5`). */
function normaliseWeekdays(field: string): string {
  return field.replace(/[A-Za-z]{3}/g, (name) => {
    const value = DAY_NAMES[name.toUpperCase()];
    return value === undefined ? name : String(value);
  });
}

/** Parses and validates a 5-field cron expression, or returns null when invalid. */
export function parseCron(expression: string): CronFields | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  try {
    const minute = parseField(fields[0] ?? '', ...BOUNDS[0], false);
    const hour = parseField(fields[1] ?? '', ...BOUNDS[1], false);
    const dayOfMonth = parseField(fields[2] ?? '', ...BOUNDS[2], true);
    const month = parseField(fields[3] ?? '', ...BOUNDS[3], false);
    const dayOfWeek = parseField(normaliseWeekdays(fields[4] ?? ''), ...BOUNDS[4], true);
    if (dayOfMonth.question && dayOfWeek.question) {
      // `?` in both day fields is meaningless: no day would ever match.
      return null;
    }
    return { minute, hour, dayOfMonth, month, dayOfWeek };
  } catch {
    return null;
  }
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

interface WallParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let cached = formatterCache.get(timeZone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, cached);
  }
  return cached;
}

const WEEKDAYS: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function localParts(instantMs: number, timeZone: string): WallParts {
  const map = new Map<string, string>();
  for (const part of formatter(timeZone).formatToParts(new Date(instantMs)))
    if (part.type !== 'literal') map.set(part.type, part.value);
  return {
    year: Number(map.get('year')),
    month: Number(map.get('month')),
    day: Number(map.get('day')),
    hour: Number(map.get('hour')),
    minute: Number(map.get('minute')),
    second: Number(map.get('second')),
    weekday: WEEKDAYS[map.get('weekday') ?? ''] ?? 0,
  };
}

/** Converts a local wall-clock time to a UTC instant; returns null for DST spring-forward gaps. */
function wallToUtc(
  wall: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): number | null {
  const target = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const local = localParts(guess, timeZone);
    const asUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
    );
    const next = target - (asUtc - guess);
    if (next === guess) return guess;
    guess = next;
  }
  const check = localParts(guess, timeZone);
  if (
    check.year === wall.year &&
    check.month === wall.month &&
    check.day === wall.day &&
    check.hour === wall.hour &&
    check.minute === wall.minute
  ) {
    return guess;
  }
  return null;
}

function dayMatches(fields: CronFields, month: number, day: number, weekday: number): boolean {
  const monthOk = fields.month.values.includes(month);
  const domOk = fields.dayOfMonth.unrestricted || fields.dayOfMonth.values.includes(day);
  const dowOk = fields.dayOfWeek.unrestricted || fields.dayOfWeek.values.includes(weekday);
  return monthOk && domOk && dowOk;
}

/** Next cron instant strictly after `fromMs` in `timeZone`, or null if none within four years. */
export function nextCronInstant(
  fields: CronFields,
  timeZone: string,
  fromMs: number,
): number | null {
  const startFloor = Math.floor(fromMs / 60_000) * 60_000;
  const firstMinute = startFloor + 60_000;
  const anchor = localParts(firstMinute, timeZone);
  const anchorNoon = Date.UTC(anchor.year, anchor.month - 1, anchor.day, 12, 0, 0);

  for (let dayOffset = 0; dayOffset < 1461; dayOffset += 1) {
    const localNoon = localParts(anchorNoon + dayOffset * 86_400_000, timeZone);
    if (!dayMatches(fields, localNoon.month, localNoon.day, localNoon.weekday)) continue;
    const isFirstDay = dayOffset === 0;
    for (const hour of fields.hour.values) {
      if (isFirstDay && hour < anchor.hour) continue;
      for (const minute of fields.minute.values) {
        if (isFirstDay && (hour === anchor.hour ? minute < anchor.minute : false)) continue;
        const instant = wallToUtc(
          {
            year: localNoon.year,
            month: localNoon.month,
            day: localNoon.day,
            hour,
            minute,
          },
          timeZone,
        );
        if (instant !== null && instant >= firstMinute) return instant;
      }
    }
  }
  return null;
}

/** Validates a recurrence spec at scheduling time, throwing a stable `VALIDATION_FAILED` error. */
export function validateRecurrence(spec: RecurrenceSpec, nowMs: number): void {
  if (!isValidTimeZone(spec.timezone)) {
    throw new DiscordMcpError(
      'VALIDATION_FAILED',
      `timezone must be a valid IANA time zone; got "${spec.timezone}".`,
    );
  }
  if (
    spec.maxRuns !== undefined &&
    (!Number.isInteger(spec.maxRuns) || spec.maxRuns < 1 || spec.maxRuns > 1000)
  ) {
    throw new DiscordMcpError('VALIDATION_FAILED', 'max_runs must be an integer 1-1000.');
  }
  if (spec.endsAt !== undefined) {
    const ends = Date.parse(spec.endsAt);
    if (!Number.isFinite(ends) || ends <= nowMs)
      throw new DiscordMcpError('VALIDATION_FAILED', 'ends_at must be a time in the future.');
  }
  if (spec.kind === 'interval_hours') {
    if (
      !Number.isInteger(spec.intervalHours) ||
      (spec.intervalHours ?? 0) < 1 ||
      (spec.intervalHours ?? 0) > 720
    ) {
      throw new DiscordMcpError('VALIDATION_FAILED', 'interval_hours must be an integer 1-720.');
    }
    if (spec.expression !== undefined)
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'cron expression is only valid for kind "cron".',
      );
  } else if (spec.kind === 'cron') {
    if (!spec.expression || !parseCron(spec.expression)) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'expression must be a valid 5-field cron (minute hour day-of-month month day-of-week).',
      );
    }
    if (spec.intervalHours !== undefined)
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'interval_hours is only valid for kind "interval_hours".',
      );
  } else {
    throw new DiscordMcpError(
      'VALIDATION_FAILED',
      'recurrence.kind must be "cron" or "interval_hours".',
    );
  }
}

/** Computes the next run after `fromIso`, honouring `max_runs`, `ends_at` and coalescing. */
export function nextOccurrence(
  spec: RecurrenceSpec,
  fromIso: string,
  runsCompleted: number,
): string | null {
  if (spec.maxRuns !== undefined && runsCompleted >= spec.maxRuns) return null;
  const fromMs = Date.parse(fromIso);
  const endsMs = spec.endsAt ? Date.parse(spec.endsAt) : null;
  let nextMs: number | null;
  if (spec.kind === 'interval_hours') {
    nextMs = fromMs + (spec.intervalHours ?? 1) * 3_600_000;
  } else {
    const fields = spec.expression ? parseCron(spec.expression) : null;
    nextMs = fields ? nextCronInstant(fields, spec.timezone, fromMs) : null;
  }
  if (nextMs === null || (endsMs !== null && nextMs > endsMs)) return null;
  return new Date(nextMs).toISOString();
}
