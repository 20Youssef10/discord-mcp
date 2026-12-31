import { createHash } from 'node:crypto';
import type { ErrorCode, ApprovalStore, Clock, IdGenerator } from '@discord-mcp/contracts';

export interface ConfirmationDeps {
  readonly approvals: ApprovalStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly ttlSeconds: number;
}

export type ConfirmationVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

/** Deterministic JSON: object keys sorted, `undefined` dropped, so equal arguments always hash the same. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const entries = Object.entries(item as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return Object.fromEntries(entries);
  });
}

/** SHA-256 over the tool name and every argument except the confirmation token itself. */
export function confirmationFingerprint(toolName: string, args: Record<string, unknown>): string {
  // confirmation_token is excluded on purpose: it is the proof, not the action being proved.
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key !== 'confirmation_token') rest[key] = value;
  }
  return createHash('sha256')
    .update(stableStringify({ tool: toolName, args: rest }))
    .digest('hex');
}

/**
 * Issues and checks single-use confirmation tokens. A token is bound to the caller, the tool and
 * the exact arguments; any difference, expiry or reuse makes it invalid.
 */
export class ConfirmationService {
  private readonly approvals: ApprovalStore;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly ttlSeconds: number;

  constructor(deps: ConfirmationDeps) {
    this.approvals = deps.approvals;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.ttlSeconds = deps.ttlSeconds;
  }

  async issue(
    principalId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ token: string; expiresAt: string }> {
    const token = this.ids.newId();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000).toISOString();
    await this.approvals.insert({
      approvalId: token,
      principalId,
      toolName,
      resourceFingerprint: confirmationFingerprint(toolName, args),
      expiresAt,
      status: 'pending',
      createdAt: now.toISOString(),
    });
    return { token, expiresAt };
  }

  async verify(
    principalId: string,
    toolName: string,
    args: Record<string, unknown>,
    token: string,
  ): Promise<ConfirmationVerdict> {
    const invalid = (message: string): ConfirmationVerdict => ({
      ok: false,
      code: 'CONFIRMATION_INVALID',
      message,
    });
    const approval = await this.approvals.get(token);
    if (!approval)
      return invalid('The confirmation token is unknown. Request a new one and retry unchanged.');
    if (approval.principalId !== principalId) {
      return invalid('The confirmation token was issued to a different caller.');
    }
    if (approval.toolName !== toolName) {
      return invalid('The confirmation token was issued for a different tool.');
    }
    if (approval.resourceFingerprint !== confirmationFingerprint(toolName, args)) {
      return invalid(
        'The arguments changed after the confirmation was issued. Request a new token.',
      );
    }
    if (Date.parse(approval.expiresAt) <= this.clock.now().getTime()) {
      return {
        ok: false,
        code: 'CONFIRMATION_EXPIRED',
        message: 'The confirmation expired. Request a new one.',
      };
    }
    if (approval.status !== 'pending') return invalid('The confirmation token was already used.');
    const consumed = await this.approvals.consume(approval.approvalId, this.clock.nowIso());
    if (!consumed) return invalid('The confirmation token was already used.');
    return { ok: true };
  }
}
