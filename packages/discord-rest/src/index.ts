/**
 * Discord REST v10 client: the only code that talks to Discord.
 *
 * - fixed base URL (no caller-supplied host, path or URL ever reaches `fetch`)
 * - `redirect: 'error'` so the bot token can never be forwarded to another host
 * - per-bucket rate limiting (X-RateLimit-* headers, 429 bodies, global lock)
 * - automatic retries for idempotent methods only (POST is never auto-retried)
 * - errors mapped to the safe `DiscordMcpError` taxonomy; Discord bodies are never echoed raw
 */
import { DiscordMcpError } from '@discord-mcp/contracts';
import type {
  AllowedMentions,
  Clock,
  CreateChannelBody,
  CreateRoleBody,
  CreateScheduledEventBody,
  DiscordAuditLog,
  DiscordBan,
  DiscordChannel,
  DiscordGuild,
  DiscordMember,
  DiscordMessage,
  DiscordPartialGuild,
  DiscordPinnedMessage,
  DiscordRestPort,
  DiscordRole,
  DiscordScheduledEvent,
  DiscordThreadMember,
  DiscordUser,
  EditChannelBody,
  EditRoleBody,
  EditScheduledEventBody,
  EmbedInput,
  ErrorCode,
  GatewayBotInfo,
  Logger,
  RateLimitHealth,
  SendMessageParams,
} from '@discord-mcp/contracts';
import { parsePermissionBits } from '@discord-mcp/contracts';

export const DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
export const CLIENT_VERSION = '0.5.0';
/** Discord requires `DiscordBot (url, version)`; the URL identifies the project. */
export const USER_AGENT = `DiscordBot (https://github.com/20Youssef10/discord-mcp, ${CLIENT_VERSION})`;

/** Discord epoch (2015-01-01) used to derive timestamps from snowflake ids. */
export const DISCORD_EPOCH_MS = 1_420_070_400_000;

export function snowflakeToIso(id: string): string {
  if (!/^\d{1,20}$/.test(id)) return new Date(0).toISOString();
  return new Date(Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS).toISOString();
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface DiscordRestOptions {
  readonly token: string;
  /** Test hook only. Production code never overrides this. */
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly cacheTtlMs?: number;
  readonly maxRateLimitWaitMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly maxAttempts?: number;
}

type Query = Record<string, string | number | boolean | readonly (string | number)[] | undefined>;

interface RequestInitEx {
  readonly query?: Query;
  readonly body?: unknown;
  readonly reason?: string;
  readonly cacheKey?: string;
  readonly invalidate?: readonly string[];
}

function buildQuery(query: Query | undefined): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) params.append(key, String(item));
    else params.append(key, typeof value === 'boolean' ? String(value) : String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** Discord timestamps carry microseconds and `+00:00`; canonicalise every ISO string in a payload. */
const ISO_DISCORD = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function normalize(value: unknown): unknown {
  if (typeof value === 'string')
    return ISO_DISCORD.test(value) ? new Date(value).toISOString() : value;
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>))
      out[key] = normalize(item);
    return out;
  }
  return value;
}

const CODE_TO_ERROR: Readonly<Record<number, ErrorCode>> = {
  10003: 'NOT_FOUND', // Unknown Channel
  10004: 'NOT_FOUND', // Unknown Guild
  10007: 'NOT_FOUND', // Unknown Member
  10008: 'NOT_FOUND', // Unknown Message
  30003: 'DISCORD_LIMIT_REACHED', // Max pins reached
  30005: 'DISCORD_LIMIT_REACHED', // Maximum number of guild roles reached
  30013: 'DISCORD_LIMIT_REACHED', // Maximum number of channels reached
  50001: 'DISCORD_PERMISSION_MISSING', // Missing Access
  50005: 'FORBIDDEN', // Cannot edit a message authored by another user
  50007: 'VALIDATION_FAILED', // Cannot send messages in a non-text channel
  50013: 'DISCORD_PERMISSION_MISSING', // Missing Permissions
  60036: 'DISCORD_TWO_FACTOR_REQUIRED',
  130000: 'DISCORD_API_UNAVAILABLE',
};

function mapDiscordError(
  status: number,
  body: { code?: number; message?: string } | null,
): DiscordMcpError {
  const code = body?.code;
  const message = String(body?.message ?? '').slice(0, 300);
  const details = { status, discord_code: code ?? null, discord_message: message || null };
  const mapped = code !== undefined ? CODE_TO_ERROR[code] : undefined;
  const retryable = code === 130000 || status === 429 || status >= 500;
  if (mapped) {
    return new DiscordMcpError(mapped, `Discord rejected the request: ${message || mapped}.`, {
      details,
      retryable,
    });
  }
  const byStatus: Record<number, ErrorCode> = {
    400: 'VALIDATION_FAILED',
    403: 'DISCORD_PERMISSION_MISSING',
    404: 'NOT_FOUND',
    413: 'VALIDATION_FAILED',
    429: 'DISCORD_RATE_LIMITED',
  };
  const fallback: ErrorCode =
    status >= 500 ? 'DISCORD_API_UNAVAILABLE' : (byStatus[status] ?? 'DISCORD_API_ERROR');
  return new DiscordMcpError(
    fallback,
    `Discord rejected the request (HTTP ${status}): ${message || 'no details'}.`,
    {
      details,
      retryable,
    },
  );
}

interface BucketState {
  remaining: number;
  resetAt: number;
  limit: number;
}

/** Per-bucket limiter driven by Discord's headers; also holds the global lock. */
export class RateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly locks = new Map<string, Promise<void>>();
  private globalResetAt = 0;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;

  constructor(sleep: (milliseconds: number) => Promise<void>, now: () => number) {
    this.sleep = sleep;
    this.now = now;
  }

  async waitFor(key: string, maxWaitMs: number): Promise<void> {
    // Serialise callers per bucket so parallel requests observe each other's remaining budget.
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(key, tail);
    await previous;
    try {
      const now = this.now();
      const bucket = this.buckets.get(key);
      const bucketDelay = bucket && bucket.remaining <= 0 ? bucket.resetAt - now : 0;
      const delay = Math.max(this.globalResetAt - now, bucketDelay);
      if (delay > 0) {
        if (delay > maxWaitMs) {
          throw new DiscordMcpError(
            'DISCORD_RATE_LIMITED',
            `Discord rate limit: retry in about ${Math.ceil(delay / 1000)} seconds.`,
            { retryable: true, details: { retry_after_ms: Math.ceil(delay) } },
          );
        }
        await this.sleep(delay + 25);
      }
      const current = this.buckets.get(key);
      if (current && current.remaining > 0) current.remaining -= 1;
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  update(key: string, headers: Headers, retryAfterMs?: number, global = false): void {
    const now = this.now();
    if (global) {
      this.globalResetAt = now + (retryAfterMs ?? 1000);
      return;
    }
    const state = this.buckets.get(key) ?? { remaining: 1, resetAt: 0, limit: 1 };
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const resetAfter = headers.get('x-ratelimit-reset-after');
    const limit = Number(headers.get('x-ratelimit-limit'));
    if (retryAfterMs !== undefined) {
      state.remaining = 0;
      state.resetAt = now + retryAfterMs;
    } else {
      if (Number.isFinite(remaining)) state.remaining = remaining;
      if (resetAfter !== null && Number.isFinite(Number(resetAfter))) {
        state.resetAt = now + Number(resetAfter) * 1000;
      }
    }
    if (Number.isFinite(limit)) state.limit = limit;
    this.buckets.set(key, state);
  }

  /** Read-only health snapshot for `discord://server/status`; never contains secrets. */
  snapshot(): RateLimitHealth {
    const now = this.now();
    let exhausted = 0;
    let nextResetAt: number | null = this.globalResetAt > now ? this.globalResetAt : null;
    for (const state of this.buckets.values()) {
      if (state.remaining <= 0 && state.resetAt > now) {
        exhausted += 1;
        if (nextResetAt === null || state.resetAt < nextResetAt) nextResetAt = state.resetAt;
      }
    }
    return {
      bucketCount: this.buckets.size,
      exhaustedBuckets: exhausted,
      globallyLimited: this.globalResetAt > now,
      ...(nextResetAt !== null
        ? { nextResetAt: new Date(nextResetAt).toISOString() }
        : { nextResetAt: null }),
    };
  }
}

export class DiscordRestClient implements DiscordRestPort {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly cacheTtlMs: number;
  private readonly maxRateLimitWaitMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly limiter: RateLimiter;
  private readonly cache = new Map<string, { expiresAt: number; value: unknown }>();
  private readonly bucketHashes = new Map<string, string>();
  private static readonly MAX_CACHE_ENTRIES = 1_000;

  constructor(options: DiscordRestOptions) {
    if (!options.token) throw new Error('DiscordRestClient needs a bot token');
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? DISCORD_API_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.clock = options.clock ?? { now: () => new Date(), nowIso: () => new Date().toISOString() };
    this.logger = options.logger ?? createNullLogger();
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
    this.maxRateLimitWaitMs = options.maxRateLimitWaitMs ?? 5_000;
    this.sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.maxAttempts = options.maxAttempts ?? 3;
    this.limiter = new RateLimiter(this.sleep, () => this.clock.now().getTime());
  }

  /** Discord user id of the bot, learned from the first identity call. */
  botUserId: string | null = null;

  private async request<T>(method: string, path: string, init: RequestInitEx = {}): Promise<T> {
    const url = `${this.baseUrl}${path}${buildQuery(init.query)}`;
    const route = `${method} ${path.replace(/[0-9]{5,}/g, '{id}')}`;
    const major = path.split('/')[2] ?? '';
    const now = () => this.clock.now().getTime();
    if (method === 'GET' && init.cacheKey) {
      const hit = this.cache.get(init.cacheKey);
      if (hit && hit.expiresAt > now()) return hit.value as T;
      if (hit) this.cache.delete(init.cacheKey);
    }
    const headers: Record<string, string> = {
      Authorization: `Bot ${this.token}`,
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    };
    let payload: string | undefined;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(init.body);
    }
    if (init.reason) headers['X-Audit-Log-Reason'] = encodeReason(init.reason);

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const hash = this.bucketHashes.get(route);
      const bucketKey = hash ? `${hash}|${major}` : `${route}|${major}`;
      await this.limiter.waitFor(bucketKey, this.maxRateLimitWaitMs);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: payload,
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        const canRetry = method !== 'POST' && attempt < this.maxAttempts;
        if (canRetry) {
          await this.sleep(200 * 2 ** (attempt - 1));
          continue;
        }
        throw new DiscordMcpError('DISCORD_API_UNAVAILABLE', 'Discord could not be reached.', {
          retryable: true,
          cause: error,
        });
      }

      const bucketHeader = response.headers.get('x-ratelimit-bucket');
      if (bucketHeader) this.bucketHashes.set(route, bucketHeader);

      if (response.status === 429) {
        const body = (await response.json().catch(() => null)) as {
          retry_after?: number;
          global?: boolean;
        } | null;
        const retryAfterMs =
          typeof body?.retry_after === 'number'
            ? body.retry_after * 1000
            : Math.max(Number(response.headers.get('retry-after')) * 1000 || 0, 500);
        this.limiter.update(bucketKey, response.headers, retryAfterMs, Boolean(body?.global));
        this.logger.warn('discord rate limited', {
          path,
          global: Boolean(body?.global),
          retry_after_ms: retryAfterMs,
        });
        if (attempt < this.maxAttempts) continue;
        throw new DiscordMcpError(
          'DISCORD_RATE_LIMITED',
          'Discord is rate limiting this request. Retry later.',
          { retryable: true, details: { retry_after_ms: Math.ceil(retryAfterMs) } },
        );
      }

      this.limiter.update(bucketKey, response.headers);

      if (response.status >= 500) {
        if (method !== 'POST' && attempt < this.maxAttempts) {
          await this.sleep(300 * 2 ** (attempt - 1));
          continue;
        }
        throw new DiscordMcpError(
          'DISCORD_API_UNAVAILABLE',
          'Discord had an internal error. Retry later.',
          {
            retryable: true,
            details: { status: response.status },
          },
        );
      }

      if (response.status === 401) {
        throw new DiscordMcpError(
          'DISCORD_AUTH_INVALID',
          'Discord rejected the bot token (HTTP 401).',
          {
            retryable: false,
          },
        );
      }

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          code?: number;
          message?: string;
        } | null;
        throw mapDiscordError(response.status, body);
      }

      const raw = response.status === 204 ? undefined : await response.json();
      const value = normalize(raw) as T;
      if (init.invalidate) for (const prefix of init.invalidate) this.invalidatePrefix(prefix);
      if (method === 'GET' && init.cacheKey) this.cacheSet(init.cacheKey, value, now());
      return value;
    }
    throw new DiscordMcpError('DISCORD_API_ERROR', 'Discord request failed.');
  }

  private invalidatePrefix(prefix: string): void {
    for (const key of [...this.cache.keys()]) if (key.startsWith(prefix)) this.cache.delete(key);
  }

  private cacheSet(key: string, value: unknown, now: number): void {
    if (this.cacheTtlMs <= 0) return;
    for (const [existingKey, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(existingKey);
    }
    if (this.cache.size >= DiscordRestClient.MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { expiresAt: now + this.cacheTtlMs, value });
  }

  // ---- identity and guilds ---------------------------------------------------------------

  getBotIdentity(): Promise<DiscordUser> {
    return this.request<DiscordUser>('GET', '/users/@me').then((user) => {
      this.botUserId = user.id;
      return user;
    });
  }

  listBotGuilds(
    params: { limit?: number; before?: string; after?: string; withCounts?: boolean } = {},
  ): Promise<DiscordPartialGuild[]> {
    return this.request<DiscordPartialGuild[]>('GET', '/users/@me/guilds', {
      query: {
        limit: params.limit,
        before: params.before,
        after: params.after,
        with_counts: params.withCounts,
      },
    });
  }

  getGuild(guildId: string, params: { withCounts?: boolean } = {}): Promise<DiscordGuild> {
    return this.request<DiscordGuild>('GET', `/guilds/${guildId}`, {
      query: { with_counts: params.withCounts },
      cacheKey: `guild:${guildId}:${params.withCounts ? 1 : 0}`,
    });
  }

  getAuditLog(
    guildId: string,
    params: {
      limit?: number;
      userId?: string;
      actionType?: number;
      before?: string;
      after?: string;
    },
  ): Promise<DiscordAuditLog> {
    return this.request<DiscordAuditLog>('GET', `/guilds/${guildId}/audit-logs`, {
      query: {
        limit: params.limit,
        user_id: params.userId,
        action_type: params.actionType,
        before: params.before,
        after: params.after,
      },
    });
  }

  async getGuildMemberPermissions(guildId: string, userId: string): Promise<bigint> {
    const result = await this.request<{ permissions?: string }>(
      'GET',
      `/guilds/${guildId}/permissions/member/${userId}`,
      {
        cacheKey: `gperm:${guildId}:${userId}`,
      },
    );
    return parsePermissionBits(result.permissions);
  }

  async getChannelMemberPermissions(channelId: string, userId: string): Promise<bigint> {
    const result = await this.request<{ permissions?: string }>(
      'GET',
      `/channels/${channelId}/permissions/member/${userId}`,
      {
        cacheKey: `cperm:${channelId}:${userId}`,
      },
    );
    return parsePermissionBits(result.permissions);
  }

  // ---- channels --------------------------------------------------------------------------

  listGuildChannels(guildId: string): Promise<DiscordChannel[]> {
    return this.request<DiscordChannel[]>('GET', `/guilds/${guildId}/channels`, {
      cacheKey: `channels:${guildId}`,
    });
  }

  getChannel(channelId: string): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('GET', `/channels/${channelId}`, {
      cacheKey: `channel:${channelId}`,
    });
  }

  createGuildChannel(
    guildId: string,
    body: CreateChannelBody,
    reason?: string,
  ): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('POST', `/guilds/${guildId}/channels`, {
      body: channelBodyToDiscord(body),
      reason,
      invalidate: [`channels:${guildId}`],
    });
  }

  editChannel(channelId: string, body: EditChannelBody, reason?: string): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('PATCH', `/channels/${channelId}`, {
      body,
      reason,
      invalidate: [`channel:${channelId}`, 'channels:'],
    });
  }

  async deleteChannel(channelId: string, reason?: string): Promise<void> {
    await this.request<undefined>('DELETE', `/channels/${channelId}`, {
      reason,
      invalidate: ['channel:', 'channels:', 'cperm:'],
    });
  }

  // ---- messages --------------------------------------------------------------------------

  listMessages(
    channelId: string,
    params: { limit?: number; before?: string; after?: string; around?: string },
  ): Promise<DiscordMessage[]> {
    return this.request<DiscordMessage[]>('GET', `/channels/${channelId}/messages`, {
      query: params,
    });
  }

  getMessage(channelId: string, messageId: string): Promise<DiscordMessage> {
    return this.request<DiscordMessage>('GET', `/channels/${channelId}/messages/${messageId}`);
  }

  sendMessage(params: SendMessageParams): Promise<DiscordMessage> {
    const body: Record<string, unknown> = {
      allowed_mentions: toDiscordMentions(params.allowedMentions),
    };
    if (params.content !== undefined) body.content = params.content;
    if (params.embeds?.length) body.embeds = params.embeds;
    if (params.replyToMessageId) body.message_reference = { message_id: params.replyToMessageId };
    return this.request<DiscordMessage>('POST', `/channels/${params.channelId}/messages`, { body });
  }

  editMessage(
    channelId: string,
    messageId: string,
    body: { content?: string; embeds?: EmbedInput[]; allowedMentions?: AllowedMentions },
  ): Promise<DiscordMessage> {
    const payload: Record<string, unknown> = {};
    if (body.content !== undefined) payload.content = body.content;
    if (body.embeds !== undefined) payload.embeds = body.embeds;
    if (body.allowedMentions !== undefined) {
      payload.allowed_mentions = toDiscordMentions(body.allowedMentions);
    }
    return this.request<DiscordMessage>('PATCH', `/channels/${channelId}/messages/${messageId}`, {
      body: payload,
    });
  }

  async deleteMessage(channelId: string, messageId: string, reason?: string): Promise<void> {
    await this.request<undefined>('DELETE', `/channels/${channelId}/messages/${messageId}`, {
      reason,
    });
  }

  createThread(params: {
    channelId: string;
    name: string;
    messageId?: string;
    type?: 10 | 11 | 12;
    autoArchiveDuration?: 60 | 1440 | 4320 | 10080;
    rateLimitPerUser?: number;
  }): Promise<DiscordChannel> {
    const body: Record<string, unknown> = {
      name: params.name,
      auto_archive_duration: params.autoArchiveDuration ?? 1440,
    };
    if (params.rateLimitPerUser !== undefined) body.rate_limit_per_user = params.rateLimitPerUser;
    const path = params.messageId
      ? `/channels/${params.channelId}/messages/${params.messageId}/threads`
      : `/channels/${params.channelId}/threads`;
    if (!params.messageId) body.type = params.type ?? 11;
    return this.request<DiscordChannel>('POST', path, { body });
  }

  async pinMessage(channelId: string, messageId: string): Promise<void> {
    await this.request<undefined>('PUT', `/channels/${channelId}/messages/pins/${messageId}`);
  }

  async unpinMessage(channelId: string, messageId: string): Promise<void> {
    await this.request<undefined>('DELETE', `/channels/${channelId}/messages/pins/${messageId}`);
  }

  /** Paginated pin list (Discord's paginated pins endpoint; `before` is a pinned-at timestamp). */
  listPinnedMessages(
    channelId: string,
    params: { limit?: number; before?: string } = {},
  ): Promise<{ items: DiscordPinnedMessage[]; hasMore: boolean }> {
    return this.request<{ items: DiscordPinnedMessage[]; has_more: boolean }>(
      'GET',
      `/channels/${channelId}/messages/pins`,
      { query: { limit: params.limit, before: params.before } },
    ).then((body) => ({ items: body.items ?? [], hasMore: Boolean(body.has_more) }));
  }

  /** All active threads of a guild (public, private and forum posts). */
  listActiveGuildThreads(guildId: string): Promise<{
    threads: DiscordChannel[];
    members: DiscordThreadMember[];
  }> {
    return this.request<{ threads: DiscordChannel[]; members: DiscordThreadMember[] }>(
      'GET',
      `/guilds/${guildId}/threads/active`,
    ).then((body) => ({ threads: body.threads ?? [], members: body.members ?? [] }));
  }

  /** Users who reacted with one emoji on a message. */
  listMessageReactions(
    channelId: string,
    messageId: string,
    emoji: string,
    params: { limit?: number; after?: string } = {},
  ): Promise<DiscordUser[]> {
    return this.request<DiscordUser[]>(
      'GET',
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`,
      { query: { limit: params.limit, after: params.after } },
    );
  }

  /** Local rate-limiter snapshot; makes no Discord call. */
  getRateLimitHealth(): Promise<RateLimitHealth> {
    return Promise.resolve(this.limiter.snapshot());
  }

  // ---- members and roles -----------------------------------------------------------------

  getGuildMember(guildId: string, userId: string): Promise<DiscordMember> {
    return this.request<DiscordMember>('GET', `/guilds/${guildId}/members/${userId}`);
  }

  listGuildMembers(
    guildId: string,
    params: { limit?: number; after?: string } = {},
  ): Promise<DiscordMember[]> {
    return this.request<DiscordMember[]>('GET', `/guilds/${guildId}/members`, { query: params });
  }

  listGuildRoles(guildId: string): Promise<DiscordRole[]> {
    return this.request<DiscordRole[]>('GET', `/guilds/${guildId}/roles`, {
      cacheKey: `roles:${guildId}`,
    });
  }

  createGuildRole(guildId: string, body: CreateRoleBody, reason?: string): Promise<DiscordRole> {
    return this.request<DiscordRole>('POST', `/guilds/${guildId}/roles`, {
      body,
      reason,
      invalidate: [`roles:${guildId}`, `gperm:`],
    });
  }

  editGuildRole(
    guildId: string,
    roleId: string,
    body: EditRoleBody,
    reason?: string,
  ): Promise<DiscordRole> {
    return this.request<DiscordRole>('PATCH', `/guilds/${guildId}/roles/${roleId}`, {
      body,
      reason,
      invalidate: [`roles:${guildId}`, 'gperm:', 'cperm:'],
    });
  }

  async addMemberRole(
    guildId: string,
    userId: string,
    roleId: string,
    reason?: string,
  ): Promise<void> {
    await this.request<undefined>('PUT', `/guilds/${guildId}/members/${userId}/roles/${roleId}`, {
      reason,
      invalidate: [`gperm:${guildId}:${userId}`],
    });
  }

  async removeMemberRole(
    guildId: string,
    userId: string,
    roleId: string,
    reason?: string,
  ): Promise<void> {
    await this.request<undefined>(
      'DELETE',
      `/guilds/${guildId}/members/${userId}/roles/${roleId}`,
      { reason, invalidate: [`gperm:${guildId}:${userId}`] },
    );
  }

  async timeoutMember(
    guildId: string,
    userId: string,
    untilIso: string | null,
    reason?: string,
  ): Promise<void> {
    await this.request<undefined>('PATCH', `/guilds/${guildId}/members/${userId}`, {
      body: { communication_disabled_until: untilIso },
      reason,
    });
  }

  async kickMember(guildId: string, userId: string, reason?: string): Promise<void> {
    await this.request<undefined>('DELETE', `/guilds/${guildId}/members/${userId}`, { reason });
  }

  async banMember(
    guildId: string,
    userId: string,
    params: { deleteMessageSeconds?: number; reason?: string } = {},
  ): Promise<void> {
    await this.request<undefined>('PUT', `/guilds/${guildId}/bans/${userId}`, {
      body: { delete_message_seconds: params.deleteMessageSeconds ?? 0 },
      reason: params.reason,
    });
  }

  async unbanMember(guildId: string, userId: string): Promise<void> {
    await this.request<undefined>('DELETE', `/guilds/${guildId}/bans/${userId}`);
  }

  listGuildBans(
    guildId: string,
    params: { limit?: number; before?: string; after?: string } = {},
  ): Promise<DiscordBan[]> {
    return this.request<DiscordBan[]>('GET', `/guilds/${guildId}/bans`, {
      query: { limit: params.limit, before: params.before, after: params.after },
    });
  }

  getGuildBan(guildId: string, userId: string): Promise<DiscordBan> {
    return this.request<DiscordBan>('GET', `/guilds/${guildId}/bans/${userId}`);
  }

  /** Read counterpart of `pruneMembers`: how many members Discord would remove. */
  countGuildPrune(
    guildId: string,
    params: { days: number; includeRoles?: readonly string[] },
  ): Promise<{ pruned: number }> {
    return this.request<{ pruned: number }>('GET', `/guilds/${guildId}/prune`, {
      query: {
        days: params.days,
        ...(params.includeRoles?.length ? { include_roles: [...params.includeRoles] } : {}),
      },
    });
  }

  // ---- scheduled events ------------------------------------------------------------------

  listScheduledEvents(
    guildId: string,
    params: { withUserCount?: boolean } = {},
  ): Promise<DiscordScheduledEvent[]> {
    return this.request<DiscordScheduledEvent[]>('GET', `/guilds/${guildId}/scheduled-events`, {
      query: { with_user_count: params.withUserCount === true },
    });
  }

  getScheduledEvent(guildId: string, eventId: string): Promise<DiscordScheduledEvent> {
    return this.request<DiscordScheduledEvent>(
      'GET',
      `/guilds/${guildId}/scheduled-events/${eventId}`,
    );
  }

  createScheduledEvent(
    guildId: string,
    body: CreateScheduledEventBody,
  ): Promise<DiscordScheduledEvent> {
    return this.request<DiscordScheduledEvent>('POST', `/guilds/${guildId}/scheduled-events`, {
      body: eventBody(body),
    });
  }

  editScheduledEvent(
    guildId: string,
    eventId: string,
    body: EditScheduledEventBody,
  ): Promise<DiscordScheduledEvent> {
    return this.request<DiscordScheduledEvent>(
      'PATCH',
      `/guilds/${guildId}/scheduled-events/${eventId}`,
      {
        body: eventBody(body),
      },
    );
  }

  async deleteScheduledEvent(guildId: string, eventId: string): Promise<void> {
    await this.request<undefined>('DELETE', `/guilds/${guildId}/scheduled-events/${eventId}`);
  }

  listScheduledEventUsers(
    guildId: string,
    eventId: string,
    params: { limit?: number; after?: string; withMember?: boolean } = {},
  ): Promise<
    {
      user: DiscordUser;
      member?: { nick?: string | null; roles?: string[]; joined_at?: string | null };
    }[]
  > {
    return this.request<
      {
        user: DiscordUser;
        member?: { nick?: string | null; roles?: string[]; joined_at?: string | null };
      }[]
    >('GET', `/guilds/${guildId}/scheduled-events/${eventId}/users`, {
      query: {
        limit: params.limit,
        after: params.after,
        with_member: params.withMember === true ? true : undefined,
      },
    });
  }

  // ---- account-level and completion -------------------------------------------------

  getUser(userId: string): Promise<DiscordUser> {
    return this.request<DiscordUser>('GET', `/users/${userId}`);
  }

  listDmChannels(): Promise<DiscordChannel[]> {
    return this.request<DiscordChannel[]>('GET', '/users/@me/channels');
  }

  createDm(recipientId: string): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('POST', '/users/@me/channels', {
      body: { recipient_id: recipientId },
    });
  }

  async leaveGuild(guildId: string): Promise<void> {
    await this.request<undefined>('DELETE', `/users/@me/guilds/${guildId}`);
  }

  pruneMembers(
    guildId: string,
    body: { days: number; includeRoles?: readonly string[]; reason?: string },
  ): Promise<{ pruned: number }> {
    return this.request<{ pruned: number }>('POST', `/guilds/${guildId}/prune`, {
      body: {
        days: body.days,
        ...(body.includeRoles?.length ? { include_roles: [...body.includeRoles] } : {}),
      },
      reason: body.reason,
    });
  }

  async bulkDeleteMessages(
    channelId: string,
    messageIds: readonly string[],
    reason?: string,
  ): Promise<void> {
    await this.request<undefined>('POST', `/channels/${channelId}/messages/bulk-delete`, {
      body: { messages: [...messageIds] },
      reason,
    });
  }

  async deleteRole(guildId: string, roleId: string, reason?: string): Promise<void> {
    await this.request<undefined>('DELETE', `/guilds/${guildId}/roles/${roleId}`, {
      reason,
      // Deleting a role changes every resolved permission, just like editing one.
      invalidate: [`roles:${guildId}`, 'gperm:', 'cperm:'],
    });
  }

  crosspostMessage(channelId: string, messageId: string): Promise<DiscordMessage> {
    return this.request<DiscordMessage>(
      'POST',
      `/channels/${channelId}/messages/${messageId}/crosspost`,
    );
  }

  followChannel(
    sourceChannelId: string,
    targetChannelId: string,
    reason?: string,
  ): Promise<{ webhook_id: string }> {
    return this.request<{ webhook_id: string }>('POST', `/channels/${sourceChannelId}/followers`, {
      body: { webhook_channel_id: targetChannelId },
      reason,
    });
  }

  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.request<undefined>(
      'PUT',
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeEmoji(emoji)}/@me`,
    );
  }

  async removeReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.request<undefined>(
      'DELETE',
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeEmoji(emoji)}/@me`,
    );
  }

  // ---- AutoMod -----------------------------------------------------------------------------

  listAutomodRules(guildId: string): Promise<Record<string, unknown>[]> {
    return this.request<Record<string, unknown>[]>(
      'GET',
      `/guilds/${guildId}/auto-moderation/rules`,
    );
  }

  getAutomodRule(guildId: string, ruleId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      'GET',
      `/guilds/${guildId}/auto-moderation/rules/${ruleId}`,
    );
  }

  createAutomodRule(
    guildId: string,
    body: Record<string, unknown>,
    reason?: string,
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      'POST',
      `/guilds/${guildId}/auto-moderation/rules`,
      { body, reason, invalidate: [`automod:${guildId}`] },
    );
  }

  editAutomodRule(
    guildId: string,
    ruleId: string,
    body: Record<string, unknown>,
    reason?: string,
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      'PATCH',
      `/guilds/${guildId}/auto-moderation/rules/${ruleId}`,
      { body, reason, invalidate: [`automod:${guildId}`] },
    );
  }

  async deleteAutomodRule(guildId: string, ruleId: string, reason?: string): Promise<void> {
    await this.request<undefined>('DELETE', `/guilds/${guildId}/auto-moderation/rules/${ruleId}`, {
      reason,
      invalidate: [`automod:${guildId}`],
    });
  }

  // ---- Phase 3 community & safety ---------------------------------------------------------

  async putChannelPermission(
    channelId: string,
    targetId: string,
    body: { type: 0 | 1; allow?: string; deny?: string },
    reason?: string,
  ): Promise<void> {
    await this.request<undefined>('PUT', `/channels/${channelId}/permissions/${targetId}`, {
      body,
      reason,
      invalidate: [`cperm:${channelId}:`],
    });
  }

  async deleteChannelPermission(
    channelId: string,
    targetId: string,
    reason?: string,
  ): Promise<void> {
    await this.request<undefined>('DELETE', `/channels/${channelId}/permissions/${targetId}`, {
      reason,
      invalidate: [`cperm:${channelId}:`],
    });
  }

  async patchGuildMember(
    guildId: string,
    userId: string,
    body: { nick?: string | null; mute?: boolean; deaf?: boolean; channel_id?: string | null },
    reason?: string,
  ): Promise<void> {
    await this.request<undefined>('PATCH', `/guilds/${guildId}/members/${userId}`, {
      body,
      reason,
      invalidate: [`gperm:${guildId}:${userId}`],
    });
  }

  listArchivedThreads(
    channelId: string,
    kind: 'public' | 'private',
    params: { limit?: number; before?: string } = {},
  ): Promise<{ threads: DiscordChannel[]; has_more: boolean }> {
    const path =
      kind === 'private'
        ? `/channels/${channelId}/threads/archived/private`
        : `/channels/${channelId}/threads/archived/public`;
    return this.request<{ threads: DiscordChannel[]; has_more: boolean }>('GET', path, {
      query: { limit: params.limit, before: params.before },
    }).then((body) => ({ threads: body.threads ?? [], has_more: Boolean(body.has_more) }));
  }

  updateThread(
    channelId: string,
    body: {
      name?: string;
      archived?: boolean;
      locked?: boolean;
      auto_archive_duration?: 60 | 1440 | 4320 | 10080;
      rate_limit_per_user?: number | null;
    },
  ): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('PATCH', `/channels/${channelId}`, { body });
  }

  createForumPost(
    channelId: string,
    body: {
      thread_name: string;
      content?: string;
      embeds?: EmbedInput[];
      applied_tags?: string[];
      auto_archive_duration?: 60 | 1440 | 4320 | 10080;
    },
  ): Promise<DiscordChannel> {
    return this.request<DiscordChannel>('POST', `/channels/${channelId}/threads`, {
      body: {
        name: body.thread_name,
        auto_archive_duration: body.auto_archive_duration ?? 1440,
        ...(body.applied_tags ? { applied_tags: body.applied_tags } : {}),
        message: {
          ...(body.content ? { content: body.content } : {}),
          ...(body.embeds ? { embeds: body.embeds } : {}),
        },
      },
    });
  }

  createPollMessage(
    channelId: string,
    body: {
      question: string;
      answers: string[];
      duration_hours: number;
      allow_multiselect?: boolean;
    },
  ): Promise<DiscordMessage> {
    return this.request<DiscordMessage>('POST', `/channels/${channelId}/messages`, {
      body: {
        poll: {
          question: { text: body.question },
          answers: body.answers.map((text) => ({ poll_media: { text } })),
          duration_hours: body.duration_hours,
          allow_multiselect: body.allow_multiselect ?? false,
          layout_type: 1,
        },
      },
    });
  }

  async endPoll(channelId: string, messageId: string): Promise<void> {
    await this.request<undefined>('POST', `/channels/${channelId}/polls/${messageId}/expire`);
  }

  getPollVoters(
    channelId: string,
    messageId: string,
    answerId: number,
    params: { limit?: number; after?: string } = {},
  ): Promise<{ users: DiscordUser[]; has_more: boolean }> {
    return this.request<{ users: DiscordUser[]; has_more: boolean }>(
      'GET',
      `/channels/${channelId}/polls/${messageId}/answers/${answerId}`,
      { query: { limit: params.limit, after: params.after } },
    ).then((body) => ({ users: body.users ?? [], has_more: Boolean(body.has_more) }));
  }

  listChannelInvites(channelId: string): Promise<Record<string, unknown>[]> {
    return this.request<Record<string, unknown>[]>('GET', `/channels/${channelId}/invites`);
  }

  listGuildInvites(guildId: string): Promise<Record<string, unknown>[]> {
    return this.request<Record<string, unknown>[]>('GET', `/guilds/${guildId}/invites`);
  }

  createInvite(
    channelId: string,
    body: { max_age_seconds?: number; max_uses?: number; temporary?: boolean; unique?: boolean },
    reason?: string,
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/channels/${channelId}/invites`, {
      body: {
        ...(body.max_age_seconds !== undefined ? { max_age: body.max_age_seconds } : {}),
        ...(body.max_uses !== undefined ? { max_uses: body.max_uses } : {}),
        ...(body.temporary !== undefined ? { temporary: body.temporary } : {}),
        ...(body.unique !== undefined ? { unique: body.unique } : {}),
      },
      reason,
    });
  }

  async deleteInvite(code: string, reason?: string): Promise<void> {
    await this.request<undefined>('DELETE', `/invites/${encodeURIComponent(code)}`, { reason });
  }

  listChannelWebhooks(channelId: string): Promise<Record<string, unknown>[]> {
    return this.request<Record<string, unknown>[]>('GET', `/channels/${channelId}/webhooks`);
  }

  listGuildWebhooks(guildId: string): Promise<Record<string, unknown>[]> {
    return this.request<Record<string, unknown>[]>('GET', `/guilds/${guildId}/webhooks`);
  }

  createChannelWebhook(
    channelId: string,
    body: { name: string; avatar?: string },
    reason?: string,
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/channels/${channelId}/webhooks`, {
      body,
      reason,
    });
  }

  async deleteWebhook(webhookId: string, reason?: string): Promise<void> {
    await this.request<undefined>('DELETE', `/webhooks/${webhookId}`, { reason });
  }

  listGuildEmojis(guildId: string): Promise<Record<string, unknown>[]> {
    return this.request<Record<string, unknown>[]>('GET', `/guilds/${guildId}/emojis`);
  }

  listGuildStickers(guildId: string): Promise<Record<string, unknown>[]> {
    return this.request<Record<string, unknown>[]>('GET', `/guilds/${guildId}/stickers`);
  }

  getGatewayBot(): Promise<GatewayBotInfo> {
    return this.request<GatewayBotInfo>('GET', '/gateway/bot');
  }
}

/** Reaction emojis travel in the URL path: escape everything, then restore the `name:id` colons. */
function encodeEmoji(emoji: string): string {
  return encodeURIComponent(emoji).replace(/%3A/gi, ':');
}

/** URL-encode an audit-log reason, truncating by code point so no percent escape is split. */
function encodeReason(reason: string): string {
  let out = '';
  for (const char of reason) {
    let encoded: string;
    try {
      encoded = encodeURIComponent(char);
    } catch {
      encoded = '%EF%BF%BD';
    }
    if (out.length + encoded.length > 512) break;
    out += encoded;
  }
  return out;
}

const CHANNEL_KIND_TO_DISCORD: Record<CreateChannelBody['type'], number> = {
  text: 0,
  announcement: 5,
  voice: 2,
  stage: 13,
  forum: 15,
  category: 4,
};

function channelBodyToDiscord(body: CreateChannelBody): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: body.name,
    type: CHANNEL_KIND_TO_DISCORD[body.type],
  };
  if (body.topic !== undefined) out.topic = body.topic;
  if (body.parentId !== undefined) out.parent_id = body.parentId;
  if (body.position !== undefined) out.position = body.position;
  if (body.rateLimitPerUser !== undefined) out.rate_limit_per_user = body.rateLimitPerUser;
  if (body.nsfw !== undefined) out.nsfw = body.nsfw;
  if (body.userLimit !== undefined) out.user_limit = body.userLimit;
  if (body.bitrate !== undefined) out.bitrate = body.bitrate;
  return out;
}

function toDiscordMentions(mentions: AllowedMentions): Record<string, unknown> {
  // `parse` is optional at runtime: the policy layer omits it entirely when an
  // explicit allow-list is present (Discord requires the two to be mutually
  // exclusive). The port type still declares it required, so read it defensively.
  const parse = (mentions as { parse?: readonly ('users' | 'everyone' | 'roles')[] }).parse;
  const users = mentions.users ? [...mentions.users] : undefined;
  const roles = mentions.roles ? [...mentions.roles] : undefined;
  const hasExplicitIds = (users?.length ?? 0) > 0 || (roles?.length ?? 0) > 0;

  const out: Record<string, unknown> = {};
  if (parse !== undefined && !hasExplicitIds) out.parse = [...parse];
  out.replied_user = mentions.repliedUser ?? false;
  if (users !== undefined) out.users = users;
  if (roles !== undefined) out.roles = roles;
  return out;
}

function eventBody(
  body: CreateScheduledEventBody | EditScheduledEventBody,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (body.name !== undefined) out.name = body.name;
  if (body.description !== undefined) out.description = body.description;
  if (body.channelId !== undefined) out.channel_id = body.channelId;
  if (body.location !== undefined) out.entity_metadata = { location: body.location };
  if (body.scheduledStartTime !== undefined) out.scheduled_start_time = body.scheduledStartTime;
  if (body.scheduledEndTime !== undefined) out.scheduled_end_time = body.scheduledEndTime;
  const status = (body as { status?: number }).status;
  if (status !== undefined) out.status = status as never;
  if (body.entityType !== undefined) out.entity_type = body.entityType;
  if ('privacyLevel' in body && body.privacyLevel !== undefined)
    out.privacy_level = body.privacyLevel;
  return out;
}

function createNullLogger(): Logger {
  const noop = (): void => undefined;
  const logger: Logger = {
    level: 'error',
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
  };
  return logger;
}
