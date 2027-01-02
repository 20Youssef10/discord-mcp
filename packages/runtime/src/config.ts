/** Environment parsing and validation. Fails closed: bad configuration stops the process. */
import { readFileSync } from 'node:fs';
import type { Profile } from '@discord-mcp/contracts';
import { MCP_SCOPES, PROFILES } from '@discord-mcp/contracts';
import type { StaticToken } from '@discord-mcp/mcp';
import { validateAlertWebhookUrl } from '@discord-mcp/automation';

export type MassMentionMode = 'deny' | 'allow';
export type AuthMode = 'none' | 'static' | 'oidc';

export interface Config {
  readonly nodeEnv: string;
  readonly botToken: string;
  readonly applicationId?: string;
  readonly defaultProfile: Profile;
  readonly enforceGuildAllowlist: boolean;
  readonly allowedGuildIds: ReadonlySet<string>;
  readonly allowedChannelIds: ReadonlySet<string>;
  readonly enableModeration: boolean;
  readonly enableDirectMessages: boolean;
  readonly enableWebhooks: boolean;
  readonly messageContent: boolean;
  readonly guildMembers: boolean;
  readonly gateway: boolean;
  readonly gatewayShard?: { readonly id: number; readonly count: number };
  /** Optional port for the gateway worker's own GET /healthz endpoint. */
  readonly gatewayHealthPort?: number;
  readonly http: {
    readonly host: string;
    readonly port: number;
    readonly path: string;
    readonly allowedHosts: readonly string[];
    readonly allowedOrigins: readonly string[];
    readonly publicUrl?: string;
    readonly maxBodyBytes: number;
    readonly requestTimeoutMs: number;
    readonly runJobs: boolean;
  };
  readonly auth: {
    readonly mode: AuthMode;
    readonly staticTokens?: readonly StaticToken[];
    readonly oidc?: {
      readonly issuer: string;
      readonly jwksUri?: string;
      readonly audience?: string;
      readonly insecureIssuer: boolean;
    };
  };
  readonly storagePath: string;
  /** When set, use the PostgreSQL adapter instead of SQLite. */
  readonly postgresUrl?: string;
  readonly automation: { readonly maxScheduleAheadHours: number; readonly pollIntervalMs: number };
  readonly auditRetentionDays: number;
  readonly analyticsRetentionDays: number;
  readonly confirmationTtlSeconds: number;
  readonly analyticsDailySnapshot: boolean;
  readonly massMentionMode: MassMentionMode;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly logFormat: 'json' | 'text';
  readonly localPrincipalId: string;
  readonly localScopes: string[];
  readonly permissionCacheSeconds: number;
  readonly alertWebhook?: { readonly url: string; readonly secret: string };
  /** Per-principal action quotas; 0 disables the respective quota. */
  readonly quotas: {
    readonly writesPerMinute: number;
    readonly destructivePerHour: number;
    readonly messagesPerMinute: number;
  };
  /** Confirmation UX: inline single-use tokens or an operator-approved queue. */
  readonly confirmationMode: 'inline' | 'queue';
  readonly approvalTtlSeconds: number;
  /** Normalise zero-width and bidi override characters in untrusted Discord text. */
  readonly sanitizeUntrustedText: boolean;
}

export class ConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.problems = problems;
  }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopbackUrl(value: string): boolean {
  try {
    return LOOPBACK.has(new URL(value).hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

export function parseStaticTokens(raw: string): StaticToken[] {
  const text =
    raw.trim().startsWith('{') || raw.trim().startsWith('[') ? raw : readFileSync(raw, 'utf8');
  const parsed = JSON.parse(text) as unknown;
  const list = Array.isArray(parsed) ? parsed : (parsed as { tokens?: unknown }).tokens;
  if (!Array.isArray(list))
    throw new Error('static tokens must be a JSON array or {"tokens":[...]}');
  return list.map((entry, index) => {
    const item = entry as Record<string, unknown>;
    if (typeof item.token !== 'string' || item.token.length < 16) {
      throw new Error(
        `static token #${index + 1}: "token" must be a string of at least 16 characters`,
      );
    }
    return {
      token: item.token,
      principal: typeof item.principal === 'string' ? item.principal : `token-${index + 1}`,
      scopes: Array.isArray(item.scopes)
        ? item.scopes.filter((s): s is string => typeof s === 'string')
        : [],
      ...(typeof item.expiresAt === 'string' ? { expiresAt: item.expiresAt } : {}),
    };
  });
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const str = (name: string, fallback?: string): string | undefined => {
    const value = env[name];
    return value === undefined || value === '' ? fallback : value;
  };
  const bool = (name: string, fallback: boolean): boolean => {
    const value = env[name];
    if (value === undefined || value === '') return fallback;
    if (value === 'true') return true;
    if (value === 'false') return false;
    problems.push(`${name} must be "true" or "false"`);
    return fallback;
  };
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max)
      problems.push(`${name} must be an integer ${min}-${max}`);
    return Number.isInteger(value) ? value : fallback;
  };
  const csv = (name: string): string[] =>
    (env[name] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  const choice = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const value = str(name);
    if (value === undefined) return fallback;
    if ((allowed as readonly string[]).includes(value)) return value as T;
    problems.push(`${name} must be one of ${allowed.join(', ')}`);
    return fallback;
  };

  const botToken = str('DISCORD_BOT_TOKEN') ?? '';
  if (!botToken) problems.push('DISCORD_BOT_TOKEN is required');
  else if (/\s/.test(botToken)) problems.push('DISCORD_BOT_TOKEN must not contain whitespace');

  const authMode = choice('MCP_AUTH_MODE', ['none', 'static', 'oidc'] as const, 'none');
  const httpHost = str('MCP_HTTP_HOST', '127.0.0.1') ?? '127.0.0.1';
  if (authMode === 'none' && !LOOPBACK.has(httpHost)) {
    problems.push(
      'MCP_AUTH_MODE=none is only allowed on a loopback host (127.0.0.1, ::1, localhost)',
    );
  }
  const staticRaw = str('MCP_STATIC_TOKENS');
  let staticTokens: StaticToken[] | undefined;
  if (authMode === 'static') {
    if (!staticRaw) problems.push('MCP_STATIC_TOKENS is required when MCP_AUTH_MODE=static');
    else {
      try {
        staticTokens = parseStaticTokens(staticRaw);
      } catch (error) {
        problems.push(
          `MCP_STATIC_TOKENS is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  const oidcIssuer = str('MCP_OIDC_ISSUER');
  if (authMode === 'oidc' && !oidcIssuer)
    problems.push('MCP_OIDC_ISSUER is required when MCP_AUTH_MODE=oidc');
  let oidcUrl: URL | null = null;
  if (oidcIssuer) {
    try {
      oidcUrl = new URL(oidcIssuer);
    } catch {
      problems.push('MCP_OIDC_ISSUER must be a valid URL');
    }
    if (oidcUrl && oidcUrl.protocol !== 'https:' && !isLoopbackUrl(oidcIssuer)) {
      problems.push('MCP_OIDC_ISSUER must use https:// unless it is a loopback address');
    }
  }
  if (bool('ENABLE_INTENT_GUILD_PRESENCES', false)) {
    problems.push(
      'ENABLE_INTENT_GUILD_PRESENCES is not supported: presence data is personal and this server does not use it',
    );
  }
  const localScopes = str('MCP_LOCAL_SCOPES', '*')
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean) ?? ['*'];
  for (const scope of localScopes) {
    if (scope !== '*' && !(MCP_SCOPES as readonly string[]).includes(scope))
      problems.push(`MCP_LOCAL_SCOPES: unknown scope ${scope}`);
  }

  const host = httpHost;
  const port = int('MCP_HTTP_PORT', 3000, 1, 65_535);
  const path = str('MCP_HTTP_PATH', '/mcp') ?? '/mcp';
  if (!path.startsWith('/')) problems.push('MCP_HTTP_PATH must start with "/"');
  const publicUrl = str('MCP_HTTP_PUBLIC_URL');
  let publicUrlHost: string | undefined;
  if (publicUrl) {
    try {
      publicUrlHost = new URL(publicUrl).hostname;
    } catch {
      problems.push('MCP_HTTP_PUBLIC_URL must be a valid URL');
    }
  }
  const normalizeHostname = (value: string): string =>
    value
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
      .split('/')[0]
      ?.replace(/:\d+$/, '') ?? value;
  const allowedHosts = [
    ...new Set([
      host,
      'localhost',
      ...csv('MCP_HTTP_ALLOWED_HOSTS').map(normalizeHostname),
      ...(publicUrlHost ? [publicUrlHost] : []),
    ]),
  ];
  const allowedOrigins = [
    ...new Set([
      host,
      'localhost',
      ...csv('MCP_HTTP_ALLOWED_ORIGINS').map(normalizeHostname),
      ...(publicUrlHost ? [publicUrlHost] : []),
    ]),
  ];
  const snowflakeSet = (name: string): Set<string> => {
    const valid = new Set<string>();
    for (const id of csv(name)) {
      if (/^\d{1,20}$/.test(id)) valid.add(id);
      else problems.push(`${name} contains an invalid Discord snowflake: ${id}`);
    }
    return valid;
  };

  const alertUrl = str('AUTOMATION_ALERT_WEBHOOK_URL');
  const alertSecret = str('AUTOMATION_ALERT_WEBHOOK_SECRET');
  if (alertUrl) {
    try {
      validateAlertWebhookUrl(alertUrl);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
    if (!alertSecret || alertSecret.length < 16) {
      problems.push(
        'AUTOMATION_ALERT_WEBHOOK_SECRET (at least 16 characters) is required when AUTOMATION_ALERT_WEBHOOK_URL is set',
      );
    }
  }

  const shardIdRaw = str('GATEWAY_SHARD_ID');
  const shardCountRaw = str('GATEWAY_SHARD_COUNT');
  let gatewayShard: { id: number; count: number } | undefined;
  if (shardIdRaw !== undefined || shardCountRaw !== undefined) {
    const id = Number(shardIdRaw);
    const count = Number(shardCountRaw);
    if (
      shardIdRaw === undefined ||
      shardCountRaw === undefined ||
      !Number.isInteger(id) ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 16 ||
      id < 0 ||
      id >= count
    ) {
      problems.push(
        'GATEWAY_SHARD_ID (0 <= id < count) and GATEWAY_SHARD_COUNT (1-16) must be set together as integers',
      );
    } else {
      gatewayShard = { id, count };
    }
  }

  // Optional health endpoint for the gateway worker. Loopback default matches the HTTP app.
  let gatewayHealthPort: number | undefined;
  const gatewayHealthPortRaw = str('GATEWAY_HEALTH_PORT');
  if (gatewayHealthPortRaw !== undefined) {
    const parsed = Number(gatewayHealthPortRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      problems.push('GATEWAY_HEALTH_PORT must be an integer between 1 and 65535');
    } else {
      gatewayHealthPort = parsed;
    }
  }

  const config: Config = {
    nodeEnv: str('NODE_ENV', 'development') ?? 'development',
    botToken,
    ...(str('DISCORD_APPLICATION_ID') ? { applicationId: str('DISCORD_APPLICATION_ID') } : {}),
    enforceGuildAllowlist: bool('DISCORD_ENFORCE_GUILD_ALLOWLIST', true),
    allowedGuildIds: snowflakeSet('DISCORD_ALLOWED_GUILD_IDS'),
    allowedChannelIds: snowflakeSet('DISCORD_ALLOWED_CHANNEL_IDS'),
    defaultProfile: choice('DISCORD_DEFAULT_PROFILE', PROFILES, 'read_only'),
    enableModeration: bool('DISCORD_ENABLE_MODERATION', false),
    enableDirectMessages: bool('DISCORD_ENABLE_DIRECT_MESSAGES', false),
    enableWebhooks: bool('DISCORD_ENABLE_WEBHOOKS', false),
    messageContent: bool('ENABLE_INTENT_MESSAGE_CONTENT', false),
    guildMembers: bool('ENABLE_INTENT_GUILD_MEMBERS', false),
    gateway: bool('ENABLE_GATEWAY', false),
    ...(gatewayShard ? { gatewayShard } : {}),
    ...(gatewayHealthPort !== undefined ? { gatewayHealthPort } : {}),
    massMentionMode: choice('DISCORD_MASS_MENTION_MODE', ['deny', 'allow'] as const, 'deny'),
    http: {
      host,
      port,
      path,
      allowedHosts,
      allowedOrigins,
      ...(publicUrl ? { publicUrl } : {}),
      maxBodyBytes: int('MCP_HTTP_MAX_BODY_BYTES', 1_048_576, 1024, 16_777_216),
      requestTimeoutMs: int('MCP_HTTP_REQUEST_TIMEOUT_MS', 15_000, 1000, 120_000),
      runJobs: bool('HTTP_RUN_JOBS', true),
    },
    auth: {
      mode: authMode,
      ...(staticTokens ? { staticTokens } : {}),
      ...(oidcIssuer
        ? {
            oidc: {
              issuer: oidcIssuer,
              jwksUri: str('MCP_OIDC_JWKS_URI'),
              audience: str('MCP_OIDC_AUDIENCE'),
              insecureIssuer: oidcUrl?.protocol === 'http:' && isLoopbackUrl(oidcIssuer),
            },
          }
        : {}),
    },
    storagePath: str('STORAGE_PATH', '') ?? '',
    ...(str('STORAGE_POSTGRES_URL') ? { postgresUrl: str('STORAGE_POSTGRES_URL') } : {}),
    automation: {
      maxScheduleAheadHours: int('AUTOMATION_MAX_SCHEDULE_AHEAD_HOURS', 720, 1, 87_600),
      pollIntervalMs: int('AUTOMATION_POLL_INTERVAL_MS', 1000, 250, 3_600_000),
    },
    auditRetentionDays: int('AUDIT_RETENTION_DAYS', 90, 1, 3650),
    analyticsRetentionDays: int('ANALYTICS_RETENTION_DAYS', 365, 1, 3650),
    confirmationTtlSeconds: int('CONFIRMATION_TTL_SECONDS', 120, 30, 3600),
    analyticsDailySnapshot: bool('ANALYTICS_DAILY_SNAPSHOT', true),
    logLevel: choice('LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info'),
    logFormat: choice('LOG_FORMAT', ['json', 'text'] as const, 'json'),
    localPrincipalId: str('MCP_LOCAL_PRINCIPAL_ID', 'local') ?? 'local',
    localScopes,
    permissionCacheSeconds: int('DISCORD_PERMISSION_CACHE_SECONDS', 60, 0, 600),
    ...(alertUrl && alertSecret ? { alertWebhook: { url: alertUrl, secret: alertSecret } } : {}),
    quotas: {
      writesPerMinute: int('MCP_QUOTA_WRITES_PER_MINUTE', 0, 0, 10_000),
      destructivePerHour: int('MCP_QUOTA_DESTRUCTIVE_PER_HOUR', 0, 0, 10_000),
      messagesPerMinute: int('MCP_QUOTA_MESSAGES_PER_MINUTE', 0, 0, 10_000),
    },
    confirmationMode: choice('CONFIRMATION_MODE', ['inline', 'queue'] as const, 'inline'),
    approvalTtlSeconds: int('APPROVAL_TTL_SECONDS', 900, 60, 86_400),
    sanitizeUntrustedText: bool('MCP_SANITIZE_UNTRUSTED_TEXT', false),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
