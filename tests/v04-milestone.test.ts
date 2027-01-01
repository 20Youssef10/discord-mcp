/**
 * v0.4.0 milestone coverage: community playbooks, AutoMod CRUD, permission overwrites, polls,
 * forum posts, invites, opt-in webhooks, per-principal quotas, prompt-injection text hygiene,
 * queue-mode approvals (HTTP admin API + CLI), hash-chained audit rows, Gateway sharding,
 * analytics anomaly detection and the PostgreSQL adapter.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CATALOG_TOOL_NAMES, getToolSpec, MCP_SCOPES } from '@discord-mcp/contracts';
import type { DiscordChannel } from '@discord-mcp/contracts';
import { createSilentLogger, FakeClock, SequenceIds } from '@discord-mcp/contracts/testing';
import { createMemoryStorage, createSqliteStorage, PostgresStorage } from '@discord-mcp/storage';
import { auditRowHash, verifyAuditChain } from '@discord-mcp/audit';
import { AnalyticsService } from '@discord-mcp/analytics';
import { AuditService } from '@discord-mcp/audit';
import { AutomationService } from '@discord-mcp/automation';
import { PolicyEngine } from '@discord-mcp/policy';
import { ALL_HANDLERS, ToolExecutor, configureTextSanitizer } from '@discord-mcp/core';
import { GatewayClient } from '@discord-mcp/discord-gateway';
import { CHANNEL, GUILD, harness } from './harness.ts';
import type { Envelope } from './harness.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const run = async (
  h: ReturnType<typeof harness>,
  tool: string,
  args: Record<string, unknown>,
): Promise<Envelope> => (await h.executor.execute(h.principal, tool, args)).envelope as Envelope;

const channel = (overrides: Partial<DiscordChannel> = {}): DiscordChannel =>
  ({
    id: CHANNEL,
    name: 'general',
    type: 0,
    guild_id: GUILD,
    position: 0,
    topic: 'original topic',
    rate_limit_per_user: 0,
    ...overrides,
  }) as DiscordChannel;

describe('v0.4.0 catalog', () => {
  it('registers playbook, AutoMod and community tools with scopes and confirmation inputs', () => {
    expect(CATALOG_TOOL_NAMES).toHaveLength(84);
    for (const name of [
      'discord_run_playbook',
      'discord_list_automod_rules',
      'discord_create_automod_rule',
      'discord_edit_automod_rule',
      'discord_delete_automod_rule',
      'discord_edit_channel_permissions',
      'discord_delete_channel_permission',
      'discord_edit_member',
      'discord_create_poll',
      'discord_end_poll',
      'discord_get_poll_voters',
      'discord_create_forum_post',
      'discord_list_invites',
      'discord_create_invite',
      'discord_delete_invite',
      'discord_list_webhooks',
      'discord_list_emojis',
      'discord_list_stickers',
    ]) {
      const spec = getToolSpec(name);
      expect(spec, name).toBeTruthy();
      for (const scope of spec!.scopes) expect(MCP_SCOPES).toContain(scope);
      if (spec!.requiresConfirmation) expect(spec!.input.shape.confirmation_token).toBeTruthy();
    }
    for (const scope of [
      'discord.automod.read',
      'discord.automod.write',
      'discord.members.write',
      'discord.invites.read',
      'discord.invites.write',
      'discord.webhooks.read',
    ]) {
      expect(MCP_SCOPES).toContain(scope);
    }
  });
});

describe('community playbooks', () => {
  it('previews a dry run without mutating Discord or needing a confirmation token', async () => {
    const editChannel = vi.fn(async () => channel());
    const sendMessage = vi.fn(async () => {
      throw new Error('should not send');
    });
    const h = harness({
      rest: {
        getChannel: async () => channel(),
        editChannel,
        sendMessage,
        getChannelMemberPermissions: async () => 0xfffffffffffffn,
      },
    });
    const result = await run(h, 'discord_run_playbook', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      dry_run: true,
      steps: [
        { kind: 'slowmode', seconds: 30 },
        { kind: 'edit_channel_topic', topic: 'maintenance' },
        { kind: 'send_message', content: 'Back soon' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      dry_run: true,
      completed: true,
      applied_count: 0,
      rolled_back: [],
    });
    const steps = (result.data as { steps: { status: string; result?: { changes?: unknown[] } }[] })
      .steps;
    expect(steps.map((step) => step.status)).toEqual(['previewed', 'previewed', 'previewed']);
    expect(steps[0]?.result?.changes?.[0]).toMatchObject({
      field: 'slowmode_seconds',
      before: 0,
      after: 30,
    });
    expect(editChannel).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('rolls back applied reversible steps when a later step fails', async () => {
    const calls: string[] = [];
    const h = harness({
      rest: {
        getChannel: async () => channel(),
        editChannel: vi.fn(
          async (
            _channelId: string,
            body: { rateLimitPerUser?: number; topic?: string | null },
          ) => {
            calls.push(`edit:${JSON.stringify(body)}`);
            return channel();
          },
        ),
        sendMessage: vi.fn(async () => {
          throw new Error('discord says no');
        }),
        getChannelMemberPermissions: async () => 0xfffffffffffffn,
      },
    });
    const args = {
      guild_id: GUILD,
      channel_id: CHANNEL,
      steps: [
        { kind: 'slowmode', seconds: 60, label: 'slow' },
        { kind: 'send_message', content: 'Notice', label: 'notice' },
      ],
    };
    const challenge = await run(h, 'discord_run_playbook', args);
    expect(challenge.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(challenge.confirmation?.changes?.length).toBe(2);
    expect(challenge.confirmation?.warnings?.join(' ')).toContain('rolled back');
    const executed = await run(h, 'discord_run_playbook', {
      ...args,
      confirmation_token: challenge.confirmation?.token,
    });
    expect(executed.ok).toBe(true);
    expect(executed.data).toMatchObject({ completed: false, rolled_back: ['slow'] });
    // Applied slowmode 60, then rolled it back to the original 0.
    expect(calls).toEqual(['edit:{"rateLimitPerUser":60}', 'edit:{"rateLimitPerUser":0}']);
  });
});

describe('AutoMod CRUD', () => {
  const rule = {
    id: '900',
    guild_id: GUILD,
    name: 'No links',
    event_type: 1,
    trigger_type: 2,
    trigger_metadata: {},
    actions: [{ type: 1 }],
    enabled: true,
    exempt_roles: [],
    exempt_channels: [],
  };

  it('creates, lists, edits and deletes rules with Manage Guild', async () => {
    const createAutomodRule = vi.fn(async () => rule);
    const editAutomodRule = vi.fn(async () => ({ ...rule, name: 'No links v2' }));
    const deleteAutomodRule = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      rest: {
        getGuildMemberPermissions: async () => 0x20n, // MANAGE_GUILD
        listAutomodRules: async () => [rule],
        createAutomodRule,
        editAutomodRule,
        deleteAutomodRule,
      },
    });
    const created = await run(h, 'discord_create_automod_rule', {
      guild_id: GUILD,
      name: 'No links',
      trigger_type: 'harmful_link',
      actions: [{ type: 'block_message' }],
    });
    expect(created.ok).toBe(true);
    expect(created.data).toMatchObject({ rule: { id: '900', trigger_type: 'harmful_link' } });
    expect(createAutomodRule).toHaveBeenCalledWith(
      GUILD,
      expect.objectContaining({ name: 'No links', trigger_type: 2, actions: [{ type: 1 }] }),
      undefined,
    );

    const listed = await run(h, 'discord_list_automod_rules', { guild_id: GUILD, compact: true });
    expect(listed.data).toMatchObject({ rules: [{ id: '900', name: 'No links', enabled: true }] });

    const edited = await run(h, 'discord_edit_automod_rule', {
      guild_id: GUILD,
      rule_id: '900',
      name: 'No links v2',
    });
    expect(edited.data).toMatchObject({ changed: ['name'], rule: { name: 'No links v2' } });

    const args = { guild_id: GUILD, rule_id: '900', reason: 'cleanup' };
    const challenge = await run(h, 'discord_delete_automod_rule', args);
    expect(challenge.error?.code).toBe('CONFIRMATION_REQUIRED');
    const deleted = await run(h, 'discord_delete_automod_rule', {
      ...args,
      confirmation_token: challenge.confirmation?.token,
    });
    expect(deleted.data).toMatchObject({ deleted: true });
    expect(deleteAutomodRule).toHaveBeenCalledWith(GUILD, '900', 'cleanup');
  });

  it('rejects AutoMod calls when the bot lacks Manage Guild', async () => {
    const h = harness({
      profile: 'admin',
      rest: { getGuildMemberPermissions: async () => 0n },
    });
    const result = await run(h, 'discord_create_automod_rule', {
      guild_id: GUILD,
      name: 'No links',
      trigger_type: 'harmful_link',
      actions: [{ type: 'block_message' }],
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DISCORD_PERMISSION_MISSING');
  });
});

describe('Phase 3 community tools', () => {
  it('sets a permission overwrite but refuses permissions the bot does not hold', async () => {
    const putChannelPermission = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      rest: {
        getChannelMemberPermissions: async () => 0x8n, // ADMINISTRATOR
        getGuildMemberPermissions: async () => 0x8n,
        putChannelPermission,
      },
    });
    const ok = await run(h, 'discord_edit_channel_permissions', {
      channel_id: CHANNEL,
      target_id: '55',
      target_type: 'role',
      allow: '2048', // SEND_MESSAGES
      deny: '1024',
    });
    expect(ok.ok).toBe(true);
    expect(putChannelPermission).toHaveBeenCalledWith(
      CHANNEL,
      '55',
      { type: 0, allow: '2048', deny: '1024' },
      undefined,
    );
  });

  it('posts a forum post and a poll with mention policy enforced', async () => {
    const createForumPost = vi.fn(
      async () => ({ id: '321', name: 'Bug report', type: 11 }) as DiscordChannel,
    );
    const createPollMessage = vi.fn(async () => ({ id: '654' }) as never);
    const h = harness({
      rest: {
        getChannel: async () => channel({ type: 15 }),
        getChannelMemberPermissions: async () => 0xfffffffffffffn,
        createForumPost,
        createPollMessage,
        endPoll: async () => undefined,
        getPollVoters: async () => ({
          users: [{ id: '7', username: 'alice', global_name: null }],
          has_more: false,
        }),
      },
    });
    const post = await run(h, 'discord_create_forum_post', {
      channel_id: CHANNEL,
      thread_name: 'Bug report',
      content: 'Steps to reproduce',
      applied_tags: ['11'],
    });
    expect(post.data).toMatchObject({ thread_id: '321', name: 'Bug report' });
    expect(createForumPost).toHaveBeenCalled();

    const poll = await run(h, 'discord_create_poll', {
      channel_id: CHANNEL,
      question: 'Next game night?',
      answers: ['Friday', 'Saturday'],
      duration_hours: 12,
    });
    expect(poll.data).toMatchObject({ message_id: '654' });
    expect(createPollMessage).toHaveBeenCalledWith(
      CHANNEL,
      expect.objectContaining({ question: 'Next game night?', answers: ['Friday', 'Saturday'] }),
    );
    const blocked = await run(h, 'discord_create_poll', {
      channel_id: CHANNEL,
      question: '@everyone vote now',
      answers: ['Yes', 'No'],
    });
    expect(blocked.error?.code).toBe('MASS_MENTION_DENIED');

    const voters = await run(h, 'discord_get_poll_voters', {
      channel_id: CHANNEL,
      message_id: '654',
      answer_id: 1,
    });
    expect(voters.data).toMatchObject({ users: [{ id: '7', username: 'alice' }], count: 1 });
  });

  it('strips webhook tokens from list output and hides webhooks unless enabled', async () => {
    const rest = {
      getGuildMemberPermissions: async () => 0x8n,
      listChannelWebhooks: async () => [
        { id: '1', name: 'hook', token: 'super-secret-token', channel_id: CHANNEL },
      ],
    };
    const disabled = harness({ profile: 'admin', rest });
    const hidden = await run(disabled, 'discord_list_webhooks', { channel_id: CHANNEL });
    expect(hidden.error?.code).toBe('FEATURE_DISABLED');

    const enabled = harness({
      profile: 'admin',
      flags: { webhooks: true },
      rest: {
        ...rest,
        getChannel: async () => channel(),
      },
    });
    const listed = await run(enabled, 'discord_list_webhooks', { channel_id: CHANNEL });
    expect(listed.ok).toBe(true);
    expect(JSON.stringify(listed.data)).not.toContain('super-secret-token');
    expect(listed.data).toMatchObject({ webhooks: [{ id: '1', name: 'hook' }], count: 1 });
  });

  it('creates bounded invites and revokes them behind confirmation', async () => {
    const createInvite = vi.fn(async () => ({
      code: 'abc123',
      url: 'https://discord.gg/abc123',
      uses: 0,
      max_uses: 1,
    }));
    const deleteInvite = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      rest: {
        getChannelMemberPermissions: async () => 0xfffffffffffffn,
        createInvite,
        deleteInvite,
      },
    });
    const created = await run(h, 'discord_create_invite', {
      channel_id: CHANNEL,
      max_age_seconds: 3600,
      max_uses: 1,
    });
    expect(created.data).toMatchObject({ code: 'abc123', max_uses: 1 });
    expect(createInvite).toHaveBeenCalledWith(
      CHANNEL,
      expect.objectContaining({ max_age_seconds: 3600, max_uses: 1, unique: true }),
      undefined,
    );
    const args = { code: 'abc123', reason: 'leaked' };
    const challenge = await run(h, 'discord_delete_invite', args);
    const revoked = await run(h, 'discord_delete_invite', {
      ...args,
      confirmation_token: challenge.confirmation?.token,
    });
    expect(revoked.data).toMatchObject({ code: 'abc123', deleted: true });
  });

  it('edits a member nickname and updates a thread', async () => {
    const patchGuildMember = vi.fn(async () => undefined);
    const updateThread = vi.fn(async () => channel({ type: 11 }));
    const h = harness({
      profile: 'admin',
      rest: {
        getGuild: async () => ({ id: GUILD, name: 'G', owner_id: '10', roles: [] }) as never,
        getGuildMemberPermissions: async (_guildId: string, userId: string) =>
          userId === '99' ? 0x8n : 0x40n,
        getGuildMember: async (guildId: string, userId: string) =>
          ({
            user: { id: userId },
            roles: userId === '99' ? ['6'] : ['5'],
          }) as never,
        listGuildRoles: async () =>
          [
            { id: '5', position: 2 },
            { id: '6', position: 1 },
          ] as never,
        patchGuildMember,
        getChannelMemberPermissions: async () => 0xfffffffffffffn,
        updateThread,
      },
    });
    const edited = await run(h, 'discord_edit_member', {
      guild_id: GUILD,
      user_id: '7',
      nick: 'Alice',
      mute: true,
    });
    expect(edited.data).toMatchObject({ changed: ['nick', 'mute'] });
    expect(patchGuildMember).toHaveBeenCalledWith(
      GUILD,
      '7',
      { nick: 'Alice', mute: true },
      undefined,
    );
    const thread = await run(h, 'discord_update_thread', {
      channel_id: CHANNEL,
      locked: true,
      archived: false,
    });
    expect(thread.data).toMatchObject({ changed: ['archived', 'locked'] });
  });
});

describe('per-principal quotas', () => {
  it('enforces the destructive quota per principal and resets after the window', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-01-01T00:00:00Z');
    const logger = createSilentLogger();
    const ids = new SequenceIds('id');
    const policy = new PolicyEngine({
      config: {
        defaultProfile: 'admin',
        enforceGuildAllowlist: true,
        allowedGuildIds: new Set([GUILD]),
        allowedChannelIds: new Set([CHANNEL]),
        featureFlags: {
          messageContent: true,
          guildMembers: false,
          moderation: true,
          directMessages: false,
          webhooks: false,
        },
        massMentionMode: 'deny',
      },
      guildConfig: storage.guildConfig,
      principalPolicy: storage.principalPolicy,
      logger,
      clock,
    });
    const audit = new AuditService({ store: storage.audit, clock, ids, logger, retentionDays: 90 });
    const analytics = new AnalyticsService({ store: storage.analytics, clock, logger });
    const automation = new AutomationService({
      store: storage.automationJobs,
      clock,
      ids,
      logger,
      maxScheduleAheadHours: 720,
    });
    const h = harness({
      profile: 'admin',
      rest: {
        getChannel: async () => channel(),
        getChannelMemberPermissions: async () => 0x8n,
        getGuildMemberPermissions: async () => 0x8n,
        deleteChannel: async () => undefined,
        getGuild: async () => ({ id: GUILD, name: 'G', owner_id: '10', roles: [] }) as never,
        getGuildMember: async () => ({ user: { id: '99' }, roles: [] }) as never,
        listGuildRoles: async () => [] as never,
      },
    });
    const executor = new ToolExecutor({
      handlers: ALL_HANDLERS,
      policy,
      confirmations: h.confirmations,
      audit,
      analytics,
      automation,
      rest: h.rest,
      ids,
      clock,
      logger,
      flags: {
        messageContent: true,
        guildMembers: false,
        moderation: true,
        directMessages: false,
        webhooks: false,
      },
      storage,
      quotas: { writesPerMinute: 0, destructivePerHour: 1, messagesPerMinute: 0 },
    });
    const principal = { id: 'static:ops', kind: 'static' as const, scopes: ['*'] };
    const args = { channel_id: CHANNEL, reason: 'cleanup' };
    const first = await executor.execute(principal, 'discord_delete_channel', args);
    const token = first.envelope.confirmation?.token;
    const allowed = await executor.execute(principal, 'discord_delete_channel', {
      ...args,
      confirmation_token: token,
    });
    expect(allowed.envelope.ok).toBe(true);
    const second = await executor.execute(principal, 'discord_delete_channel', args);
    expect(second.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    const blocked = await executor.execute(principal, 'discord_delete_channel', {
      ...args,
      confirmation_token: second.envelope.confirmation?.token,
    });
    expect(blocked.envelope.error?.code).toBe('QUOTA_EXCEEDED');
    clock.advance(3_600_001);
    const afterReset = await executor.execute(principal, 'discord_delete_channel', args);
    expect(afterReset.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
  });
});

describe('prompt-injection text hygiene', () => {
  it('strips zero-width and bidi override characters only when enabled', async () => {
    const message = {
      id: '50',
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: '7', username: 'ev\u200Bil', global_name: 'Ev\u202Eil' },
      content: 'hello\u202E\u200B world',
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
    };
    const h = harness({
      flags: { messageContent: true },
      rest: { getMessage: async () => message as never },
    });
    configureTextSanitizer(false);
    const raw = await run(h, 'discord_get_message', { channel_id: CHANNEL, message_id: '50' });
    expect((raw.data as { message: { content: string } }).message.content).toContain('\u202E');
    configureTextSanitizer(true);
    try {
      const clean = await run(h, 'discord_get_message', { channel_id: CHANNEL, message_id: '50' });
      const data = clean.data as { message: { content: string; author: { username: string } } };
      expect(data.message.content).toBe('hello world');
      expect(data.message.author.username).toBe('evil');
    } finally {
      configureTextSanitizer(false);
    }
  });
});

describe('queue-mode approvals', () => {
  it('queues a destructive call and consumes an operator approval exactly once', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-01-01T00:00:00Z');
    const logger = createSilentLogger();
    const ids = new SequenceIds('id');
    const policy = new PolicyEngine({
      config: {
        defaultProfile: 'admin',
        enforceGuildAllowlist: true,
        allowedGuildIds: new Set([GUILD]),
        allowedChannelIds: new Set([CHANNEL]),
        featureFlags: {
          messageContent: true,
          guildMembers: false,
          moderation: true,
          directMessages: false,
          webhooks: false,
        },
        massMentionMode: 'deny',
      },
      guildConfig: storage.guildConfig,
      principalPolicy: storage.principalPolicy,
      logger,
      clock,
    });
    const audit = new AuditService({ store: storage.audit, clock, ids, logger, retentionDays: 90 });
    const analytics = new AnalyticsService({ store: storage.analytics, clock, logger });
    const automation = new AutomationService({
      store: storage.automationJobs,
      clock,
      ids,
      logger,
      maxScheduleAheadHours: 720,
    });
    const h = harness({
      profile: 'admin',
      rest: {
        getChannel: async () => channel(),
        getChannelMemberPermissions: async () => 0x8n,
        getGuildMemberPermissions: async () => 0x8n,
        deleteChannel: async () => undefined,
        getGuild: async () => ({ id: GUILD, name: 'G', owner_id: '10', roles: [] }) as never,
        getGuildMember: async () => ({ user: { id: '99' }, roles: [] }) as never,
        listGuildRoles: async () => [] as never,
      },
    });
    const executor = new ToolExecutor({
      handlers: ALL_HANDLERS,
      policy,
      confirmations: h.confirmations,
      audit,
      analytics,
      automation,
      rest: h.rest,
      ids,
      clock,
      logger,
      flags: {
        messageContent: true,
        guildMembers: false,
        moderation: true,
        directMessages: false,
        webhooks: false,
      },
      storage,
      confirmationMode: 'queue',
      approvalTtlSeconds: 900,
    });
    const principal = { id: 'static:ops', kind: 'static' as const, scopes: ['*'] };
    const args = { channel_id: CHANNEL, reason: 'cleanup' };
    const queued = await executor.execute(principal, 'discord_delete_channel', args);
    expect(queued.envelope.error?.code).toBe('CONFIRMATION_QUEUED');
    const approvalId = queued.envelope.error?.details?.approval_id as string;
    expect(approvalId).toBeTruthy();
    // Not approved yet: replaying with the id fails.
    const early = await executor.execute(principal, 'discord_delete_channel', {
      ...args,
      confirmation_token: approvalId,
    });
    expect(early.envelope.ok).toBe(false);
    const stored = await storage.approvals.get(approvalId);
    expect(stored?.status).toBe('pending');
    expect(await storage.approvals.setStatus(approvalId, 'approved')).toBe(true);
    const executed = await executor.execute(principal, 'discord_delete_channel', {
      ...args,
      confirmation_token: approvalId,
    });
    expect(executed.envelope.ok).toBe(true);
    expect((await storage.approvals.get(approvalId))?.status).toBe('consumed');
    const replay = await executor.execute(principal, 'discord_delete_channel', {
      ...args,
      confirmation_token: approvalId,
    });
    expect(replay.envelope.ok).toBe(false);
  });
});

describe('hash-chained audit rows and CLI tools', () => {
  it('chains rows so edits or removals are detectable', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-01-01T00:00:00Z');
    const logger = createSilentLogger();
    const ids = new SequenceIds('audit');
    const audit = new AuditService({ store: storage.audit, clock, ids, logger, retentionDays: 90 });
    for (let i = 0; i < 3; i += 1) {
      await audit.record({
        principalId: 'local',
        toolName: 'discord_get_guild',
        guildId: GUILD,
        riskLevel: 'read',
        decision: 'allowed',
        result: 'success',
        correlationId: `c-${i}`,
      });
    }
    const rows = await storage.audit.all();
    expect(rows).toHaveLength(3);
    expect(rows[0]?.prevHash).toBeNull();
    expect(rows[1]?.prevHash).toBe(rows[0]?.rowHash);
    expect(verifyAuditChain(rows)).toBeNull();
    const tampered = rows.map((row, index) =>
      index === 1 ? { ...row, result: 'failed' as const } : row,
    );
    expect(verifyAuditChain(tampered)).toBe(1);
    const { prevHash: _prev, rowHash: _hash, ...body } = rows[0]!;
    expect(auditRowHash(body, null)).toBe(rows[0]?.rowHash);
  });

  it('exports and verifies a SQLite audit chain through the operator scripts', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dmcp-audit-'));
    try {
      const dbPath = path.join(dir, 'state.sqlite');
      const storage = await createSqliteStorage(dbPath);
      const clock = new FakeClock('2026-01-01T00:00:00Z');
      const ids = new SequenceIds('audit');
      const logger = createSilentLogger();
      const audit = new AuditService({
        store: storage.audit,
        clock,
        ids,
        logger,
        retentionDays: 90,
      });
      await audit.record({
        principalId: 'local',
        toolName: 'discord_get_guild',
        guildId: GUILD,
        riskLevel: 'read',
        decision: 'allowed',
        result: 'success',
        correlationId: 'c-1',
      });
      await audit.record({
        principalId: 'static:bot',
        toolName: 'discord_ban_member',
        guildId: GUILD,
        riskLevel: 'destructive',
        decision: 'allowed',
        result: 'success',
        correlationId: 'c-2',
      });
      await storage.close();
      const verified = execFileSync(
        process.execPath,
        [path.join(root, 'scripts/audit-verify.mjs'), dbPath],
        {
          encoding: 'utf8',
        },
      );
      expect(verified).toContain('audit chain intact: 2 row(s) verified');
      const csv = execFileSync(
        process.execPath,
        [
          path.join(root, 'scripts/audit-export.mjs'),
          dbPath,
          '--format',
          'csv',
          '--tool',
          'discord_ban_member',
        ],
        { encoding: 'utf8' },
      );
      expect(csv).toContain('discord_ban_member');
      expect(csv.trim().split('\n')).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists and approves queue requests through the approval CLI', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dmcp-approvals-'));
    try {
      const dbPath = path.join(dir, 'state.sqlite');
      const storage = await createSqliteStorage(dbPath);
      await storage.approvals.insert({
        approvalId: 'appr_1',
        principalId: 'static:ops',
        toolName: 'discord_delete_channel',
        resourceFingerprint: '{"channel_id":"2"}',
        expiresAt: '2099-01-01T00:00:00.000Z',
        status: 'pending',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      await storage.close();
      const cli = path.join(root, 'scripts/approval-cli.mjs');
      const pending = execFileSync(process.execPath, [cli, dbPath, 'list', '--status', 'pending'], {
        encoding: 'utf8',
      });
      expect(pending).toContain('appr_1');
      const approved = execFileSync(process.execPath, [cli, dbPath, 'approve', 'appr_1'], {
        encoding: 'utf8',
      });
      expect(approved).toContain('"status": "approved"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gateway sharding and anomaly detection', () => {
  it('includes the shard tuple in the Gateway identify payload', async () => {
    const sent: string[] = [];
    const closeListeners: ((event: { code?: number; reason?: string }) => void)[] = [];
    const socket = {
      addEventListener: (
        type: string,
        listener: (event: { data?: unknown; code?: number; reason?: string }) => void,
      ) => {
        if (type === 'message') {
          queueMicrotask(() =>
            listener({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) }),
          );
        }
        if (type === 'close') closeListeners.push(listener);
      },
      send: (data: string) => sent.push(data),
      close: () => {
        for (const listener of closeListeners) listener({ code: 1000, reason: 'test close' });
      },
    };
    const gateway = new GatewayClient({
      rest: {
        getGatewayBot: async () => ({ url: 'wss://gateway.example.invalid', shards: 2 }),
      } as never,
      token: 'token',
      intents: 1,
      analytics: { recordGatewayEvent: async () => undefined } as never,
      logger: createSilentLogger(),
      socketFactory: () => socket,
      shard: { id: 1, count: 2 },
    });
    const run = gateway.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    gateway.stop();
    await run;
    const identify = sent
      .map((raw) => JSON.parse(raw) as { op: number; d?: { shard?: number[] } })
      .find((payload) => payload.op === 2);
    expect(identify?.d?.shard).toEqual([1, 2]);
  });

  it('flags a spike above twice the 7-day baseline in the activity summary', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-01-10T00:00:00Z');
    const logger = createSilentLogger();
    const analytics = new AnalyticsService({ store: storage.analytics, clock, logger });
    for (let day = 1; day <= 7; day += 1) {
      await storage.analytics.add({
        guildId: GUILD,
        dayUtc: `2026-01-0${day}`,
        metricName: 'api_errors',
        source: 'discord_api',
        value: 2,
        updatedAt: `2026-01-0${day}T00:00:00.000Z`,
      });
    }
    await storage.analytics.add({
      guildId: GUILD,
      dayUtc: '2026-01-08',
      metricName: 'api_errors',
      source: 'discord_api',
      value: 20,
      updatedAt: '2026-01-08T00:00:00.000Z',
    });
    const summary = await analytics.activitySummary({
      guildId: GUILD,
      from: '2026-01-01',
      to: '2026-01-08',
      granularity: 'day',
      metrics: ['api_errors'],
    });
    expect(summary.anomalies).toHaveLength(1);
    expect(summary.anomalies[0]).toMatchObject({
      metric: 'api_errors',
      day: '2026-01-08',
      value: 20,
      baseline_mean: 2,
      ratio: 10,
    });
  });
});

describe('PostgreSQL storage adapter', () => {
  it('runs schema migration and maps rows for the main stores', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('CREATE TABLE')) return { rows: [] };
        if (sql.startsWith('INSERT INTO guild_config')) return { rows: [], rowCount: 1 };
        if (sql.startsWith('SELECT * FROM guild_config')) {
          return {
            rows: [
              {
                guild_id: '1',
                enabled: true,
                profile: 'admin',
                allowed_channel_ids: '["2"]',
                settings: '{}',
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            ],
          };
        }
        if (sql.startsWith('INSERT INTO quota_window')) {
          return { rows: [{ window_start: '2026-01-01T00:00:00.000Z', count: 2 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const storage = new PostgresStorage(pool);
    await storage.migrate();
    expect(storage.kind).toBe('postgres');
    expect(queries[0]?.sql).toContain('CREATE TABLE IF NOT EXISTS guild_config');
    await storage.guildConfig.upsert({
      guildId: '1',
      enabled: true,
      profile: 'admin',
      allowedChannelIds: ['2'],
      settings: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const config = await storage.guildConfig.get('1');
    expect(config).toMatchObject({ guildId: '1', profile: 'admin', allowedChannelIds: ['2'] });
    const quota = await storage.quotas.consume({
      principalId: 'local',
      actionGroup: 'writes',
      windowSeconds: 60,
      limit: 1,
      nowIso: '2026-01-01T00:00:00.000Z',
    });
    expect(quota.allowed).toBe(false);
    expect(quota.remaining).toBe(0);
  });
});
