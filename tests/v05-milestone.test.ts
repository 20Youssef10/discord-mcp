/**
 * v0.5.0 milestone coverage: webhook management tools, the announcement-job channel filter,
 * expanded Gateway telemetry (member/ban/thread/boost) and the gateway health snapshot,
 * the analytics export and live smoke scripts, and package metadata (keywords).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalyticsService } from '@discord-mcp/analytics';
import {
  ANALYTICS_METRICS,
  CATALOG_TOOL_NAMES,
  getToolSpec,
  MCP_SCOPES,
} from '@discord-mcp/contracts';
import { createFakeRest, createSilentLogger, FakeClock } from '@discord-mcp/contracts/testing';
import { createSqliteStorage } from '@discord-mcp/storage';
import { GatewayClient, type GatewaySocket } from '@discord-mcp/discord-gateway';
import { GUILD, CHANNEL, harness } from './harness.ts';
import type { Envelope } from './harness.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const run = async (
  h: ReturnType<typeof harness>,
  tool: string,
  args: Record<string, unknown>,
): Promise<Envelope> => (await h.executor.execute(h.principal, tool, args)).envelope as Envelope;

describe('v0.5.0 catalog', () => {
  it('registers the webhook management tools behind the webhooks flag', () => {
    expect(CATALOG_TOOL_NAMES).toHaveLength(86);
    const create = getToolSpec('discord_create_webhook');
    const remove = getToolSpec('discord_delete_webhook');
    expect(create, 'create').toBeTruthy();
    expect(remove, 'delete').toBeTruthy();
    expect(create!.featureFlag).toBe('webhooks');
    expect(remove!.featureFlag).toBe('webhooks');
    expect(create!.risk).toBe('write');
    expect(remove!.risk).toBe('destructive');
    expect(remove!.requiresConfirmation).toBe(true);
    expect(remove!.input.shape.confirmation_token).toBeTruthy();
    for (const spec of [create!, remove!]) {
      for (const scope of spec.scopes) expect(scope).toBe('discord.webhooks.write');
    }
    expect(MCP_SCOPES).toContain('discord.webhooks.write');
  });

  it('accepts a channel filter on discord_list_announcement_jobs', () => {
    const spec = getToolSpec('discord_list_announcement_jobs');
    expect(spec?.input.shape.channel_id).toBeTruthy();
  });

  it('exposes the new gateway metrics in the activity summary metric list', () => {
    for (const metric of ['member_events', 'ban_events', 'thread_events', 'boost_changes']) {
      expect(ANALYTICS_METRICS).toContain(metric);
    }
  });
});

describe('webhook management tools', () => {
  it('hides create/delete behind DISCORD_ENABLE_WEBHOOKS', async () => {
    const h = harness({ profile: 'admin' });
    const hidden = await run(h, 'discord_create_webhook', {
      channel_id: CHANNEL,
      name: 'Deploy bot',
    });
    expect(hidden.error?.code).toBe('FEATURE_DISABLED');
    const hiddenDelete = await run(h, 'discord_delete_webhook', {
      webhook_id: '999',
      reason: 'cleanup',
    });
    expect(hiddenDelete.error?.code).toBe('FEATURE_DISABLED');
  });

  it('creates a webhook and strips the token from the output', async () => {
    const createChannelWebhook = vi.fn(async () => ({
      id: '777',
      name: 'Deploy bot',
      channel_id: CHANNEL,
      token: 'super-secret-webhook-token',
      url: 'https://discord.com/api/webhooks/777/super-secret-webhook-token',
    }));
    const h = harness({
      profile: 'admin',
      flags: { webhooks: true },
      rest: {
        getChannelMemberPermissions: async () => 0x20000000n, // MANAGE_WEBHOOKS
        createChannelWebhook,
      },
    });
    const result = await run(h, 'discord_create_webhook', {
      channel_id: CHANNEL,
      name: 'Deploy bot',
      reason: 'CI notifications',
    });
    expect(result.ok).toBe(true);
    const webhook = (result.data as { webhook: Record<string, unknown> }).webhook;
    expect(webhook).toMatchObject({ id: '777', name: 'Deploy bot' });
    expect(webhook.token).toBeUndefined();
    expect(JSON.stringify(webhook)).not.toContain('super-secret-webhook-token');
    expect(createChannelWebhook).toHaveBeenCalledWith(
      CHANNEL,
      { name: 'Deploy bot' },
      'CI notifications',
    );
  });

  it('refuses to create a webhook when the bot lacks Manage Webhooks in the channel', async () => {
    const h = harness({
      profile: 'admin',
      flags: { webhooks: true },
      rest: { getChannelMemberPermissions: async () => 0n },
    });
    const result = await run(h, 'discord_create_webhook', {
      channel_id: CHANNEL,
      name: 'Deploy bot',
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DISCORD_PERMISSION_MISSING');
  });

  it('deletes a webhook behind the standard confirmation flow', async () => {
    const deleteWebhook = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      flags: { webhooks: true },
      rest: { getGuildMemberPermissions: async () => 0x20000000n, deleteWebhook },
    });
    const args = { webhook_id: '777', reason: 'revoked integration' };
    const challenge = await run(h, 'discord_delete_webhook', args);
    expect(challenge.ok).toBe(false);
    expect(challenge.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(challenge.confirmation?.warnings?.join(' ')).toContain('777');
    const done = await run(h, 'discord_delete_webhook', {
      ...args,
      confirmation_token: challenge.confirmation?.token,
    });
    expect(done.data).toMatchObject({ webhook_id: '777', deleted: true });
    expect(deleteWebhook).toHaveBeenCalledWith('777', 'revoked integration');
  });
});

describe('announcement job channel filter', () => {
  it('lists only jobs announcing into the requested channel', async () => {
    const h = harness({
      profile: 'community_ops',
      allowedChannels: [CHANNEL, '777'],
    });
    const scheduledA = await run(h, 'discord_schedule_announcement', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      content: 'channel A notice',
      run_at: '2026-12-01T10:00:00.000Z',
    });
    expect(scheduledA.ok).toBe(true);
    const otherChannel = '777';
    const scheduledB = await run(h, 'discord_schedule_announcement', {
      guild_id: GUILD,
      channel_id: otherChannel,
      content: 'channel B notice',
      run_at: '2026-12-01T11:00:00.000Z',
    });
    expect(scheduledB.ok).toBe(true);

    const all = await run(h, 'discord_list_announcement_jobs', { guild_id: GUILD });
    expect((all.data as { count: number }).count).toBe(2);
    const filtered = await run(h, 'discord_list_announcement_jobs', {
      guild_id: GUILD,
      channel_id: otherChannel,
    });
    const body = filtered.data as { count: number; jobs: { job_id: string }[] };
    expect(body.count).toBe(1);
    expect((scheduledB.data as { job: { job_id: string } }).job.job_id).toBe(body.jobs[0]?.job_id);
  });
});

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

class FakeSocket implements GatewaySocket {
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.emit('close', { code, reason });
  }

  emit(type: string, event: { data?: unknown; code?: number; reason?: string }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

describe('expanded gateway telemetry and health', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeClient = (): {
    client: GatewayClient;
    socket: FakeSocket;
    events: [string, string][];
  } => {
    const socket = new FakeSocket('wss://gateway.test');
    const events: [string, string][] = [];
    const rest = createFakeRest({
      getGatewayBot: async () => ({
        url: 'wss://gateway.test',
        shards: 1,
        session_start_limit: { total: 1, remaining: 1, reset_after: 0, max_concurrency: 1 },
      }),
    });
    const analytics = {
      recordGatewayEvent: vi.fn(async (guildId: string, kind: string) => {
        events.push([guildId, kind]);
      }),
    } as unknown as AnalyticsService;
    const client = new GatewayClient({
      rest,
      token: 'test-token',
      intents: 1,
      analytics,
      logger: createSilentLogger(),
      socketFactory: () => socket,
    });
    return { client, socket, events };
  };

  const dispatch = (socket: FakeSocket, event: string, data: Record<string, unknown>): void => {
    socket.emit('message', { data: JSON.stringify({ op: 0, t: event, d: data }) });
  };

  /** Lets the session resolve the gateway URL and attach listeners before any dispatch. */
  const settle = async (client: GatewayClient, runPromise: Promise<void>): Promise<void> => {
    client.stop();
    // A reconnect backoff sleep may be in flight; advance past the worst backoff so the
    // run loop observes `stopped` and exits instead of hanging on a fake timer.
    await vi.advanceTimersByTimeAsync(31_000);
    await runPromise;
  };

  it('counts member, ban and thread events as structural kinds', async () => {
    const { client, socket, events } = makeClient();
    const runPromise = client.start();
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41235 } }),
    });
    dispatch(socket, 'GUILD_MEMBER_ADD', { guild_id: GUILD, user: { id: '42' } });
    dispatch(socket, 'GUILD_MEMBER_REMOVE', { guild_id: GUILD, user: { id: '42' } });
    dispatch(socket, 'GUILD_BAN_ADD', { guild_id: GUILD, user: { id: '42' } });
    dispatch(socket, 'GUILD_BAN_REMOVE', { guild_id: GUILD, user: { id: '42' } });
    dispatch(socket, 'THREAD_CREATE', { guild_id: GUILD, id: '43' });
    dispatch(socket, 'THREAD_DELETE', { guild_id: GUILD, id: '43' });
    await settle(client, runPromise);
    expect(events).toEqual([
      [GUILD, 'member'],
      [GUILD, 'member'],
      [GUILD, 'ban'],
      [GUILD, 'ban'],
      [GUILD, 'thread'],
      [GUILD, 'thread'],
    ]);
  });

  it('counts a boost change only when the subscription count actually moves', async () => {
    const { client, socket, events } = makeClient();
    const runPromise = client.start();
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41235 } }),
    });
    dispatch(socket, 'GUILD_UPDATE', { guild_id: GUILD, premium_subscription_count: 3 });
    dispatch(socket, 'GUILD_UPDATE', { guild_id: GUILD, premium_subscription_count: 3 });
    dispatch(socket, 'GUILD_UPDATE', { guild_id: GUILD, premium_subscription_count: 7 });
    dispatch(socket, 'GUILD_UPDATE', { guild_id: GUILD });
    await settle(client, runPromise);
    expect(events).toEqual([
      [GUILD, 'boost'],
      [GUILD, 'boost'],
    ]);
  });

  it('exposes a health snapshot with connection state, ping and dispatch time', async () => {
    const { client, socket } = makeClient();
    const before = client.healthSnapshot();
    expect(before.connected).toBe(false);
    expect(before.stopped).toBe(true);
    expect(before.reconnect_count).toBe(0);
    expect(before.ping_ms).toBeNull();

    const runPromise = client.start();
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41235 } }),
    });
    dispatch(socket, 'CHANNEL_UPDATE', { guild_id: GUILD, id: CHANNEL });
    const connected = client.healthSnapshot();
    expect(connected.connected).toBe(true);
    expect(connected.stopped).toBe(false);
    expect(connected.last_dispatch_at).not.toBeNull();
    expect(connected.started_at).not.toBeNull();

    // Heartbeat round-trip: advance past the jittered first beat, then acknowledge it.
    await vi.advanceTimersByTimeAsync(41235);
    const beat = socket.sent.find((raw) => (JSON.parse(raw) as { op: number }).op === 1);
    expect(beat).toBeTruthy();
    socket.emit('message', { data: JSON.stringify({ op: 11, d: null }) });
    const acked = client.healthSnapshot();
    expect(acked.heartbeat_acked).toBe(true);
    expect(acked.ping_ms).toBeGreaterThanOrEqual(0);

    await settle(client, runPromise);
  });

  it('bumps the reconnect count when a session fails', async () => {
    const socket = new FakeSocket('wss://gateway.test');
    const rest = createFakeRest({
      getGatewayBot: async () => {
        throw new Error('rest down');
      },
    });
    const client = new GatewayClient({
      rest,
      token: 'test-token',
      intents: 1,
      analytics: {} as AnalyticsService,
      logger: createSilentLogger(),
      socketFactory: () => socket,
    });
    const runPromise = client.start();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(client.healthSnapshot().reconnect_count).toBeGreaterThan(0);
    await settle(client, runPromise);
  });
});

describe('gateway metric mapping in the analytics service', () => {
  it('maps every gateway kind to its own metric', async () => {
    const storage = await createSqliteStorage(':memory:');
    const analytics = new AnalyticsService({
      store: storage.analytics,
      clock: new FakeClock('2026-01-01T00:00:00.000Z'),
      logger: createSilentLogger(),
    });
    for (const kind of ['member', 'ban', 'thread', 'boost'] as const) {
      await analytics.recordGatewayEvent(GUILD, kind);
    }
    await analytics.recordGatewayEvent(GUILD, 'scheduled_event');
    const points = await storage.analytics.query({
      guildId: GUILD,
      fromDay: '0000-01-01',
      toDay: '9999-12-31',
    });
    const byMetric = new Map(points.map((point) => [point.metricName, point.value]));
    expect(byMetric.get('member_events')).toBe(1);
    expect(byMetric.get('ban_events')).toBe(1);
    expect(byMetric.get('thread_events')).toBe(1);
    expect(byMetric.get('boost_changes')).toBe(1);
    expect(byMetric.get('scheduled_event_changes')).toBe(1);
    await storage.close();
  });
});

describe('operator scripts', () => {
  it('exports stored analytics points as JSON and CSV', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'discord-mcp-analytics-'));
    const dbPath = path.join(dir, 'state.sqlite');
    const storage = await createSqliteStorage(dbPath);
    try {
      await storage.analytics.add({
        guildId: GUILD,
        dayUtc: '2026-01-02',
        metricName: 'member_events',
        source: 'gateway_event',
        value: 4,
        updatedAt: '2026-01-02T00:00:00.000Z',
      });
      await storage.analytics.add({
        guildId: GUILD,
        dayUtc: '2026-01-03',
        metricName: 'member_events',
        source: 'gateway_event',
        value: 2,
        updatedAt: '2026-01-03T00:00:00.000Z',
      });
    } finally {
      await storage.close();
    }
    const json = execFileSync(
      process.execPath,
      ['scripts/analytics-export.mjs', dbPath, '--guild', GUILD, '--format', 'json'],
      { cwd: root, encoding: 'utf8' },
    );
    const parsed = JSON.parse(json.slice(json.indexOf('{'))) as {
      metrics: {
        metric: string;
        total: number;
        data_points: { bucket: string; value: number }[];
      }[];
    };
    expect(parsed.metrics).toHaveLength(1);
    expect(parsed.metrics[0]).toMatchObject({ metric: 'member_events', total: 6 });

    const csv = execFileSync(
      process.execPath,
      ['scripts/analytics-export.mjs', dbPath, '--guild', GUILD, '--format', 'csv'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(csv).toContain('day_utc,metric_name,source,value');
    expect(csv).toContain('2026-01-02,member_events,gateway_event,4');
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to run the live smoke test without a token and documents itself', () => {
    const help = spawnSync(process.execPath, ['scripts/smoke-live.mjs', '--help'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage');
    const denied = spawnSync(process.execPath, ['scripts/smoke-live.mjs'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, DISCORD_BOT_TOKEN: '' },
    });
    expect(denied.status).toBe(2);
    expect(denied.stderr).toContain('live API');
  });
});

describe('package metadata', () => {
  it('ships npm keywords and the corrected registry manifest', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      version: string;
      keywords?: string[];
      mcpName?: string;
    };
    expect(pkg.version).toBe('0.5.0');
    expect(pkg.mcpName).toBe('io.github.20Youssef10/discord-mcp');
    expect(Array.isArray(pkg.keywords)).toBe(true);
    expect(pkg.keywords!.length).toBeGreaterThan(5);
    expect(pkg.keywords).toContain('discord');
    expect(pkg.keywords).toContain('mcp');

    const manifest = JSON.parse(readFileSync(path.join(root, 'server.json'), 'utf8')) as {
      version: string;
      description: string;
    };
    expect(manifest.version).toBe('0.5.0');
    expect(manifest.description).toContain('86 typed tools');
  });
});
