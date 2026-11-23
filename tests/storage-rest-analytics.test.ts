import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiscordRestClient, snowflakeToIso } from '@discord-mcp/discord-rest';
import { createMemoryStorage, createSqliteStorage, migrateSqlite } from '@discord-mcp/storage';
import { DiscordMcpError } from '@discord-mcp/contracts';
import { AnalyticsService } from '@discord-mcp/analytics';
import { createSilentLogger, FakeClock, SequenceIds } from '@discord-mcp/contracts/testing';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('snowflake timestamps', () => {
  it('derives the creation date from a snowflake', () => {
    expect(snowflakeToIso('1')).toBe('2015-01-01T00:00:00.000Z');
    expect(snowflakeToIso('4194305')).toBe('2015-01-01T00:00:00.001Z');
  });
});

describe('storage adapters', () => {
  it('memory and sqlite implement the same contract', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'discord-mcp-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'test.sqlite');
    expect((await migrateSqlite(file)).length).toBeGreaterThanOrEqual(1);

    for (const storage of [createMemoryStorage(), await createSqliteStorage(file)]) {
      expect(storage.kind).toBeDefined();
      await storage.guildConfig.upsert({ guildId: '1', enabled: true, profile: 'community_ops' });
      expect((await storage.guildConfig.get('1'))?.enabled).toBe(true);
      const events = await storage.audit.query({});
      expect(Array.isArray(events)).toBe(true);
      const due = await storage.automationJobs.claimDue('2026-11-23T12:00:00.000Z', 5);
      expect(Array.isArray(due)).toBe(true);
      await storage.close();
    }
  });

  it('keeps idempotent job creation unique per guild', async () => {
    const storage = createMemoryStorage();
    const job = {
      jobId: 'j1',
      guildId: '1',
      channelId: '2',
      runAt: '2026-11-24T12:00:00.000Z',
      content: 'x',
    };
    const first = await storage.automationJobs.insert({ ...job, idempotencyKey: 'same-key-1' });
    const second = await storage.automationJobs.insert({
      ...job,
      jobId: 'j2',
      idempotencyKey: 'same-key-1',
    });
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    await storage.close();
  });
});

describe('Discord REST client', () => {
  const base = 'https://discord.example.invalid/api/v10';
  interface Call {
    url: string;
    init: RequestInit | undefined;
  }
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  it('sends the bot token only to the configured base URL', async () => {
    const calls: Call[] = [];
    const client = new DiscordRestClient({
      token: 'secret-token',
      baseUrl: base,
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init });
        return json({ id: '2', name: 'general', type: 0 });
      },
    });
    await client.getChannel('2');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${base}/channels/2`);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bot secret-token');
    expect(headers['User-Agent']).toMatch(/^DiscordBot \(/);
    expect(calls[0]?.init?.redirect).toBe('error');
  });

  it('maps Discord errors to stable codes', async () => {
    const clientWith = (response: () => Response) =>
      new DiscordRestClient({
        token: 't',
        baseUrl: base,
        fetchImpl: async () => response(),
        sleep: async () => undefined,
      });
    await expect(
      clientWith(() => json({ code: 10003, message: 'Unknown Channel' }, 404)).getChannel('2'),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      clientWith(() => json({ code: 50013, message: 'Missing Permissions' }, 403)).getChannel('2'),
    ).rejects.toMatchObject({
      code: 'DISCORD_PERMISSION_MISSING',
    });
    await expect(
      clientWith(() => new Response('{"message":"401: Unauthorized"}', { status: 401 })).getChannel(
        '2',
      ),
    ).rejects.toMatchObject({
      code: 'DISCORD_AUTH_INVALID',
    });
    await expect(
      clientWith(() => json({ code: 50001, message: 'no' }, 403)).getChannel('2'),
    ).rejects.toBeInstanceOf(DiscordMcpError);
  });

  it('waits out a rate limit and retries', async () => {
    let calls = 0;
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      sleep: async () => undefined,
      maxRateLimitWaitMs: 5000,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? json({ retry_after: 0.01, global: false }, 429) : json({ id: '2' });
      },
    });
    expect(await client.getChannel('2')).toMatchObject({ id: '2' });
    expect(calls).toBe(2);
  });

  it('gives up after repeated rate limits and after network failures', async () => {
    let calls = 0;
    const limited = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      sleep: async () => undefined,
      maxRateLimitWaitMs: 5000,
      maxAttempts: 2,
      fetchImpl: async () => {
        calls += 1;
        return json({ retry_after: 5, global: false }, 429);
      },
    });
    await expect(limited.getChannel('2')).rejects.toMatchObject({ code: 'DISCORD_RATE_LIMITED' });
    expect(calls).toBe(2);

    let failures = 0;
    const broken = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      sleep: async () => undefined,
      maxAttempts: 3,
      fetchImpl: async () => {
        failures += 1;
        throw new TypeError('fetch failed');
      },
    });
    await expect(broken.getChannel('2')).rejects.toMatchObject({ code: 'DISCORD_API_UNAVAILABLE' });
    expect(failures).toBe(3);
  });
});

describe('analytics', () => {
  it('aggregates per day and compares growth periods', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-11-23T12:00:00.000Z');
    const service = new AnalyticsService({
      store: storage.analytics,
      clock,
      logger: createSilentLogger(),
    });
    await service.recordToolCall('1', { ok: true });
    await service.recordToolCall('1', { ok: true });
    await service.recordToolCall('1', { ok: false, code: 'SCOPE_MISSING' });
    await service.recordMessageSent('1');
    const summary = await service.activitySummary({
      guildId: '1',
      from: '2026-11-20',
      to: '2026-11-23',
      granularity: 'day',
    });
    const flat = JSON.stringify(summary);
    expect(flat).toContain('2026-11-23');
    expect(flat).toContain('tool_calls');
    const growth = await service.growthSummary({ guildId: '1', days: 7, compareToPrevious: true });
    expect(growth).toBeDefined();
    await storage.close();
    new SequenceIds('x');
  });
});
