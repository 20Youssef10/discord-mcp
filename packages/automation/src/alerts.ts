/**
 * Outbound failure/destructive-action alerts: HMAC-SHA256 signed POST callbacks.
 *
 * Payload contract: timestamps, IDs and status codes only — never message content, tokens,
 * bot credentials or Discord user private data. The URL is validated at startup (HTTPS only,
 * no credentials, no loopback/private IP literals) and requests use `redirect: 'error'` so a
 * redirect cannot turn an alert into an SSRF or leak the signature to another host.
 */
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { Clock, Logger } from '@discord-mcp/contracts';

export type AlertType = 'job_dead_letter' | 'destructive_action';

export interface AlertEvent {
  readonly type: AlertType;
  readonly occurred_at: string;
  readonly principal_id?: string;
  readonly guild_id?: string | null;
  readonly tool?: string;
  readonly job_id?: string;
  readonly error_code?: string | null;
  readonly correlation_id?: string;
}

export interface AlertWebhookOptions {
  readonly url: string;
  readonly secret: string;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

function isPrivateIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const a = Number(address.split('.')[0]);
    const b = Number(address.split('.')[1]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    return (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    );
  }
  return false;
}

/** Fails closed on non-HTTPS URLs, embedded credentials and local/private IP literals. */
export function validateAlertWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('AUTOMATION_ALERT_WEBHOOK_URL must be a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new Error('AUTOMATION_ALERT_WEBHOOK_URL must use https');
  }
  if (url.username || url.password) {
    throw new Error('AUTOMATION_ALERT_WEBHOOK_URL must not contain credentials');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || isPrivateIp(host)) {
    throw new Error('AUTOMATION_ALERT_WEBHOOK_URL must not target a loopback or private address');
  }
  return url;
}

/** Computes the documented signature: `sha256=<HMAC-SHA256(secret, "<timestamp>.<body>")>`. */
export function signAlert(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export class AlertWebhook {
  private readonly url: string;
  private readonly secret: string;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: AlertWebhookOptions) {
    this.url = validateAlertWebhookUrl(options.url).toString();
    if (!options.secret || options.secret.length < 16) {
      throw new Error('AUTOMATION_ALERT_WEBHOOK_SECRET must be at least 16 characters');
    }
    this.secret = options.secret;
    this.clock = options.clock;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  /** Delivers one alert; delivery errors are logged and swallowed so alerts never break the caller. */
  async send(event: AlertEvent): Promise<boolean> {
    const timestamp = String(Math.floor(this.clock.now().getTime() / 1000));
    const body = JSON.stringify(event);
    const signature = signAlert(this.secret, timestamp, body);
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'DiscordBot (https://github.com/20Youssef10/discord-mcp, v0.4.0)',
          'X-Discord-Mcp-Timestamp': timestamp,
          'X-Discord-Mcp-Signature': signature,
          'X-Discord-Mcp-Event': event.type,
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        this.logger.warn('alert webhook rejected the callback', {
          type: event.type,
          status: response.status,
        });
        return false;
      }
      return true;
    } catch (error) {
      this.logger.warn('alert webhook delivery failed', {
        type: event.type,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}
