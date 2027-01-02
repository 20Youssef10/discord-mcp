import type { Clock, DiscordRestPort, Logger } from '@discord-mcp/contracts';
import type { AnalyticsService } from '@discord-mcp/analytics';

/** Gateway intents this client can subscribe to. */
export const GATEWAY_INTENTS = {
  guilds: 1 << 0,
  guildMembers: 1 << 1,
  guildPresences: 1 << 8,
  guildScheduledEvents: 1 << 16,
} as const;

export const GATEWAY_VERSION = 10;

export const GATEWAY_CLOSE_CODES: Readonly<Record<number, string>> = {
  4000: 'Unknown error',
  4001: 'Unknown opcode',
  4002: 'Decode error',
  4003: 'Not authenticated',
  4004: 'Authentication failed',
  4005: 'Already authenticated',
  4006: 'Invalid seq',
  4007: 'Rate limited',
  4008: 'Session timed out',
  4009: 'Invalid session',
  4010: 'Invalid shard',
  4011: 'Sharding required',
  4012: 'Invalid API version',
  4013: 'Invalid intent(s)',
  4014: 'Disallowed intent(s)',
};

const FATAL_CODES: ReadonlySet<number> = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const SESSION_RESET_CODES: ReadonlySet<number> = new Set([4006, 4007, 4008, 4009]);

/** Minimal view of a WebSocket so the client is testable without a network. */
export interface GatewaySocket {
  addEventListener(
    type: string,
    listener: (event: { data?: unknown; code?: number; reason?: string }) => void,
  ): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type GatewaySocketFactory = (url: string) => GatewaySocket;

const defaultSocketFactory: GatewaySocketFactory = (url) =>
  new WebSocket(url) as unknown as GatewaySocket;

const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export interface GatewayDeps {
  readonly rest: DiscordRestPort;
  readonly token: string;
  readonly intents: number;
  readonly analytics: AnalyticsService;
  readonly logger: Logger;
  readonly clock?: Clock;
  readonly socketFactory?: GatewaySocketFactory;
  /** Optional shard identity for multi-worker Gateway deployments. */
  readonly shard?: { readonly id: number; readonly count: number };
}

interface Payload {
  readonly op: number;
  readonly d?: unknown;
  readonly s?: number | null;
  readonly t?: string | null;
}

/**
 * Gateway client for structural events only (channels, roles, scheduled events, member
 * joins/leaves when that intent is enabled, bans, threads and Nitro boost changes).
 * It identifies with heartbeats and jitter, resumes after transient drops, backs off on
 * failures and stops for good on fatal close codes. Raw payloads are never logged.
 */
export class GatewayClient {
  private readonly rest: DiscordRestPort;
  private readonly token: string;
  private readonly intents: number;
  private readonly analytics: AnalyticsService;
  private readonly logger: Logger;
  private readonly socketFactory: GatewaySocketFactory;
  private readonly shard?: { readonly id: number; readonly count: number };
  private socket: GatewaySocket | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private heartbeat: ReturnType<typeof setTimeout> | null = null;
  private heartbeatAcked = true;
  private stopped = true;
  private attempts = 0;
  private startedAt: string | null = null;
  private lastDispatchAt: string | null = null;
  private reconnectCount = 0;
  private lastHeartbeatSentAt: number | null = null;
  private lastHeartbeatAckAt: number | null = null;
  private lastPingMs: number | null = null;
  /** Last known `premium_subscription_count` per guild, for boost-change detection. */
  private boostCounts = new Map<string, number>();

  constructor(deps: GatewayDeps) {
    this.rest = deps.rest;
    this.token = deps.token;
    this.intents = deps.intents;
    this.analytics = deps.analytics;
    this.logger = deps.logger;
    this.socketFactory = deps.socketFactory ?? defaultSocketFactory;
    this.shard = deps.shard;
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  /** Structural health snapshot for the `/healthz` endpoint of the gateway worker. No secrets. */
  healthSnapshot(): {
    connected: boolean;
    stopped: boolean;
    shard: { id: number; count: number } | null;
    reconnect_count: number;
    ping_ms: number | null;
    heartbeat_acked: boolean;
    started_at: string | null;
    last_dispatch_at: string | null;
  } {
    return {
      connected: this.connected,
      stopped: this.stopped,
      shard: this.shard ?? null,
      reconnect_count: this.reconnectCount,
      ping_ms: this.lastPingMs,
      heartbeat_acked: this.heartbeatAcked,
      started_at: this.startedAt,
      last_dispatch_at: this.lastDispatchAt,
    };
  }

  /** Stops reconnecting and closes the socket. Resolves once the run loop has ended. */
  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
    const socket = this.socket;
    if (socket) {
      try {
        socket.close(1000, 'shutdown');
      } catch {
        // the socket may already be closed
      }
    }
  }

  /** Connects and keeps the connection alive until `stop()` is called or a fatal close code arrives. */
  async start(): Promise<void> {
    if (this.startedAt === null) this.startedAt = new Date().toISOString();
    this.stopped = false;
    while (!this.stopped) {
      try {
        await this.session();
        this.attempts = 0;
      } catch (error) {
        this.attempts += 1;
        this.reconnectCount += 1;
        this.logger.warn('gateway session failed', {
          attempt: this.attempts,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (this.stopped) return;
      await sleep(
        this.attempts === 0 ? 1_000 : Math.min(30_000, 1_000 * 2 ** Math.min(this.attempts, 5)),
      );
    }
  }

  private session(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.clearHeartbeat();
        if (this.socket !== null) this.socket = null;
        if (error) reject(error);
        else resolve();
      };
      void (async () => {
        try {
          const info = await this.rest.getGatewayBot();
          const baseUrl =
            this.sessionId !== null && this.seq !== null && this.resumeUrl
              ? this.resumeUrl
              : info.url;
          const socket = this.socketFactory(`${baseUrl}?v=${GATEWAY_VERSION}&encoding=json`);
          this.socket = socket;
          socket.addEventListener('message', (event) => this.onMessage(socket, String(event.data)));
          socket.addEventListener('close', (event) => {
            this.onClose(event.code ?? 1006, event.reason ?? '');
            finish();
          });
          socket.addEventListener('error', () => {
            finish(new Error('gateway socket error'));
            try {
              socket.close();
            } catch {
              // the socket may already be closed
            }
          });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      })();
    });
  }

  private clearHeartbeat(): void {
    if (this.heartbeat !== null) {
      clearTimeout(this.heartbeat);
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private sendHeartbeat(socket: GatewaySocket): void {
    if (this.socket !== socket) return;
    if (!this.heartbeatAcked) {
      this.logger.warn('gateway heartbeat not acknowledged; reconnecting');
      this.closeSocket(4000, 'heartbeat timeout');
      return;
    }
    this.heartbeatAcked = false;
    this.lastHeartbeatSentAt = Date.now();
    try {
      socket.send(JSON.stringify({ op: 1, d: this.seq }));
    } catch {
      this.logger.warn('gateway heartbeat send failed; reconnecting');
      this.closeSocket(4000, 'heartbeat send failed');
    }
  }

  private identify(socket: GatewaySocket, interval: number): void {
    this.clearHeartbeat();
    this.heartbeatAcked = true;
    // First heartbeat is jittered so reconnecting clients do not fire together.
    this.heartbeat = setTimeout(
      () => {
        this.sendHeartbeat(socket);
        if (this.socket === socket) {
          this.heartbeat = setInterval(() => this.sendHeartbeat(socket), interval);
        }
      },
      Math.floor(Math.random() * interval),
    );
    if (this.sessionId && this.seq !== null) {
      socket.send(
        JSON.stringify({
          op: 6,
          d: { token: this.token, session_id: this.sessionId, seq: this.seq },
        }),
      );
    } else {
      socket.send(
        JSON.stringify({
          op: 2,
          d: {
            token: this.token,
            intents: this.intents,
            ...(this.shard ? { shard: [this.shard.id, this.shard.count] } : {}),
            properties: { os: process.platform, browser: 'discord-mcp', device: 'discord-mcp' },
          },
        }),
      );
    }
  }

  private onMessage(socket: GatewaySocket, raw: string): void {
    let payload: Payload;
    try {
      payload = JSON.parse(raw) as Payload;
    } catch {
      return;
    }
    if (typeof payload.s === 'number') this.seq = payload.s;
    const data = (payload.d !== null && typeof payload.d === 'object' ? payload.d : {}) as Record<
      string,
      unknown
    >;
    switch (payload.op) {
      case 10: {
        const interval = Number(data.heartbeat_interval ?? 45_000);
        this.identify(socket, Number.isFinite(interval) ? interval : 45_000);
        break;
      }
      case 1:
        // The gateway can request an immediate heartbeat.
        this.sendHeartbeat(socket);
        break;
      case 7:
        this.logger.info('gateway requested a reconnect');
        this.closeSocket(4000, 'reconnect requested');
        break;
      case 9:
        if (payload.d !== true) {
          this.sessionId = null;
          this.seq = null;
          this.resumeUrl = null;
        }
        this.closeSocket(4000, 'invalid session');
        break;
      case 11:
        this.heartbeatAcked = true;
        if (this.lastHeartbeatSentAt !== null) {
          this.lastHeartbeatAckAt = Date.now();
          this.lastPingMs = Math.max(0, this.lastHeartbeatAckAt - this.lastHeartbeatSentAt);
        }
        break;
      case 0:
        this.dispatch(payload.t, data);
        break;
      default:
        break;
    }
  }

  private closeSocket(code: number, reason: string): void {
    this.clearHeartbeat();
    try {
      this.socket?.close(code, reason);
    } catch {
      // the socket may already be closed
    }
  }

  private dispatch(event: string | null | undefined, data: Record<string, unknown>): void {
    if (event === 'READY') {
      const user = (data.user ?? {}) as { id?: string };
      this.sessionId = typeof data.session_id === 'string' ? data.session_id : null;
      this.resumeUrl = typeof data.resume_gateway_url === 'string' ? data.resume_gateway_url : null;
      this.heartbeatAcked = true;
      this.attempts = 0;
      this.logger.info('gateway ready', { user_id: user.id, session_resumed: false });
      return;
    }
    if (event === 'RESUMED') {
      this.heartbeatAcked = true;
      this.attempts = 0;
      this.logger.info('gateway ready', { session_resumed: true });
      return;
    }
    const guildId = data.guild_id;
    if (typeof guildId !== 'string') return;
    this.lastDispatchAt = new Date().toISOString();
    // Structural counters only: no message-content events are subscribed to, and no payload
    // field beyond IDs, kinds and the boost count is read here.
    const kind = event?.startsWith('CHANNEL_')
      ? 'channel'
      : event?.startsWith('GUILD_ROLE_')
        ? 'role'
        : event?.startsWith('GUILD_SCHEDULED_EVENT_')
          ? 'scheduled_event'
          : event === 'GUILD_MEMBER_ADD' || event === 'GUILD_MEMBER_REMOVE'
            ? 'member'
            : event === 'GUILD_BAN_ADD' || event === 'GUILD_BAN_REMOVE'
              ? 'ban'
              : event === 'THREAD_CREATE' || event === 'THREAD_DELETE'
                ? 'thread'
                : null;
    if (kind) {
      void this.analytics.recordGatewayEvent(guildId, kind);
      return;
    }
    if (event === 'GUILD_UPDATE') {
      // Count a Nitro boost change only when the subscription count actually moved; the
      // gateway sends GUILD_UPDATE for many unrelated edits.
      const boosts = Number(data.premium_subscription_count);
      if (Number.isFinite(boosts) && this.boostCounts.get(guildId) !== boosts) {
        this.boostCounts.set(guildId, boosts);
        void this.analytics.recordGatewayEvent(guildId, 'boost');
      }
    }
  }

  private onClose(code: number, reason: string): void {
    const label =
      GATEWAY_CLOSE_CODES[code] ??
      (code === 1006 ? 'Abnormal closure' : code === 1001 ? 'Going away' : `Close code ${code}`);
    this.logger.warn('gateway closed', { code, reason: label, detail: reason.slice(0, 100) });
    if (FATAL_CODES.has(code)) {
      this.stopped = true;
      this.logger.error('gateway closed with a fatal code; not reconnecting', {
        code,
        reason: label,
      });
    }
    if (SESSION_RESET_CODES.has(code)) {
      this.sessionId = null;
      this.seq = null;
      this.resumeUrl = null;
    }
  }
}
