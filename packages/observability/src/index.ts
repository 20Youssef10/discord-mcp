/**
 * Logging that never breaks the host process and never writes secrets.
 *
 * stdio transport rule: stdout belongs to the MCP protocol, so every logger here writes to stderr
 * by default and swallows write errors (a closed pipe must not crash the server).
 */
import { randomBytes } from 'node:crypto';
import type { Clock, IdGenerator, Logger, LogFields, LogLevel } from '@discord-mcp/contracts';

export type LogFormat = 'json' | 'text';

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};
const MAX_DEPTH = 6;

/** Keys whose value is always a secret, whatever it contains. */
const SECRET_KEY =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|token|access_token|refresh_token|id_token|bot_token|discord_bot_token|mcp_static_tokens|client_secret|secret|password|api_key|credentials|private_key)$/i;

/** Secret-shaped substrings that can hide inside free text (error messages, URLs, headers). */
const TEXT_RULES: readonly (readonly [RegExp, string])[] = [
  [/Bot [A-Za-z0-9._-]{16,}/g, 'Bot [REDACTED]'],
  [/Bearer\s+[A-Za-z0-9\-._~+/=]{8,}/gi, 'Bearer [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[JWT REDACTED]'],
  [
    /(["']?(?:token|secret|password|api[_-]?key)["']?\s*[:=]\s*)["']?[^\s"',}]{6,}/gi,
    '$1[REDACTED]',
  ],
];

/** Removes secret-shaped substrings from a string. */
export function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TEXT_RULES) out = out.replace(pattern, replacement);
  return out;
}

/** Redacts an arbitrary value: secret keys, secret-shaped strings, oversized structures. */
export function redactValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') return redactText(value as string);
  if (type === 'number' || type === 'boolean') return value;
  if (type === 'bigint') return (value as bigint).toString();
  if (type === 'function' || type === 'symbol') return undefined;
  if (value instanceof Error) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const record: Record<string, unknown> = {
      name: value.name,
      message: redactText(value.message),
    };
    if ('code' in value) record.code = String((value as { code: unknown }).code);
    if (value.cause !== undefined) record.cause = redactValue(value.cause, depth + 1, seen);
    return record;
  }
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    return value.slice(0, 50).map((item) => redactValue(item, depth + 1, seen));
  }
  if (type === 'object') {
    if (seen.has(value as object)) return '[circular]';
    seen.add(value as object);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redactValue(item, depth + 1, seen);
    }
    return out;
  }
  return String(value);
}

export interface LoggerStream {
  write(chunk: string): boolean;
}

export interface LoggerOptions {
  level?: LogLevel;
  format?: LogFormat;
  stream?: LoggerStream;
  bindings?: LogFields;
}

const stderrStream: LoggerStream = {
  write: (chunk) => process.stderr.write(chunk),
};

function formatExtra(fields: Record<string, unknown>): string {
  const keys = Object.keys(fields);
  if (keys.length === 0) return '';
  return ` ${keys.map((key) => `${key}=${JSON.stringify(fields[key])}`).join(' ')}`;
}

/** Structured logger: one JSON object per line, or a readable single line in text mode. */
export class StructuredLogger implements Logger {
  readonly level: LogLevel;
  private readonly format: LogFormat;
  private readonly stream: LoggerStream;
  private readonly bindings: LogFields;
  private readonly clock: Clock;

  constructor(options: LoggerOptions = {}, clock?: Clock) {
    this.level = options.level ?? 'info';
    this.format = options.format ?? 'json';
    this.stream = options.stream ?? stderrStream;
    this.bindings = redactValue(options.bindings ?? {}) as LogFields;
    this.clock = clock ?? new SystemClock();
  }

  child(bindings: LogFields): Logger {
    return new StructuredLogger(
      {
        level: this.level,
        format: this.format,
        stream: this.stream,
        bindings: { ...this.bindings, ...(redactValue(bindings) as LogFields) },
      },
      this.clock,
    );
  }

  debug(message: string, fields?: LogFields): void {
    this.write('debug', message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.write('info', message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.write('warn', message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.write('error', message, fields);
  }

  private write(level: LogLevel, message: string, fields?: LogFields): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const merged = {
      ...this.bindings,
      ...(redactValue(fields ?? {}) as LogFields),
    };
    const time = this.clock.nowIso();
    let line: string;
    if (this.format === 'json') {
      line = JSON.stringify({ time, level, message: redactText(message), ...merged });
    } else {
      line = `${time} ${level.toUpperCase().padEnd(5)} ${redactText(message)}${formatExtra(merged)}`;
    }
    try {
      this.stream.write(`${line}\n`);
    } catch {
      // Logging must never take the server down.
    }
  }
}

export function createLogger(options: LoggerOptions = {}, clock?: Clock): Logger {
  return new StructuredLogger(options, clock);
}

const noop = (): void => undefined;

/** A logger that drops everything (tests, one-shot commands with quiet output). */
export function createSilentLogger(): Logger {
  const logger: Logger = {
    level: 'debug',
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
  };
  return logger;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  nowIso(): string {
    return new Date().toISOString();
  }
}

/** Random, URL-safe ids (128 bits), prefixed so log lines stay readable. */
export class RandomIds implements IdGenerator {
  private readonly prefix: string;

  constructor(prefix = 'id') {
    this.prefix = prefix;
  }

  newId(): string {
    return `${this.prefix}_${randomBytes(16).toString('base64url')}`;
  }
}

/**
 * Metrics collected in memory and rendered as Prometheus text exposition format.
 * The label contract is bounded: callers must only use low-cardinality label values (for example
 * outcome names or stable error codes), never guild IDs, user IDs, tool arguments or free text.
 */
export class MetricsRegistry {
  private readonly cells = new Map<string, { labels: Record<string, string>; value: number }>();

  inc(name: string, labels: Record<string, string | number> = {}, by = 1): void {
    const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
    const key = `${name}|${entries.map(([k, v]) => `${k}=${String(v)}`).join(',')}`;
    const cell = this.cells.get(key) ?? {
      labels: Object.fromEntries(entries.map(([k, v]) => [k, String(v)])),
      value: 0,
    };
    cell.value += by;
    this.cells.set(key, cell);
  }

  /** Current value of one counter; 0 when it was never incremented. */
  get(name: string, labels: Record<string, string | number> = {}): number {
    const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
    const key = `${name}|${entries.map(([k, v]) => `${k}=${String(v)}`).join(',')}`;
    return this.cells.get(key)?.value ?? 0;
  }

  render(): string {
    // Build the key -> owner-name index once per render (O(n) lookup) instead of
    // scanning every cell for every cell (O(n²)) as the old cellKeyOwner did.
    const owners = new Map<string, string>();
    for (const key of this.cells.keys()) owners.set(key, key.split('|')[0] ?? 'unknown');

    const byName = new Map<string, { labels: Record<string, string>; value: number }[]>();
    for (const [key, cell] of this.cells) {
      const name = owners.get(key) ?? 'unknown';
      const list = byName.get(name) ?? [];
      list.push(cell);
      byName.set(name, list);
    }
    const lines: string[] = [];
    for (const name of [...byName.keys()].sort()) {
      lines.push(`# TYPE ${name} counter`);
      for (const cell of byName.get(name) ?? []) {
        const labels = Object.entries(cell.labels)
          .map(([k, v]) => `${k}="${escapeLabel(v)}"`)
          .join(',');
        lines.push(labels ? `${name}{${labels}} ${cell.value}` : `${name} ${cell.value}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export function createMetrics(): MetricsRegistry {
  return new MetricsRegistry();
}
