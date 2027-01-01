/**
 * Audit trail: who called which tool, on which guild, with what decision and outcome.
 * Records never contain message content, embeds, tokens or confirmation challenges.
 */
import { createHash } from 'node:crypto';
import type {
  AuditEvent,
  AuditQueryFilter,
  AuditStore,
  Clock,
  IdGenerator,
  Logger,
  RiskLevel,
  ToolDecision,
  ToolResult,
} from '@discord-mcp/contracts';
import { redactValue } from '@discord-mcp/observability';
import type { MetricsRegistry } from '@discord-mcp/observability';

export interface AuditRecordInput {
  readonly principalId: string;
  readonly toolName: string;
  readonly guildId: string | null;
  readonly resourceId?: string | null;
  readonly riskLevel: RiskLevel;
  readonly decision: ToolDecision;
  readonly result: ToolResult;
  readonly discordStatus?: number | null;
  readonly correlationId: string;
  readonly metadata?: Record<string, unknown>;
}

/** Normalised key names that must never reach the audit table, at any nesting depth. */
const DROPPED_KEYS: ReadonlySet<string> = new Set([
  'content',
  'embeds',
  'embed',
  'token',
  'confirmationtoken',
  'confirmation',
  'authorization',
  'proxyauthorization',
  'password',
  'secret',
  'bottoken',
  'messagetext',
  'body',
  'payload',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'xapikey',
  'clientsecret',
  'privatekey',
  'credentials',
  'cookie',
  'setcookie',
  'statictokens',
  'mcpstatictokens',
]);

const normaliseKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') return redactValue(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, seen));
  if (value instanceof Error) return redactValue(value);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (DROPPED_KEYS.has(normaliseKey(key))) continue;
    out[key] = sanitizeValue(item, seen);
  }
  return out;
}

export function sanitizeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(metadata, new WeakSet<object>()) as Record<string, unknown>;
}

/** Canonical JSON (sorted keys) so hashes are stable across platforms and property order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

/** SHA-256 row hash binding the row content to the previous row's hash. */
export function auditRowHash(
  event: Omit<AuditEvent, 'prevHash' | 'rowHash'>,
  prevHash: string | null,
): string {
  return createHash('sha256')
    .update(canonicalJson({ ...event, prevHash }))
    .digest('hex');
}

/** Verifies the hash chain over rows in insertion order; returns the first broken index or null. */
export function verifyAuditChain(events: readonly AuditEvent[]): number | null {
  let prev: string | null = null;
  for (const [index, event] of events.entries()) {
    if (!event.rowHash || (event.prevHash ?? null) !== prev) return index;
    const { prevHash: _prev, rowHash: _hash, ...body } = event;
    if (auditRowHash(body, prev) !== event.rowHash) return index;
    prev = event.rowHash;
  }
  return null;
}

export interface AuditDeps {
  readonly store: AuditStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly retentionDays: number;
  readonly metrics?: MetricsRegistry;
}

export class AuditService {
  private readonly store: AuditStore;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly logger: Logger;
  private readonly retentionDays: number;
  private readonly metrics?: MetricsRegistry;
  private chain: Promise<void> = Promise.resolve();

  constructor(deps: AuditDeps) {
    this.store = deps.store;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
    this.retentionDays = deps.retentionDays;
    this.metrics = deps.metrics;
  }

  /** Appends one event. A failing audit write is logged, never surfaced to the caller. */
  async record(input: AuditRecordInput): Promise<void> {
    const event = {
      eventId: this.ids.newId(),
      occurredAt: this.clock.nowIso(),
      principalId: input.principalId,
      toolName: input.toolName,
      guildId: input.guildId,
      resourceId: input.resourceId ?? null,
      riskLevel: input.riskLevel,
      decision: input.decision,
      result: input.result,
      discordStatus: input.discordStatus ?? null,
      correlationId: input.correlationId,
      metadata: sanitizeMetadata(input.metadata ?? {}),
    };
    // Serialize appends in-process so concurrent calls cannot fork the hash chain.
    this.chain = this.chain.then(async () => {
      try {
        const prevHash = (await this.store.lastHash()) ?? null;
        const rowHash = auditRowHash(event, prevHash);
        await this.store.append({ ...event, prevHash, rowHash });
      } catch (error) {
        this.metrics?.inc('audit_write_failures_total');
        this.logger.error('audit write failed', {
          tool: input.toolName,
          correlation_id: input.correlationId,
          error,
        });
      }
    });
    await this.chain;
  }

  query(filter: AuditQueryFilter): Promise<AuditEventLike[]> {
    return this.store.query(filter);
  }

  /** Removes events older than the retention window; returns how many were deleted. */
  async purgeExpired(): Promise<number> {
    const cutoff = new Date(
      this.clock.now().getTime() - this.retentionDays * 86_400_000,
    ).toISOString();
    return this.store.purgeBefore(cutoff);
  }
}

type AuditEventLike = Awaited<ReturnType<AuditStore['query']>>[number];
