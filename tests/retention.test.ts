import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '@discord-mcp/contracts';
import { createFakeRest, FakeClock } from '@discord-mcp/contracts/testing';
import type { DiscordRestClient } from '@discord-mcp/discord-rest';
import type { Container } from '@discord-mcp/runtime';
import { createContainer, loadConfig } from '@discord-mcp/runtime';
import { createMemoryStorage } from '@discord-mcp/storage';
import { createSilentLogger } from '@discord-mcp/observability';
import { createSchedulerTick, runOneShot } from '../apps/mcp-http/src/lifecycle.ts';

const config = () =>
  loadConfig({ DISCORD_BOT_TOKEN: 'test-token-0123456789abcdef', STORAGE_PATH: ':memory:' });

const makeLogger = () => {
  const info = vi.fn();
  const warn = vi.fn();
  const logger = {
    level: 'debug',
    debug: vi.fn(),
    info,
    warn,
    error: vi.fn(),
    child: () => logger,
  } as unknown as Logger;
  return { logger, info, warn };
};

describe('Container.runRetention', () => {
  it('purges old rows and keeps fresh ones in every store', async () => {
    const nowIso = '2026-11-23T12:00:00.000Z';
    const clock = new FakeClock(nowIso);
    const storage = createMemoryStorage();
    const rest = createFakeRest() as unknown as DiscordRestClient;
    const container = await createContainer(config(), createSilentLogger(), {
      storage,
      clock,
      rest,
    });

    const fresh = nowIso;
    const stale = '2026-01-01T00:00:00.000Z';
    await storage.audit.append({
      eventId: 'old-audit',
      occurredAt: stale,
      principalId: 'local',
      toolName: 'discord_get_guild',
      guildId: '1',
      resourceId: null,
      riskLevel: 'read',
      decision: 'allowed',
      result: 'success',
      discordStatus: 200,
      correlationId: 'c1',
      metadata: {},
    });
    await storage.audit.append({
      eventId: 'new-audit',
      occurredAt: fresh,
      principalId: 'local',
      toolName: 'discord_get_guild',
      guildId: '1',
      resourceId: null,
      riskLevel: 'read',
      decision: 'allowed',
      result: 'success',
      discordStatus: 200,
      correlationId: 'c2',
      metadata: {},
    });

    for (const [day, value] of [
      ['2025-01-01', 1],
      ['2026-11-23', 2],
    ] as const) {
      await storage.analytics.set({
        guildId: '1',
        dayUtc: day,
        metricName: 'members',
        source: 'discord_api',
        value,
        updatedAt: fresh,
      });
    }

    for (const [jobId, updatedAt] of [
      ['old-job', stale],
      ['new-job', fresh],
    ] as const) {
      await storage.automationJobs.insert({
        jobId,
        guildId: '1',
        channelId: '2',
        createdBy: 'local',
        createdByKind: 'local',
        createdByScopes: ['*'],
        runAt: updatedAt,
        status: 'succeeded',
        payload: { content: 'hi', embeds: [], allowedMentions: { parse: [] } },
        idempotencyKey: jobId,
        attemptCount: 1,
        lastErrorCode: null,
        createdAt: updatedAt,
        updatedAt,
      });
    }

    await storage.approvals.insert({
      approvalId: 'old-approval',
      principalId: 'local',
      toolName: 'discord_delete_message',
      resourceFingerprint: 'a',
      expiresAt: stale,
      status: 'pending',
      createdAt: stale,
    });
    await storage.approvals.insert({
      approvalId: 'new-approval',
      principalId: 'local',
      toolName: 'discord_delete_message',
      resourceFingerprint: 'b',
      expiresAt: '2027-01-01T00:00:00.000Z',
      status: 'pending',
      createdAt: fresh,
    });

    await expect(container.runRetention()).resolves.toEqual({
      audit: 1,
      analytics: 1,
      automation: 1,
      approvals: 1,
    });

    expect((await storage.audit.query({ limit: 100 })).map((row) => row.eventId)).toEqual([
      'new-audit',
    ]);
    expect(
      (
        await storage.analytics.query({
          guildId: '1',
          fromDay: '2000-01-01',
          toDay: '2100-01-01',
        })
      ).map((row) => row.dayUtc),
    ).toEqual(['2026-11-23']);
    expect((await storage.automationJobs.list({ limit: 100 })).map((row) => row.jobId)).toEqual([
      'new-job',
    ]);
    expect(await storage.approvals.get('old-approval')).toBeNull();
    expect(await storage.approvals.get('new-approval')).not.toBeNull();
  });
});

describe('--run-due-jobs one-shot', () => {
  it('invokes retention exactly once before closing', async () => {
    const { logger } = makeLogger();
    const calls: string[] = [];
    const container = {
      config: config(),
      runRetention: vi.fn(async () => {
        calls.push('retention');
        return { audit: 0, analytics: 0, automation: 0, approvals: 0 };
      }),
      runner: {
        runDueJobs: vi.fn(async () => {
          calls.push('jobs');
          return { claimed: 0, succeeded: 0, failed: 0 };
        }),
      },
      close: vi.fn(async () => {
        calls.push('close');
      }),
    } as unknown as Container;

    await runOneShot(container.config, container, logger);

    expect(container.runRetention).toHaveBeenCalledTimes(1);
    expect(container.runner.runDueJobs).toHaveBeenCalledTimes(1);
    expect(container.close).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['retention', 'jobs', 'close']);
  });
});

describe('scheduler tick', () => {
  it('logs retention failures without aborting due jobs', async () => {
    const { logger, info, warn } = makeLogger();
    const runDueJobs = vi.fn(async () => ({ claimed: 0, succeeded: 0, failed: 0 }));
    const runIfDue = vi.fn(async () => undefined);
    const container = {
      runner: { runDueJobs },
      snapshots: { runIfDue },
      runRetention: vi.fn(async () => {
        throw new Error('purge exploded');
      }),
    } as unknown as Container;

    createSchedulerTick(container, logger, config())();

    expect(runDueJobs).toHaveBeenCalledOnce();
    expect(runIfDue).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('retention purge failed', expect.anything()),
    );
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ error: expect.any(Error) });
    expect(info).not.toHaveBeenCalledWith('retention purge complete', expect.anything());
  });

  it('logs per-service counts on a successful sweep', async () => {
    const { logger, info } = makeLogger();
    const counts = { audit: 3, analytics: 2, automation: 1, approvals: 4 };
    const container = {
      runner: { runDueJobs: vi.fn(async () => ({})) },
      snapshots: { runIfDue: vi.fn(async () => undefined) },
      runRetention: vi.fn(async () => counts),
    } as unknown as Container;

    createSchedulerTick(container, logger, config())();

    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        'retention purge complete',
        expect.objectContaining(counts),
      ),
    );
  });
});
