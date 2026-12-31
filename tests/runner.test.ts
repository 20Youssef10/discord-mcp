import { describe, expect, it } from 'vitest';
import { DiscordMcpError } from '@discord-mcp/contracts';
import type { DiscordRestPort } from '@discord-mcp/contracts';
import { SequenceIds } from '@discord-mcp/contracts/testing';
import { AnalyticsService } from '@discord-mcp/analytics';
import { AuditService } from '@discord-mcp/audit';
import { AutomationService } from '@discord-mcp/automation';
import { AutomationRunner, DailySnapshots } from '@discord-mcp/core';
import { CHANNEL, GUILD, harness } from './harness.ts';

const makeRunner = (h: ReturnType<typeof harness>) => {
  const ids = new SequenceIds('runner-seq');
  const audit = new AuditService({
    store: h.storage.audit,
    clock: h.clock,
    ids,
    logger: h.logger,
    retentionDays: 90,
  });
  const analytics = new AnalyticsService({
    store: h.storage.analytics,
    clock: h.clock,
    logger: h.logger,
  });
  const automation = new AutomationService({
    store: h.storage.automationJobs,
    clock: h.clock,
    ids,
    logger: h.logger,
    maxScheduleAheadHours: 720,
  });
  const runner = new AutomationRunner({
    automation,
    policy: h.policy,
    rest: h.rest,
    analytics,
    audit,
    logger: h.logger,
    clock: h.clock,
  });
  return { runner, automation, analytics };
};

const insertDueJob = async (h: ReturnType<typeof harness>) => {
  const now = h.clock.nowIso();
  await h.storage.automationJobs.insert({
    jobId: 'job-1',
    guildId: GUILD,
    channelId: CHANNEL,
    createdBy: 'local',
    createdByKind: 'local',
    createdByScopes: ['discord.messages.write'],
    runAt: '2026-11-23T11:00:00.000Z',
    status: 'pending',
    payload: { content: 'scheduled hello', embeds: [], allowedMentions: { parse: [] } },
    idempotencyKey: 'key-1',
    attemptCount: 0,
    lastErrorCode: null,
    createdAt: now,
    updatedAt: now,
  });
};

describe('background job permission preflight', () => {
  it('fails a due job with insufficient bot permissions without sending', async () => {
    let sent = 0;
    const h = harness({
      rest: {
        // VIEW_CHANNEL only: SEND_MESSAGES is missing.
        getChannelMemberPermissions: async () => 1024n,
        sendMessage: async () => {
          sent += 1;
          return {} as never;
        },
      },
    });
    await insertDueJob(h);
    const { runner } = makeRunner(h);

    const summary = await runner.runDueJobs();
    expect(summary.claimed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(sent).toBe(0);

    const job = await h.storage.automationJobs.get('job-1');
    expect(job?.status).toBe('failed');
    expect(job?.lastErrorCode).toBe('DISCORD_PERMISSION_MISSING');
  });

  it('retries claimed jobs when the bot identity lookup fails transiently', async () => {
    const h = harness({
      rest: {
        getBotIdentity: async () => {
          throw new Error('ECONNRESET');
        },
      },
    });
    await insertDueJob(h);
    const { runner } = makeRunner(h);
    const summary = await runner.runDueJobs();
    expect(summary).toMatchObject({ claimed: 1, retried: 1, failed: 0 });
    const job = await h.storage.automationJobs.get('job-1');
    expect(job?.status).toBe('pending');
    expect(job?.lastErrorCode).toBe('DISCORD_API_UNAVAILABLE');
  });

  it('fails claimed jobs with an auth error when Discord rejects the token', async () => {
    const h = harness({
      rest: {
        getBotIdentity: async () => {
          throw new DiscordMcpError('DISCORD_AUTH_INVALID', 'bad token', {
            details: { status: 401 },
          });
        },
      },
    });
    await insertDueJob(h);
    const { runner } = makeRunner(h);
    const summary = await runner.runDueJobs();
    expect(summary).toMatchObject({ claimed: 1, failed: 1, retried: 0 });
    const job = await h.storage.automationJobs.get('job-1');
    expect(job?.status).toBe('failed');
    expect(job?.lastErrorCode).toBe('DISCORD_AUTH_INVALID');
  });

  it('retries a snapshot on the next tick after a total failure', async () => {
    let guildFetches = 0;
    const rest: Partial<DiscordRestPort> = {
      getGuild: async () => {
        guildFetches += 1;
        if (guildFetches === 1) throw new Error('guild unavailable');
        return { id: GUILD, approximate_member_count: 10 } as never;
      },
    };
    const h = harness({ rest });
    const { analytics } = makeRunner(h);
    const snapshots = new DailySnapshots({
      rest: h.rest,
      analytics,
      logger: h.logger,
      clock: h.clock,
    });

    expect(await snapshots.runIfDue([GUILD])).toBe(0);
    // The failed day must not be recorded as done, so the next tick tries again.
    expect(await snapshots.runIfDue([GUILD])).toBe(1);
    expect(guildFetches).toBe(2);
    // A successful day is remembered, so a third tick skips.
    expect(await snapshots.runIfDue([GUILD])).toBe(0);
    expect(guildFetches).toBe(2);
  });
});
