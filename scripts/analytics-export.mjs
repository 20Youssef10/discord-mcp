#!/usr/bin/env node
/**
 * Exports stored analytics points as JSON or CSV without opening SQLite by hand.
 *
 * Usage: node scripts/analytics-export.mjs <path/to/db.sqlite> --guild <id>
 *          [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--metrics m1,m2]
 *          [--source app_interaction|gateway_event|discord_api]
 *          [--format json|csv] [--out <file>]
 *
 * Dates are inclusive day keys (UTC). Omitting --from/--to exports the whole range.
 * JSON output groups the points into metric series with totals, mirroring the shape of
 * discord_get_activity_summary. CSV output is one row per (day, metric, source).
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createSqliteStorage } = await import(
  pathToFileURL(path.join(root, 'packages', 'storage', 'src', 'index.ts')).href
);

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(
    'Usage: node scripts/analytics-export.mjs <path/to/db.sqlite> --guild <id> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--metrics m1,m2] [--source app_interaction|gateway_event|discord_api] [--format json|csv] [--out file]',
  );
  process.exit(args.length === 0 ? 2 : 0);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCES = ['app_interaction', 'gateway_event', 'discord_api'];
const options = { format: 'json' };
let guild = null;
for (let i = 0; i < args.length; i += 1) {
  const key = args[i];
  const value = args[i + 1];
  if (key === '--guild') {
    guild = value;
    i += 1;
  } else if (['--from', '--to', '--metrics', '--source', '--format', '--out'].includes(key)) {
    if (value === undefined) {
      console.error(`error: ${key} requires a value`);
      process.exit(2);
    }
    if (key === '--metrics') options.metrics = value;
    else if (key === '--source') options.source = value;
    else if (key === '--format') options.format = value;
    else if (key === '--from') options.from = value;
    else if (key === '--to') options.to = value;
    else options.out = value;
    i += 1;
  } else if (i === 0) {
    // first positional argument is the database path
  } else {
    console.error(`error: unknown option ${key}`);
    process.exit(2);
  }
}
if (!guild) {
  console.error('error: --guild <id> is required');
  process.exit(2);
}
if (!['json', 'csv'].includes(options.format)) {
  console.error('error: --format must be json or csv');
  process.exit(2);
}
for (const bound of ['from', 'to']) {
  if (options[bound] !== undefined && !DAY.test(options[bound])) {
    console.error(`error: --${bound} must be YYYY-MM-DD`);
    process.exit(2);
  }
}
if (options.source !== undefined && !SOURCES.includes(options.source)) {
  console.error(`error: --source must be one of ${SOURCES.join(', ')}`);
  process.exit(2);
}

const storage = await createSqliteStorage(process.argv[2]);
try {
  const points = await storage.analytics.query({
    guildId: guild,
    fromDay: options.from ?? '0000-01-01',
    toDay: options.to ?? '9999-12-31',
    ...(options.source ? { sources: [options.source] } : {}),
  });
  const wanted = options.metrics
    ? options.metrics
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
    : null;
  const selected = points
    .filter((point) => !wanted || wanted.includes(point.metricName))
    .sort((a, b) => a.dayUtc.localeCompare(b.dayUtc) || a.metricName.localeCompare(b.metricName));

  if (options.format === 'csv') {
    const escapeCsv = (value) => {
      const text = value === null || value === undefined ? '' : String(value);
      return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    const header = 'day_utc,metric_name,source,value';
    const body = selected
      .map((point) =>
        [point.dayUtc, point.metricName, point.source, point.value].map(escapeCsv).join(','),
      )
      .join('\n');
    const text = body ? `${header}\n${body}\n` : `${header}\n`;
    if (options.out) writeFileSync(options.out, text);
    else process.stdout.write(text);
    console.error(`exported ${selected.length} analytics point(s) as CSV`);
  } else {
    const series = new Map();
    for (const point of selected) {
      const entry = series.get(point.metricName) ?? {
        metric: point.metricName,
        data_points: [],
        total: 0,
      };
      entry.data_points.push({ bucket: point.dayUtc, value: point.value });
      entry.total += point.value;
      series.set(point.metricName, entry);
    }
    const payload = {
      guild_id: guild,
      from: options.from ?? selected[0]?.dayUtc ?? null,
      to: options.to ?? selected[selected.length - 1]?.dayUtc ?? null,
      points: selected.length,
      metrics: [...series.values()],
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    if (options.out) writeFileSync(options.out, text);
    else process.stdout.write(text);
    console.error(
      `exported ${selected.length} analytics point(s) across ${series.size} metric(s) as JSON`,
    );
  }
} finally {
  await storage.close();
}
