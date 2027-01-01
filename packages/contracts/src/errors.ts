/**
 * Error taxonomy shared by every layer.
 *
 * A `DiscordMcpError` is the only error shape that is allowed to reach a tool result. It carries a
 * stable machine-readable code, a human message that is safe to show, and optional details that
 * contain no secrets. Stack traces never leave the process.
 */
export type ErrorCode =
  | 'CONFIG_INVALID'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'SCOPE_MISSING'
  | 'GUILD_NOT_ALLOWED'
  | 'CHANNEL_NOT_ALLOWED'
  | 'TOOL_DISABLED'
  | 'FEATURE_DISABLED'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_QUEUED'
  | 'QUOTA_EXCEEDED'
  | 'CONFIRMATION_INVALID'
  | 'CONFIRMATION_EXPIRED'
  | 'VALIDATION_FAILED'
  | 'MASS_MENTION_DENIED'
  | 'DISCORD_PERMISSION_MISSING'
  | 'DISCORD_AUTH_INVALID'
  | 'DISCORD_RATE_LIMITED'
  | 'DISCORD_LIMIT_REACHED'
  | 'DISCORD_TWO_FACTOR_REQUIRED'
  | 'DISCORD_API_ERROR'
  | 'DISCORD_API_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'JOB_NOT_CANCELLABLE'
  | 'JOB_NOT_EDITABLE'
  | 'JOB_NOT_RETRYABLE'
  | 'STORAGE_ERROR'
  | 'INTERNAL';

export interface DiscordMcpErrorOptions {
  details?: Record<string, unknown>;
  retryable?: boolean;
  cause?: unknown;
}

export class DiscordMcpError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: DiscordMcpErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DiscordMcpError';
    this.code = code;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
}

/** True when the value is one of our own errors (safe to surface by code). */
export function isDiscordMcpError(value: unknown): value is DiscordMcpError {
  return value instanceof DiscordMcpError;
}

/** Convert any thrown value into a safe error; unknown values become a generic INTERNAL error. */
export function toDiscordMcpError(
  error: unknown,
  fallback: { code: ErrorCode; message: string; retryable?: boolean },
): DiscordMcpError {
  if (isDiscordMcpError(error)) return error;
  return new DiscordMcpError(fallback.code, fallback.message, {
    retryable: fallback.retryable,
    cause: error,
  });
}
