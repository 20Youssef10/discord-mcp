/**
 * Audit trail: who called which tool, on which guild, with what decision and outcome.
 * Records never contain message content, embeds, tokens or confirmation challenges.
 */
import type {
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

/** Keys that must never reach the audit table, whatever a handler puts in metadata. */
const DROPPED_KEYS =
  /^(content|embeds|token|confirmation_token|confirmation|authorization|password|secret|bot_token|message_text|body|payload|embed)$/i;

export function sanitizeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (DROPPED_KEYS.test(key)) continue;
    out[key] = redactValue(value);
  }
  return out;
}

export interface AuditDeps {
  readonly store: AuditStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly retentionDays: number;
}

export class AuditService {
  private readonly store: AuditStore;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly logger: Logger;
  private readonly retentionDays: number;

  constructor(deps: AuditDeps) {
    this.store = deps.store;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
    this.retentionDays = deps.retentionDays;
  }

  /** Appends one event. A failing audit write is logged, never surfaced to the caller. */
  async record(input: AuditRecordInput): Promise<void> {
    try {
      await this.store.append({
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
      });
    } catch (error) {
      this.logger.error('audit write failed', {
        tool: input.toolName,
        correlation_id: input.correlationId,
        error,
      });
    }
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
