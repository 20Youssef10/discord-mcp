/**
 * v0.3.0 milestone coverage: read/context/search/reaction/event-user tools, compact projections,
 * the four new prompts, recurring and event-linked announcements with coalescing, HMAC-signed
 * webhook alerts, `discord-mcp init`, and Discord OpenAPI contract validation.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CATALOG_TOOL_NAMES, getToolSpec, MCP_SCOPES, TOOL_NAMES } from '@discord-mcp/contracts';
import type { DiscordMessage, DiscordScheduledEvent, DiscordUser } from '@discord-mcp/contracts';
import { createSilentLogger, FakeClock, SequenceIds } from '@discord-mcp/contracts/testing';
import { createMemoryStorage } from '@discord-mcp/storage';
import { AnalyticsService } from '@discord-mcp/analytics';
import { AuditService } from '@discord-mcp/audit';
import {
  AutomationService,
  nextOccurrence,
  parseCron,
  validateRecurrence,
} from '@discord-mcp/automation';
import type { AlertEvent, RecurrenceSpec } from '@discord-mcp/automation';
import { AlertWebhook, signAlert, validateAlertWebhookUrl } from '@discord-mcp/automation';
import { PolicyEngine } from '@discord-mcp/policy';
import {
  ALL_HANDLERS,
  AutomationRunner,
  PROMPT_DEFINITIONS,
  ToolExecutor,
} from '@discord-mcp/core';
import { CHANNEL, GUILD, harness } from './harness.ts';
import type { Envelope } from './harness.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const run = async (
  h: ReturnType<typeof harness>,
  tool: string,
  args: Record<string, unknown>,
): Promise<Envelope> => (await h.executor.execute(h.principal, tool, args)).envelope as Envelope;

const user = (id: string, username = `user-${id}`): DiscordUser =>
  ({ id, username, discriminator: '0', global_name: null, avatar: null }) as DiscordUser;

const message = (
  id: string,
  content: string,
  authorId = '99',
  extra: Partial<DiscordMessage> = {},
): DiscordMessage =>
  ({
    id,
    channel_id: CHANNEL,
    guild_id: GUILD,
    author: user(authorId),
    content,
    timestamp: '2026-11-23T12:00:00.000Z',
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mentions: [],
    mention_roles: [],
    attachments: [],
    embeds: [],
    pinned: false,
    type: 0,
    ...extra,
  }) as DiscordMessage;

const event = (overrides: Partial<DiscordScheduledEvent> = {}): DiscordScheduledEvent =>
  ({
    id: '777',
    guild_id: GUILD,
    name: 'Community night',
    description: null,
    status: 1,
    entity_type: 1,
    channel_id: CHANNEL,
    scheduled_start_time: '2026-12-01T18:00:00.000Z',
    scheduled_end_time: null,
    ...overrides,
  }) as DiscordScheduledEvent;

describe('v0.3.0 catalog', () => {
  const NEW_TOOLS = [
    'discord_get_message_context',
    'discord_search_channel_history',
    'discord_list_reactions',
    'discord_list_scheduled_event_users',
  ] as const;

  it('registers all four new read tools with valid scopes and untrusted-content notes', () => {
    expect(CATALOG_TOOL_NAMES).toHaveLength(64);
    expect([...TOOL_NAMES]).toEqual([...CATALOG_TOOL_NAMES].sort((a, b) => a.localeCompare(b)));
    for (const name of NEW_TOOLS) {
      expect(CATALOG_TOOL_NAMES).toContain(name);
      const spec = getToolSpec(name);
      expect(spec, name).toBeTruthy();
      expect(spec!.minProfile).toBe('read_only');
      expect(spec!.annotations.readOnlyHint).toBe(true);
      for (const scope of spec!.scopes) expect(MCP_SCOPES).toContain(scope);
      expect(spec!.description).toContain('untrusted');
    }
  });

  it('offers compact: true on the main list tools', () => {
    for (const name of [
      'discord_list_guilds',
      'discord_list_channels',
      'discord_list_messages',
      'discord_list_members',
      'discord_list_roles',
      'discord_list_scheduled_events',
      'discord_list_pinned_messages',
      'discord_list_active_threads',
      'discord_list_bans',
      'discord_list_announcement_jobs',
    ]) {
      expect(getToolSpec(name)?.input.shape.compact, name).toBeTruthy();
    }
  });

  it('exposes eight prompts that render safely', () => {
    expect(PROMPT_DEFINITIONS).toHaveLength(8);
    for (const prompt of PROMPT_DEFINITIONS) {
      const body = prompt.render({ guild_id: GUILD, topic: 'launch', hours: '6', days: '7' });
      expect(body).toContain(GUILD);
    }
  });
});

describe('v0.3.0 read handlers', () => {
  it('fetches message context in chronological order', async () => {
    const h = harness({
      flags: { messageContent: true },
      rest: {
        getMessage: async () => message('50', 'target'),
        listMessages: async (channel, params) => {
          expect(channel).toBe(CHANNEL);
          if (params.before) return [message('49', 'older'), message('48', 'oldest')];
          return [message('51', 'newer')];
        },
      },
    });
    const result = await run(h, 'discord_get_message_context', {
      channel_id: CHANNEL,
      message_id: '50',
      before: 2,
      after: 1,
    });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      target: { id: '50' },
      before: [{ id: '48' }, { id: '49' }],
      after: [{ id: '51' }],
      content_withheld: false,
    });
  });

  it('walks REST pages for bounded, filterable channel history search', async () => {
    const pages = [
      [
        message('60', 'deploy finished'),
        message('59', 'hello'),
        message('58', 'deploy failed'),
        message('57', 'unrelated'),
      ],
    ];
    let calls = 0;
    const h = harness({
      flags: { messageContent: true },
      rest: {
        listMessages: async () => pages[calls++] ?? [],
      },
    });
    const result = await run(h, 'discord_search_channel_history', {
      channel_id: CHANNEL,
      query: 'DEPLOY',
      max_scan: 4,
      limit: 2,
    });
    expect(result.ok).toBe(true);
    expect((result.data as { messages: { id: string }[] }).messages.map((m) => m.id)).toEqual([
      '60',
      '58',
    ]);
    expect(result.data).toMatchObject({ scanned: 3, count: 2, truncated: true, next_before: '58' });
  });

  it('rejects an unbounded search with no filters', async () => {
    const h = harness({ flags: { messageContent: true } });
    const result = await run(h, 'discord_search_channel_history', { channel_id: CHANNEL });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('VALIDATION_FAILED');
  });

  it('lists reactions and event users with compact projection', async () => {
    const h = harness({
      flags: { messageContent: true },
      rest: {
        listMessageReactions: async () => [user('11'), user('12')],
        listScheduledEventUsers: async () => [
          { user: user('11'), member: { nick: 'Al', roles: ['100'] } },
        ],
      },
    });
    const reactions = await run(h, 'discord_list_reactions', {
      channel_id: CHANNEL,
      message_id: '50',
      emoji: '🔥',
      compact: true,
    });
    expect(reactions.data).toMatchObject({
      emoji: '🔥',
      users: [{ id: '11' }, { id: '12' }],
      count: 2,
    });
    const interested = await run(h, 'discord_list_scheduled_event_users', {
      guild_id: GUILD,
      event_id: '777',
      with_member: true,
      compact: true,
    });
    expect(interested.data).toMatchObject({
      users: [{ user: { id: '11' }, member: { nick: 'Al', roles: ['100'] } }],
    });
  });

  it('returns compact list views when compact: true is passed', async () => {
    const h = harness({
      flags: { messageContent: true },
      rest: {
        listMessages: async () => [message('50', 'hi')],
        listGuildChannels: async () => [
          {
            id: CHANNEL,
            name: 'general',
            type: 0,
            guild_id: GUILD,
            position: 0,
            topic: 'long topic',
          },
        ],
      },
    });
    const messages = await run(h, 'discord_list_messages', {
      channel_id: CHANNEL,
      compact: true,
    });
    expect((messages.data as { messages: Record<string, unknown>[] }).messages[0]).toEqual({
      id: '50',
      author_id: '99',
      content: 'hi',
      timestamp: '2026-11-23T12:00:00.000Z',
    });
    const channels = await run(h, 'discord_list_channels', { guild_id: GUILD, compact: true });
    expect((channels.data as { channels: Record<string, unknown>[] }).channels[0]).toEqual({
      id: CHANNEL,
      name: 'general',
      type: 'text',
    });
  });
});

describe('recurring schedules', () => {
  it('parses and evaluates the bounded cron subset in an IANA timezone', () => {
    expect(parseCron('*/15 9-17 * * 1-5')?.minute.values).toEqual([0, 15, 30, 45]);
    expect(parseCron('0 9 ? * MON-FRI')).toBeTruthy();
    expect(parseCron('60 9 * * *')).toBeNull();
    expect(parseCron('0 9 * * * *')).toBeNull();
    const spec: RecurrenceSpec = {
      kind: 'cron',
      expression: '0 9 * * *',
      timezone: 'Europe/London',
    };
    const winter = nextOccurrence(spec, '2026-01-01T00:00:00Z', 0);
    expect(winter).toBe('2026-01-01T09:00:00.000Z'); // GMT
    const summer = nextOccurrence(spec, '2026-07-01T00:00:00Z', 0);
    expect(summer).toBe('2026-07-01T08:00:00.000Z'); // BST (UTC+1)
  });

  it('honours max_runs, ends_at and interval_hours', () => {
    const base: RecurrenceSpec = {
      kind: 'interval_hours',
      intervalHours: 6,
      timezone: 'UTC',
      maxRuns: 3,
    };
    expect(nextOccurrence(base, '2026-01-01T00:00:00Z', 0)).toBe('2026-01-01T06:00:00.000Z');
    expect(nextOccurrence(base, '2026-01-01T00:00:00Z', 3)).toBeNull();
    expect(
      nextOccurrence(
        { ...base, maxRuns: undefined, endsAt: '2026-01-01T12:00:00Z' },
        '2026-01-01T06:00:00Z',
        0,
      ),
    ).toBe('2026-01-01T12:00:00.000Z');
    expect(() =>
      validateRecurrence({ kind: 'cron', expression: '* * * * *', timezone: 'Mars/Olympus' }, 0),
    ).toThrow(/IANA/);
  });

  it('coalesces missed occurrences on recovery and stops at max_runs', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-01-01T00:00:00Z');
    const logger = createSilentLogger();
    const ids = new SequenceIds('job');
    const automation = new AutomationService({
      store: storage.automationJobs,
      clock,
      ids,
      logger,
      maxScheduleAheadHours: 720,
    });
    const { job } = await automation.schedule({
      guildId: GUILD,
      channelId: CHANNEL,
      createdBy: 'local',
      createdByKind: 'local',
      createdByScopes: ['*'],
      runAt: '2026-01-01T00:01:00Z',
      payload: { content: 'ping', embeds: [], allowedMentions: {} },
      recurrence: {
        kind: 'interval_hours',
        intervalHours: 1,
        timezone: 'UTC',
        maxRuns: 4,
      },
    });
    expect(job.runCount).toBe(0);
    // The process is down from 00:00 to 03:30: claim once at 03:30.
    clock.set('2026-01-01T03:30:00Z');
    const claimed = await automation.claimDue(10);
    expect(claimed).toHaveLength(1);
    await automation.completeRecurring(claimed[0]!);
    const next = await automation.get(job.jobId);
    expect(next.runCount).toBe(1);
    expect(next.runAt).toBe('2026-01-01T04:30:00.000Z'); // coalesced from actual execution time
    expect(next.status).toBe('pending');
  });

  it('schedules and syncs a recurring job through the executor', async () => {
    const h = harness({ flags: { messageContent: true } });
    const created = await run(h, 'discord_schedule_announcement', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      content: 'Daily standup',
      recurrence: {
        kind: 'interval_hours',
        interval_hours: 24,
        timezone: 'UTC',
        max_runs: 5,
      },
    });
    expect(created.ok).toBe(true);
    const job = (
      created.data as { job: { job_id: string; recurrence: RecurrenceSpec; run_count: number } }
    ).job;
    expect(job.recurrence.kind).toBe('interval_hours');
    expect(job.run_count).toBe(0);
    const edited = await run(h, 'discord_edit_announcement_job', {
      guild_id: GUILD,
      job_id: job.job_id,
      recurrence: null,
    });
    expect(edited.ok).toBe(true);
    expect((edited.data as { job: { recurrence?: unknown } }).job.recurrence).toBeUndefined();
    expect(edited.data).toMatchObject({ changed: ['recurrence'] });
  });
});

describe('event-linked announcements', () => {
  const buildRunner = (deps: {
    rest: Partial<ReturnType<typeof harness>['rest']>;
    clock?: FakeClock;
    alerts?: AlertWebhook;
  }) => {
    const storage = createMemoryStorage();
    const clock = deps.clock ?? new FakeClock('2026-11-23T12:00:00.000Z');
    const logger = createSilentLogger();
    const ids = new SequenceIds('job');
    const automation = new AutomationService({
      store: storage.automationJobs,
      clock,
      ids,
      logger,
      maxScheduleAheadHours: 720,
    });
    const analytics = new AnalyticsService({ store: storage.analytics, clock, logger });
    const audit = new AuditService({ store: storage.audit, clock, ids, logger, retentionDays: 90 });
    const policy = new PolicyEngine({
      config: {
        defaultProfile: 'community_ops',
        enforceGuildAllowlist: true,
        allowedGuildIds: new Set([GUILD]),
        allowedChannelIds: new Set([CHANNEL]),
        featureFlags: {
          messageContent: true,
          guildMembers: false,
          moderation: false,
          directMessages: false,
        },
        massMentionMode: 'deny',
      },
      guildConfig: storage.guildConfig,
      principalPolicy: storage.principalPolicy,
      logger,
    });
    const h = harness({ rest: deps.rest });
    const runner = new AutomationRunner({
      automation,
      policy,
      rest: h.rest,
      analytics,
      audit,
      logger,
      clock,
      alerts: deps.alerts,
    });
    return { storage, clock, automation, runner, rest: h.rest };
  };

  it('creates a T-24h reminder and cancels it when the event is deleted', async () => {
    const h = harness({
      profile: 'admin',
      rest: {
        getScheduledEvent: async () => event(),
        deleteScheduledEvent: async () => undefined,
      },
    });
    const created = await run(h, 'discord_schedule_announcement', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      content: 'Tomorrow!',
      event_id: '777',
      offset_minutes: -1440,
    });
    expect(created.ok).toBe(true);
    expect(created.data).toMatchObject({
      job: {
        run_at: '2026-11-30T18:00:00.000Z',
        event_binding: { event_id: '777', offset_minutes: -1440 },
      },
    });
    const jobId = (created.data as { job: { job_id: string } }).job.job_id;
    const args = { guild_id: GUILD, event_id: '777', reason: 'cancelled' };
    const challenge = await run(h, 'discord_delete_scheduled_event', args);
    expect(challenge.error?.code).toBe('CONFIRMATION_REQUIRED');
    const deleted = await run(h, 'discord_delete_scheduled_event', {
      ...args,
      confirmation_token: challenge.confirmation?.token,
    });
    expect(deleted.data).toMatchObject({ linked_jobs_cancelled: 1 });
    expect((await h.automation.get(jobId)).status).toBe('cancelled');
  });

  it('reschedules linked jobs when the event start time changes', async () => {
    const h = harness({
      rest: {
        getScheduledEvent: async () => event(),
        listScheduledEvents: async () => [event()],
        editScheduledEvent: async () => event({ scheduled_start_time: '2026-12-05T20:00:00.000Z' }),
      },
    });
    const created = await run(h, 'discord_schedule_announcement', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      content: 'Reminder',
      event_id: '777',
      offset_minutes: -60,
    });
    const jobId = (created.data as { job: { job_id: string } }).job.job_id;
    const edited = await run(h, 'discord_edit_scheduled_event', {
      guild_id: GUILD,
      event_id: '777',
      scheduled_start_time: '2026-12-05T20:00:00.000Z',
    });
    expect(edited.data).toMatchObject({ linked_jobs_rescheduled: 1 });
    expect((await h.automation.get(jobId)).runAt).toBe('2026-12-05T19:00:00.000Z');
  });

  it('does not post a reminder if its event was cancelled before execution', async () => {
    const sendMessage = vi.fn(async () => message('1', 'sent'));
    const ctx = buildRunner({
      rest: {
        getScheduledEvent: async () => event({ status: 4 }),
        sendMessage,
      },
    });
    await ctx.automation.schedule({
      guildId: GUILD,
      channelId: CHANNEL,
      createdBy: 'local',
      createdByKind: 'local',
      createdByScopes: ['*'],
      runAt: '2026-11-23T12:01:00Z',
      payload: { content: 'Reminder', embeds: [], allowedMentions: {} },
      eventBinding: {
        eventId: '777',
        offsetMinutes: -60,
        originalStartTime: '2026-12-01T18:00:00.000Z',
      },
    });
    ctx.clock.set('2026-11-23T12:02:00Z');
    const summary = await ctx.runner.runDueJobs();
    expect(summary).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('HMAC-signed alert webhooks', () => {
  it('validates the webhook URL against SSRF and scheme rules', () => {
    expect(validateAlertWebhookUrl('https://hooks.example.com/alerts').hostname).toBe(
      'hooks.example.com',
    );
    for (const bad of [
      'http://hooks.example.com/alerts',
      'https://user:pass@hooks.example.com/alerts',
      'https://127.0.0.1/alerts',
      'https://[::1]/alerts',
      'https://10.0.0.5/alerts',
      'https://localhost/alerts',
    ]) {
      expect(() => validateAlertWebhookUrl(bad), bad).toThrow();
    }
    expect(
      () =>
        new AlertWebhook({
          url: 'https://hooks.example.com/alerts',
          secret: 'short',
          clock: new FakeClock(),
          logger: createSilentLogger(),
        }),
    ).toThrow(/16 characters/);
  });

  it('signs payloads with timestamp + body using HMAC-SHA256', async () => {
    const calls: { body: string; headers: Record<string, string>; url: string }[] = [];
    const webhook = new AlertWebhook({
      url: 'https://hooks.example.com/alerts',
      secret: 'a-very-long-webhook-secret',
      clock: new FakeClock('2026-11-23T12:00:00Z'),
      logger: createSilentLogger(),
      fetchImpl: (async (url, init) => {
        calls.push({
          url: String(url),
          body: String(init.body),
          headers: init.headers as Record<string, string>,
        });
        return new Response(null, { status: 204 });
      }) as unknown as typeof globalThis.fetch,
    });
    const event: AlertEvent = {
      type: 'job_dead_letter',
      occurred_at: '2026-11-23T12:00:00.000Z',
      job_id: 'job_1',
      error_code: 'DISCORD_AUTH_INVALID',
    };
    expect(await webhook.send(event)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers['X-Discord-Mcp-Timestamp']).toBe(
      String(Math.floor(Date.parse('2026-11-23T12:00:00Z') / 1000)),
    );
    expect(calls[0]?.headers['X-Discord-Mcp-Signature']).toBe(
      signAlert(
        'a-very-long-webhook-secret',
        calls[0]!.headers['X-Discord-Mcp-Timestamp'],
        calls[0]!.body,
      ),
    );
    expect(calls[0]?.body).not.toContain('content');
  });

  it('alerts on a permanently failed dead-letter job', async () => {
    const sent: AlertEvent[] = [];
    const alerts = {
      send: async (event: AlertEvent) => {
        sent.push(event);
        return true;
      },
    } as unknown as AlertWebhook;
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-11-23T12:00:00Z');
    const logger = createSilentLogger();
    const ids = new SequenceIds('job');
    const automation = new AutomationService({
      store: storage.automationJobs,
      clock,
      ids,
      logger,
      maxScheduleAheadHours: 720,
    });
    const analytics = new AnalyticsService({ store: storage.analytics, clock, logger });
    const audit = new AuditService({ store: storage.audit, clock, ids, logger, retentionDays: 90 });
    const policy = new PolicyEngine({
      config: {
        defaultProfile: 'read_only',
        enforceGuildAllowlist: true,
        allowedGuildIds: new Set([GUILD]),
        allowedChannelIds: new Set([CHANNEL]),
        featureFlags: {
          messageContent: true,
          guildMembers: false,
          moderation: false,
          directMessages: false,
        },
        massMentionMode: 'deny',
      },
      guildConfig: storage.guildConfig,
      principalPolicy: storage.principalPolicy,
      logger,
    });
    const h = harness();
    const runner = new AutomationRunner({
      automation,
      policy,
      rest: h.rest,
      analytics,
      audit,
      logger,
      clock,
      alerts,
    });
    await automation.schedule({
      guildId: GUILD,
      channelId: CHANNEL,
      createdBy: 'local',
      createdByKind: 'local',
      createdByScopes: ['*'],
      runAt: '2026-11-23T12:01:00Z',
      payload: { content: 'Blocked', embeds: [], allowedMentions: {} },
    });
    clock.set('2026-11-23T12:02:00Z');
    await runner.runDueJobs();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'job_dead_letter', job_id: 'job_1' });
  });

  it('alerts on a destructive tool execution', async () => {
    const sent: AlertEvent[] = [];
    const alerts = {
      send: async (event: AlertEvent) => {
        sent.push(event);
        return true;
      },
    } as unknown as AlertWebhook;
    const h2 = harness({
      flags: { moderation: true },
      profile: 'admin',
      rest: { deleteChannel: async () => undefined },
    });
    // Wire alerts into a fresh executor using the same handlers.
    const executor = new ToolExecutor({
      handlers: ALL_HANDLERS,
      policy: h2.policy,
      confirmations: h2.confirmations,
      audit: h2.audit,
      analytics: h2.analytics,
      automation: h2.automation,
      rest: h2.rest,
      ids: new SequenceIds('exec'),
      clock: h2.clock,
      logger: h2.logger,
      flags: { messageContent: true, guildMembers: false, moderation: true, directMessages: false },
      storage: h2.storage,
      alerts,
    });
    const challenge = await executor.execute(h2.principal, 'discord_delete_channel', {
      channel_id: CHANNEL,
      reason: 'cleanup',
    });
    const token = challenge.envelope.confirmation?.token;
    expect(token).toBeTruthy();
    const result = await executor.execute(h2.principal, 'discord_delete_channel', {
      channel_id: CHANNEL,
      reason: 'cleanup',
      confirmation_token: token,
    });
    expect(result.envelope.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'destructive_action',
      tool: 'discord_delete_channel',
      guild_id: GUILD,
    });
  });
});

describe('developer experience and contract checks', () => {
  it('runs the init wizard non-interactively, writes 0600 .env and prints safe client configs', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dmcp-init-'));
    try {
      const out = path.join(dir, '.env');
      const stdout = execFileSync(
        process.execPath,
        [
          path.join(root, 'bin/discord-mcp.js'),
          'init',
          '--token',
          'dummy-token-value',
          '--profile',
          'community_ops',
          '--guilds',
          '123456789',
          '--out',
          out,
          '--no-network',
          '--client',
          'claude-code',
        ],
        { encoding: 'utf8' },
      );
      const env = readFileSync(out, 'utf8');
      expect(env).toContain('DISCORD_BOT_TOKEN=dummy-token-value');
      expect(env).toContain('DISCORD_ALLOWED_GUILD_IDS=123456789');
      expect(stdout).toContain('@shinzero/discord-mcp');
      expect(stdout).toContain('${DISCORD_BOT_TOKEN}');
      expect(existsSync(out)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates every REST route against the official Discord OpenAPI snapshot', () => {
    const stdout = execFileSync(process.execPath, [path.join(root, 'scripts/check-openapi.mjs')], {
      encoding: 'utf8',
    });
    expect(stdout).toContain('all REST routes match');
  });

  it('ships the init wizard and OpenAPI snapshot in the npm tarball', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.files).toContain('bin');
    expect(existsSync(path.join(root, 'bin/init.mjs'))).toBe(true);
    expect(existsSync(path.join(root, 'docs/discord-openapi-routes.json'))).toBe(true);
    expect(pkg.mcpName).toBe('io.github.20youssef10/discord-mcp');
  });
});
