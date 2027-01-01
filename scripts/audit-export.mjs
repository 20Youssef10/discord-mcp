#!/usr/bin/env node
/**
 * Exports MCP audit rows as JSONL or CSV without opening SQLite by hand.
 *
 * Usage: node scripts/audit-export.mjs <path/to/db.sqlite> [--format jsonl|csv]
 *          [--guild <id>] [--principal <id>] [--tool <name>] [--since <ISO>] [--out <file>]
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
    'Usage: node scripts/audit-export.mjs <path/to/db.sqlite> [--format jsonl|csv] [--guild id] [--principal id] [--tool name] [--since ISO] [--out file]',
  );
  process.exit(args.length === 0 ? 2 : 0);
}
const dbPath = args[0];
const options = { format: 'jsonl' };
for (let i = 1; i < args.length; i += 1) {
  const key = args[i];
  const value = args[++i];
  if (!value) {
    console.error(`error: ${key} requires a value`);
    process.exit(2);
  }
  if (key === '--format') options.format = value;
  else if (key === '--guild') options.guild = value;
  else if (key === '--principal') options.principal = value;
  else if (key === '--tool') options.tool = value;
  else if (key === '--since') options.since = value;
  else if (key === '--out') options.out = value;
  else {
    console.error(`error: unknown option ${key}`);
    process.exit(2);
  }
}
if (!['jsonl', 'csv'].includes(options.format)) {
  console.error('error: --format must be jsonl or csv');
  process.exit(2);
}

const storage = await createSqliteStorage(dbPath);
try {
  const rows = (await storage.audit.all()).filter(
    (row) =>
      (!options.guild || row.guildId === options.guild) &&
      (!options.principal || row.principalId === options.principal) &&
      (!options.tool || row.toolName === options.tool) &&
      (!options.since || row.occurredAt >= options.since),
  );
  const escapeCsv = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  let output;
  if (options.format === 'csv') {
    const header = [
      'occurred_at',
      'principal_id',
      'tool_name',
      'guild_id',
      'resource_id',
      'risk_level',
      'decision',
      'result',
      'discord_status',
      'correlation_id',
      'prev_hash',
      'row_hash',
    ];
    const lines = [header.join(',')];
    for (const row of rows) {
      lines.push(
        [
          row.occurredAt,
          row.principalId,
          row.toolName,
          row.guildId ?? '',
          row.resourceId ?? '',
          row.riskLevel,
          row.decision,
          row.result,
          row.discordStatus ?? '',
          row.correlationId,
          row.prevHash ?? '',
          row.rowHash ?? '',
        ]
          .map(escapeCsv)
          .join(','),
      );
    }
    output = `${lines.join('\n')}\n`;
  } else {
    output = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
  }
  if (options.out) {
    writeFileSync(options.out, output);
    console.error(`Exported ${rows.length} audit row(s) to ${options.out}`);
  } else {
    process.stdout.write(output);
  }
} finally {
  await storage.close();
}
