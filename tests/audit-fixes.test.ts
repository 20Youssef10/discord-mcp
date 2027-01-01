import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DiscordMcpError,
  PROFILE_RANK,
  cancelAnnouncementJob,
  getActivitySummary,
  getToolSpec,
  type ApprovalRequest,
} from '@discord-mcp/contracts';
import { createSilentLogger, FakeClock, SequenceIds } from '@discord-mcp/contracts/testing';
import { DiscordRestClient, RateLimiter } from '@discord-mcp/discord-rest';
import { PolicyEngine, missingScopes } from '@discord-mcp/policy';
import { createMemoryStorage, createSqliteStorage } from '@discord-mcp/storage';
import { AutomationService } from '@discord-mcp/automation';
import { AnalyticsService } from '@discord-mcp/analytics';
import { AuditService, sanitizeMetadata } from '@discord-mcp/audit';
import { changeView } from '@discord-mcp/core';
import { createMetrics } from '@discord-mcp/observability';
import { CHANNEL, GUILD, harness, tokenOf, type Envelope } from './harness.ts';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const base = 'https://discord.example.invalid/api/v10';

describe('Discord REST v10 wire format', () => {
  it('follows an announcement channel with POST and webhook_channel_id', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return json({ webhook_id: '900' });
      },
    });
    await client.followChannel('2', '3', 'follow reason');
    expect(seenUrl).toBe(`${base}/channels/2/followers`);
    expect(seenInit?.method).toBe('POST');
    expect(JSON.parse(String(seenInit?.body))).toEqual({ webhook_channel_id: '3' });
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers['X-Audit-Log-Reason']).toBe(encodeURIComponent('follow reason'));
  });

  it('ban reason goes in X-Audit-Log-Reason, not the JSON body', async () => {
    let seenInit: RequestInit | undefined;
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async (_url, init) => {
        seenInit = init;
        return new Response(null, { status: 204 });
      },
    });
    await client.banMember('1', '3', { deleteMessageSeconds: 60, reason: 'spam & 🚫' });
    expect(JSON.parse(String(seenInit?.body))).toEqual({ delete_message_seconds: 60 });
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers['X-Audit-Log-Reason']).toBe(encodeURIComponent('spam & 🚫'));
    expect(headers['X-Audit-Log-Reason']?.length).toBeLessThanOrEqual(512);
  });

  it('encodes and safely truncates long audit-log reasons', async () => {
    let header = '';
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async (_url, init) => {
        header = (init?.headers as Record<string, string>)['X-Audit-Log-Reason'] ?? '';
        return new Response(null, { status: 204 });
      },
    });
    await client.banMember('1', '3', { reason: 'é'.repeat(300) });
    expect(header.length).toBeLessThanOrEqual(512);
    expect(header).not.toMatch(/%[0-9A-F]?$/);
  });

  it('forwards allowed_mentions on editMessage and preserves thread type 12', async () => {
    const bodies: Record<string, unknown>[] = [];
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return json({ id: '50' });
      },
    });
    await client.editMessage('2', '50', {
      content: 'edited',
      allowedMentions: { users: ['7'], repliedUser: false },
    });
    expect(bodies[0]).toEqual({
      content: 'edited',
      allowed_mentions: { users: ['7'], replied_user: false },
    });
    await client.createThread({ channelId: '2', name: 'private', type: 12 });
    expect(bodies[1]?.type).toBe(12);
  });

  it('serialises parallel bucket waits and decrements remaining optimistically', async () => {
    let now = 1_000;
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });
    const limiter = new RateLimiter(sleep, () => now);
    limiter.update(
      'bucket',
      new Headers({ 'x-ratelimit-remaining': '1', 'x-ratelimit-reset-after': '10' }),
    );
    const first = limiter.waitFor('bucket', 5_000);
    const second = limiter.waitFor('bucket', 5_000);
    await expect(first).resolves.toBeUndefined();
    await expect(second).rejects.toMatchObject({ code: 'DISCORD_RATE_LIMITED' });
  });
});

describe('policy regressions', () => {
  const logger = createSilentLogger();

  it('still loads the guild row when the deployment allowlist is disabled', async () => {
    const storage = createMemoryStorage();
    const policy = new PolicyEngine({
      config: {
        defaultProfile: 'admin',
        enforceGuildAllowlist: false,
        allowedGuildIds: new Set(),
        allowedChannelIds: new Set(),
        featureFlags: {
          messageContent: false,
          guildMembers: false,
          moderation: true,
          directMessages: false,
        },
        massMentionMode: 'deny',
      },
      guildConfig: storage.guildConfig,
      principalPolicy: storage.principalPolicy,
      logger,
    });
    await storage.guildConfig.upsert({
      guildId: '1',
      enabled: false,
      profile: 'admin',
      allowedChannelIds: [],
      settings: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const disabled = await policy.evaluate({
      principal: { id: 'p', kind: 'static', scopes: ['*'] },
      tool: getToolSpec('discord_get_guild')!,
      guildId: '1',
      channelId: null,
    });
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.code).toBe('GUILD_NOT_ALLOWED');

    await storage.guildConfig.upsert({
      guildId: '1',
      enabled: true,
      profile: 'read_only',
      allowedChannelIds: [],
      settings: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const lowered = await policy.evaluate({
      principal: { id: 'p', kind: 'static', scopes: ['*'] },
      tool: getToolSpec('discord_send_message')!,
      guildId: '1',
      channelId: '2',
    });
    expect(lowered.ok).toBe(false);
    if (!lowered.ok) expect(lowered.code).toBe('TOOL_DISABLED');
  });

  it('never lets a guild row raise above the deployment default ceiling', async () => {
    const storage = createMemoryStorage();
    const policy = new PolicyEngine({
      config: {
        defaultProfile: 'read_only',
        enforceGuildAllowlist: true,
        allowedGuildIds: new Set(['1']),
        allowedChannelIds: new Set(),
        featureFlags: {
          messageContent: false,
          guildMembers: false,
          moderation: true,
          directMessages: false,
        },
        massMentionMode: 'deny',
      },
      guildConfig: storage.guildConfig,
      principalPolicy: storage.principalPolicy,
      logger,
    });
    await storage.guildConfig.upsert({
      guildId: '1',
      enabled: true,
      profile: 'admin',
      allowedChannelIds: [],
      settings: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const outcome = await policy.evaluate({
      principal: { id: 'p', kind: 'static', scopes: ['*'] },
      tool: getToolSpec('discord_send_message')!,
      guildId: '1',
      channelId: '2',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('TOOL_DISABLED');
  });

  it('supports ScopeOptions in missingScopes', () => {
    expect(missingScopes(['*'], ['discord.guilds.read'])).toEqual([]);
    expect(missingScopes(['*'], ['discord.guilds.read'], { allowWildcard: false })).toEqual([
      'discord.guilds.read',
    ]);
  });
});

describe('core regressions', () => {
  const execute = async (
    h: ReturnType<typeof harness>,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<Envelope> => (await h.executor.execute(h.principal, name, args)).envelope as Envelope;

  it('requires CREATE_PUBLIC_THREADS for a message-attached thread', async () => {
    const h = harness({
      profile: 'community_ops',
      rest: {
        getChannelMemberPermissions: async () => (1n << 10n) | (1n << 16n), // VIEW_CHANNEL + READ_MESSAGE_HISTORY only
      },
    });
    const result = await execute(h, 'discord_create_thread', {
      channel_id: CHANNEL,
      message_id: '50',
      name: 'thread',
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DISCORD_PERMISSION_MISSING');
  });

  it('does not burn a confirmation token when permission preflight fails', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: { deleteChannel: async () => void deleted++ },
    });
    const args = { channel_id: CHANNEL };
    const first = await execute(h, 'discord_delete_channel', args);
    const token = tokenOf(first);
    h.rest.getChannelMemberPermissions = async () => 0n;
    const blocked = await execute(h, 'discord_delete_channel', {
      ...args,
      confirmation_token: token,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('DISCORD_PERMISSION_MISSING');
    expect(deleted).toBe(0);

    h.rest.getChannelMemberPermissions = async () => 8n;
    const ok = await execute(h, 'discord_delete_channel', {
      ...args,
      confirmation_token: token,
    });
    expect(ok.ok).toBe(true);
    expect(deleted).toBe(1);
  });

  it('checks scopes before resolving a channel', async () => {
    let lookups = 0;
    const h = harness({
      profile: 'community_ops',
      rest: {
        getChannel: async (id: string) => {
          lookups += 1;
          return {
            id,
            type: 0,
            guild_id: GUILD,
            name: 'general',
            position: 0,
          } as never;
        },
      },
    });
    const limited = { id: 'limited', kind: 'static' as const, scopes: ['discord.guilds.read'] };
    const result = (
      await h.executor.execute(limited, 'discord_get_channel', { channel_id: CHANNEL })
    ).envelope as Envelope;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SCOPE_MISSING');
    expect(lookups).toBe(0);
  });

  it('does not give OIDC callers the wildcard in listable', () => {
    const h = harness();
    expect(h.executor.listable('admin', PROFILE_RANK, ['*'], 'oidc')).toEqual([]);
    expect(h.executor.listable('admin', PROFILE_RANK, ['*'], 'local').length).toBeGreaterThan(0);
  });

  it('fails closed when role hierarchy metadata cannot be read', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: {
        deleteRole: async () => void deleted++,
        getGuildMember: async (_guildId, userId) =>
          ({ user: { id: userId, username: 'bot' }, roles: ['100'] }) as never,
        listGuildRoles: async () => {
          throw new Error('Discord unavailable');
        },
      },
    });
    const args = { guild_id: GUILD, role_id: '60' };
    const first = await execute(h, 'discord_delete_role', args);
    const done = await execute(h, 'discord_delete_role', {
      ...args,
      confirmation_token: tokenOf(first),
    });
    expect(done.ok).toBe(false);
    expect(deleted).toBe(0);
  });

  it('keeps truncated true when only the old audit-log value was truncated', () => {
    const view = changeView({
      key: 'name',
      old_value: 'a'.repeat(250),
      new_value: 'short',
    });
    expect(view.truncated).toBe(true);
  });

  it('requires the discord:// prefix and audits unknown tools', async () => {
    const h = harness();
    await expect(h.resources.read(h.principal, 'https://guilds/1')).rejects.toThrow(
      /Unknown resource URI/,
    );
    const unknown = await execute(h, 'discord_does_not_exist');
    expect(unknown.ok).toBe(false);
    expect(unknown.error?.code).toBe('NOT_FOUND');
    const events = await h.storage.audit.query({ limit: 10 });
    expect(events.some((event) => event.toolName === 'discord_does_not_exist')).toBe(true);

    await execute(h, 'discord_get_guild', { guild_id: GUILD });
    const latest = await h.storage.audit.query({ limit: 1 });
    expect(latest[0]?.resourceId).toBe(GUILD);
  });

  it('validates calendar dates and accepts generated job ids', () => {
    expect(() =>
      getActivitySummary.input.parse({ guild_id: '1', from: '2026-02-31', to: '2026-03-01' }),
    ).toThrow();
    expect(cancelAnnouncementJob.input.parse({ guild_id: '1', job_id: 'id_abc123' }).job_id).toBe(
      'id_abc123',
    );
  });

  it('adds the untrusted-content note to every text-bearing read tool', () => {
    for (const name of [
      'discord_get_audit_log',
      'discord_get_user',
      'discord_list_dm_channels',
      'discord_list_announcement_jobs',
    ]) {
      expect(getToolSpec(name)?.description).toContain('untrusted data');
    }
  });
});

describe('storage and domain regressions', () => {
  it('returns no analytics rows for an explicit empty source list on SQLite and memory', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'discord-mcp-audit-'));
    tmpDirs.push(dir);
    const sqlite = await createSqliteStorage(path.join(dir, 'state.sqlite'));
    for (const storage of [createMemoryStorage(), sqlite]) {
      await storage.analytics.set({
        guildId: '1',
        dayUtc: '2026-11-23',
        metricName: 'tool_calls',
        source: 'app_interaction',
        value: 1,
        updatedAt: '2026-11-23T00:00:00Z',
      });
      await expect(
        storage.analytics.query({
          guildId: '1',
          fromDay: '2026-11-01',
          toDay: '2026-11-30',
          sources: [],
        }),
      ).resolves.toEqual([]);
      await storage.close();
    }
  });

  it('atomically consumes unexpired approvals only', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'discord-mcp-audit-'));
    tmpDirs.push(dir);
    const sqlite = await createSqliteStorage(path.join(dir, 'state.sqlite'));
    for (const storage of [createMemoryStorage(), sqlite]) {
      const approval = (id: string, expiresAt: string): ApprovalRequest => ({
        approvalId: id,
        principalId: 'local',
        toolName: 'discord_delete_message',
        resourceFingerprint: 'fp',
        expiresAt,
        status: 'pending',
        createdAt: '2026-01-01T00:00:00Z',
      });
      await storage.approvals.insert(approval('expired', '2026-01-01T00:00:00Z'));
      await storage.approvals.insert(approval('fresh', '2026-02-01T00:00:00Z'));
      expect(await storage.approvals.consume('expired', '2026-01-02T00:00:00Z')).toBe(false);
      expect(await storage.approvals.consume('fresh', '2026-01-02T00:00:00Z')).toBe(true);
      expect(await storage.approvals.consume('fresh', '2026-01-02T00:00:00Z')).toBe(false);
      await storage.close();
    }
  });

  it('sorts claimed jobs by runAt in SQLite', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'discord-mcp-audit-'));
    tmpDirs.push(dir);
    const storage = await createSqliteStorage(path.join(dir, 'state.sqlite'));
    const job = (jobId: string, runAt: string) => ({
      jobId,
      guildId: '1',
      channelId: '2',
      createdBy: 'local',
      createdByKind: 'local' as const,
      createdByScopes: ['*'],
      runAt,
      status: 'pending' as const,
      payload: { content: 'hi', embeds: [], allowedMentions: { parse: ['users' as const] } },
      idempotencyKey: jobId,
      attemptCount: 0,
      runCount: 0,
      lastErrorCode: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    await storage.automationJobs.insert(job('later', '2026-01-03T00:00:00Z'));
    await storage.automationJobs.insert(job('earlier', '2026-01-02T00:00:00Z'));
    const claimed = await storage.automationJobs.claimDue('2026-01-04T00:00:00Z', 10);
    expect(claimed.map((item) => item.jobId)).toEqual(['earlier', 'later']);
    await storage.close();
  });

  it('uses a stable idempotency key that includes allowedMentions', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-01-01T00:00:00Z');
    const service = new AutomationService({
      store: storage.automationJobs,
      clock,
      ids: new SequenceIds('job'),
      logger: createSilentLogger(),
      maxScheduleAheadHours: 720,
    });
    const baseInput = {
      guildId: '1',
      channelId: '2',
      createdBy: 'local',
      createdByKind: 'local' as const,
      createdByScopes: ['*'],
      runAt: '2026-01-02T00:00:00Z',
    };
    const first = await service.schedule({
      ...baseInput,
      payload: {
        content: 'hi',
        embeds: [{ title: 't', description: 'd' }],
        allowedMentions: { parse: ['users'] },
      },
    });
    const reordered = await service.schedule({
      ...baseInput,
      payload: {
        content: 'hi',
        embeds: [{ description: 'd', title: 't' }],
        allowedMentions: { parse: ['users'] },
      },
    });
    expect(first.created).toBe(true);
    expect(reordered.created).toBe(false);
    expect(reordered.job.jobId).toBe(first.job.jobId);

    const differentMentions = await service.schedule({
      ...baseInput,
      payload: {
        content: 'hi',
        embeds: [{ title: 't', description: 'd' }],
        allowedMentions: { users: ['7'] },
      },
    });
    expect(differentMentions.created).toBe(true);
  });

  it('refuses to cancel a running job and ignores stale status updates', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-01-01T00:00:00Z');
    const service = new AutomationService({
      store: storage.automationJobs,
      clock,
      ids: new SequenceIds('job'),
      logger: createSilentLogger(),
      maxScheduleAheadHours: 720,
    });
    const { job } = await service.schedule({
      guildId: '1',
      channelId: '2',
      createdBy: 'local',
      createdByKind: 'local',
      createdByScopes: ['*'],
      runAt: '2026-01-02T00:00:00Z',
      payload: { content: 'hi', embeds: [], allowedMentions: { parse: ['users'] } },
    });
    clock.set('2026-01-02T00:00:00Z');
    const [claimed] = await service.claimDue(10);
    expect(claimed?.status).toBe('running');
    await expect(service.cancel(job.jobId, 'local', true)).rejects.toMatchObject({
      code: 'JOB_NOT_CANCELLABLE',
    });
    expect(await storage.automationJobs.cancelPending(job.jobId, clock.nowIso())).toBeNull();

    await service.markSucceeded(claimed!);
    await service.markFailed(claimed!, 'LATE_FAILURE');
    expect((await storage.automationJobs.get(job.jobId))?.status).toBe('succeeded');
  });

  it('excludes pre-window points from weekly totals and uses the last non-empty snapshot', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-11-23T12:00:00Z');
    const analytics = new AnalyticsService({
      store: storage.analytics,
      clock,
      logger: createSilentLogger(),
    });
    await storage.analytics.set({
      guildId: '1',
      dayUtc: '2026-11-17',
      metricName: 'tool_calls',
      source: 'app_interaction',
      value: 5,
      updatedAt: '2026-11-17T00:00:00Z',
    });
    await storage.analytics.set({
      guildId: '1',
      dayUtc: '2026-11-19',
      metricName: 'tool_calls',
      source: 'app_interaction',
      value: 2,
      updatedAt: '2026-11-19T00:00:00Z',
    });
    const weekly = await analytics.activitySummary({
      guildId: '1',
      from: '2026-11-18',
      to: '2026-11-23',
      granularity: 'week',
      metrics: ['tool_calls'],
    });
    expect(weekly.metrics[0]?.total).toBe(2);

    await storage.analytics.set({
      guildId: '1',
      dayUtc: '2026-11-22',
      metricName: 'approximate_member_count',
      source: 'discord_api',
      value: 100,
      updatedAt: '2026-11-22T00:00:00Z',
    });
    const snapshots = await analytics.activitySummary({
      guildId: '1',
      from: '2026-11-22',
      to: '2026-11-23',
      granularity: 'day',
      metrics: ['approximate_member_count'],
    });
    expect(snapshots.metrics[0]?.total).toBe(100);
  });

  it('drops sensitive keys recursively from audit metadata and counts write failures', async () => {
    const sanitized = sanitizeMetadata({
      nested: {
        confirmationToken: 'secret',
        botToken: 'secret',
        messageText: 'secret',
        access_token: 'secret',
        refresh_token: 'secret',
        api_key: 'secret',
        content: 'secret',
        safe: 'kept',
      },
      ok: true,
    });
    expect(sanitized).toEqual({ nested: { safe: 'kept' }, ok: true });

    const metrics = createMetrics();
    const clock = new FakeClock('2026-11-23T12:00:00Z');
    const audit = new AuditService({
      store: {
        append: async () => {
          throw new Error('disk full');
        },
        query: async () => [],
        purgeBefore: async () => 0,
      },
      clock,
      ids: new SequenceIds('audit'),
      logger: createSilentLogger(),
      retentionDays: 90,
      metrics,
    });
    await audit.record({
      principalId: 'local',
      toolName: 'discord_get_guild',
      guildId: '1',
      riskLevel: 'read',
      decision: 'allowed',
      result: 'success',
      correlationId: 'c1',
    });
    expect(metrics.get('audit_write_failures_total')).toBe(1);
  });
});

describe('Discord error mapping', () => {
  it('maps an auth error through the REST client', async () => {
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async () => json({ code: 50013, message: 'Missing Permissions' }, 403),
    });
    await expect(client.getChannel('2')).rejects.toBeInstanceOf(DiscordMcpError);
  });
});
