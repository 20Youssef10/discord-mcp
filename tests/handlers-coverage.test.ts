import { describe, expect, it, vi } from 'vitest';
import { DiscordMcpError } from '@discord-mcp/contracts';
import type {
  DiscordAuditLog,
  DiscordChannel,
  DiscordMember,
  DiscordMessage,
  DiscordRole,
  DiscordScheduledEvent,
} from '@discord-mcp/contracts';
import { CHANNEL, GUILD, harness, tokenOf, type Envelope } from './harness.ts';

const TARGET = '3';

const execute = async (
  h: ReturnType<typeof harness>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Envelope> => (await h.executor.execute(h.principal, name, args)).envelope as Envelope;

const dataOf = (envelope: Envelope): Record<string, unknown> =>
  (envelope as { ok: boolean; data?: Record<string, unknown> }).data ?? {};

const confirm = async (
  h: ReturnType<typeof harness>,
  name: string,
  args: Record<string, unknown>,
): Promise<Envelope> => {
  const first = await execute(h, name, args);
  if (!first.confirmation) return first;
  return execute(h, name, { ...args, confirmation_token: tokenOf(first) });
};

const channel = (id: string, type = 0): DiscordChannel =>
  ({ id, type, guild_id: GUILD, name: `channel-${id}`, position: 0 }) as DiscordChannel;

const role = (id: string, position: number, managed = false): DiscordRole =>
  ({
    id,
    name: `role-${id}`,
    position,
    managed,
    color: 0,
    permissions: '0',
    mentionable: false,
    hoist: false,
  }) as DiscordRole;

const member = (id: string, roles: string[] = []): DiscordMember =>
  ({
    user: { id, username: `user-${id}`, global_name: null },
    roles,
    nick: null,
    joined_at: '2026-01-01T00:00:00.000Z',
    pending: false,
  }) as DiscordMember;

const botMember = (): DiscordMember => member('99', ['100']);

const hierarchyRoles = (): DiscordRole[] => [role(GUILD, 0), role('100', 10), role('60', 5)];

const moderationRest = {
  getGuildMemberPermissions: async () => 0n,
  getGuildMember: async (_guildId: string, userId: string) =>
    userId === '99' ? botMember() : member(userId),
  listGuildRoles: async () => hierarchyRoles(),
};

const botMessage = (overrides: Partial<DiscordMessage> = {}): DiscordMessage =>
  ({
    id: '50',
    channel_id: CHANNEL,
    guild_id: GUILD,
    author: { id: '99', username: 'test-bot', discriminator: '0', global_name: null },
    content: 'hello',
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
    ...overrides,
  }) as DiscordMessage;

describe('moderation handlers', () => {
  it('bans a member after confirmation and passes the reason separately', async () => {
    const banMember = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: {
        ...moderationRest,
        getGuildMemberPermissions: async () => 4n,
        banMember,
      },
    });
    const result = await confirm(h, 'discord_ban_member', {
      guild_id: GUILD,
      user_id: TARGET,
      reason: 'spam',
      delete_message_seconds: 60,
    });
    expect(result.ok).toBe(true);
    expect(dataOf(result).banned).toBe(true);
    expect(banMember).toHaveBeenCalledWith(GUILD, TARGET, {
      deleteMessageSeconds: 60,
      reason: 'spam',
    });
  });

  it('banishes a non-member by id without failing the hierarchy check', async () => {
    const banMember = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: {
        getGuild: async () =>
          ({ id: GUILD, name: 'Test Guild', owner_id: '10', roles: [], features: [] }) as never,
        getGuildMemberPermissions: async () => 4n,
        getGuildMember: async (_guildId: string, userId: string) => {
          if (userId === '99') return botMember();
          throw new DiscordMcpError('NOT_FOUND', 'Unknown Member');
        },
        listGuildRoles: async () => hierarchyRoles(),
        banMember,
      },
    });
    const result = await confirm(h, 'discord_ban_member', {
      guild_id: GUILD,
      user_id: TARGET,
      reason: 'ban evade',
    });
    expect(result.ok).toBe(true);
    expect(banMember).toHaveBeenCalledOnce();
  });

  it('exempts a guild-owner bot from the role hierarchy check', async () => {
    const banMember = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: {
        getGuild: async () =>
          ({ id: GUILD, name: 'Test Guild', owner_id: '99', roles: [], features: [] }) as never,
        getGuildMemberPermissions: async () => 4n,
        getGuildMember: async () => member(TARGET, ['100']),
        listGuildRoles: async () => hierarchyRoles(),
        banMember,
      },
    });
    const result = await confirm(h, 'discord_ban_member', {
      guild_id: GUILD,
      user_id: TARGET,
      reason: 'owner action',
    });
    expect(result.ok).toBe(true);
    expect(banMember).toHaveBeenCalledOnce();
  });

  it('kicks a member after confirmation', async () => {
    const kickMember = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: { ...moderationRest, getGuildMemberPermissions: async () => 2n, kickMember },
    });
    const result = await confirm(h, 'discord_kick_member', {
      guild_id: GUILD,
      user_id: TARGET,
      reason: 'rule break',
    });
    expect(result.ok).toBe(true);
    expect(kickMember).toHaveBeenCalledOnce();
  });

  it('times out a member after confirmation', async () => {
    const timeoutMember = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: {
        ...moderationRest,
        getGuildMemberPermissions: async () => 1n << 40n,
        timeoutMember,
      },
    });
    const result = await confirm(h, 'discord_timeout_member', {
      guild_id: GUILD,
      user_id: TARGET,
      duration_minutes: 10,
      reason: 'cool down',
    });
    expect(result.ok).toBe(true);
    expect(dataOf(result).timed_out_until).toBeTypeOf('string');
    expect(timeoutMember).toHaveBeenCalledOnce();
  });

  it('unbans a user after confirmation', async () => {
    const unbanMember = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: { getGuildMemberPermissions: async () => 4n, unbanMember },
    });
    const result = await confirm(h, 'discord_unban_member', {
      guild_id: GUILD,
      user_id: TARGET,
    });
    expect(result.ok).toBe(true);
    expect(unbanMember).toHaveBeenCalledWith(GUILD, TARGET);
  });
});

describe('thread, message and channel handlers', () => {
  it('maps private and public threads to Discord types 12 and 11', async () => {
    const created: { type?: number }[] = [];
    const h = harness({
      profile: 'community_ops',
      rest: {
        createThread: async (params) => {
          created.push(params);
          return channel('900', params.type ?? 11);
        },
      },
    });
    const pub = await execute(h, 'discord_create_thread', {
      channel_id: CHANNEL,
      name: 'public thread',
      type: 'public',
    });
    expect(pub.ok).toBe(true);
    expect(dataOf(pub).type).toBe('public_thread');
    expect(created[0]?.type).toBe(11);

    const priv = await execute(h, 'discord_create_thread', {
      channel_id: CHANNEL,
      name: 'private thread',
      type: 'private',
    });
    expect(priv.ok).toBe(true);
    expect(dataOf(priv).type).toBe('private_thread');
    expect(created[1]?.type).toBe(12);
  });

  it('creates a message-attached thread as public (or announcement) based on the parent', async () => {
    const created: { type?: number }[] = [];
    const h = harness({
      profile: 'community_ops',
      allowedChannels: [CHANNEL, '5'],
      rest: {
        getChannel: async (id: string) => channel(id, id === '5' ? 5 : 0),
        createThread: async (params) => {
          created.push(params);
          return channel('900', idType(params.channelId));
        },
      },
    });
    const text = await execute(h, 'discord_create_thread', {
      channel_id: CHANNEL,
      message_id: '50',
      name: 'from message',
    });
    expect(text.ok).toBe(true);
    expect(created[0]?.type).toBe(11);

    const announcement = await execute(h, 'discord_create_thread', {
      channel_id: '5',
      message_id: '50',
      name: 'from announcement',
    });
    expect(announcement.ok).toBe(true);
    expect(dataOf(announcement).type).toBe('announcement_thread');
    expect(created[1]?.type).toBe(10);
  });

  it('pins a message after checking PIN_MESSAGES even for its own message', async () => {
    const pinMessage = vi.fn(async () => undefined);
    const h = harness({ profile: 'community_ops', rest: { pinMessage } });
    const result = await execute(h, 'discord_pin_message', {
      channel_id: CHANNEL,
      message_id: '50',
    });
    expect(result.ok).toBe(true);
    expect(pinMessage).toHaveBeenCalledWith(CHANNEL, '50');

    const denied = harness({
      profile: 'community_ops',
      rest: { getChannelMemberPermissions: async () => 0n },
    });
    const blocked = await execute(denied, 'discord_pin_message', {
      channel_id: CHANNEL,
      message_id: '50',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('DISCORD_PERMISSION_MISSING');
  });

  it('edits a message and forwards allowed_mentions', async () => {
    const bodies: unknown[] = [];
    const h = harness({
      profile: 'community_ops',
      rest: {
        editMessage: async (_channelId, _messageId, body) => {
          bodies.push(body);
          return botMessage({ content: 'edited' });
        },
      },
    });
    const result = await execute(h, 'discord_edit_message', {
      channel_id: CHANNEL,
      message_id: '50',
      content: 'edited <@123456789012345678>',
      allowed_mentions: { users: ['123456789012345678'] },
    });
    expect(result.ok).toBe(true);
    expect(bodies[0]).toMatchObject({
      content: 'edited <@123456789012345678>',
      allowedMentions: { users: ['123456789012345678'], repliedUser: false },
    });
  });

  it('creates, edits and deletes channels', async () => {
    const createGuildChannel = vi.fn(async () => channel('77'));
    const editChannel = vi.fn(async () => channel('77', 0));
    const deleteChannel = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      rest: { createGuildChannel, editChannel, deleteChannel },
    });
    const created = await execute(h, 'discord_create_channel', {
      guild_id: GUILD,
      name: 'new-channel',
      type: 'text',
    });
    expect(created.ok).toBe(true);
    expect(createGuildChannel).toHaveBeenCalledOnce();

    const edited = await execute(h, 'discord_edit_channel', {
      channel_id: CHANNEL,
      name: 'renamed',
    });
    expect(edited.ok).toBe(true);
    expect(dataOf(edited).changed).toContain('name');
    expect(editChannel).toHaveBeenCalledOnce();

    const deleted = await confirm(h, 'discord_delete_channel', { channel_id: CHANNEL });
    expect(deleted.ok).toBe(true);
    expect(deleteChannel).toHaveBeenCalledWith(CHANNEL);
  });
});

describe('role handlers', () => {
  const roleRest = {
    getGuildMember: async (_guildId: string, userId: string) =>
      userId === '99' ? botMember() : member(userId),
    listGuildRoles: async () => hierarchyRoles(),
    getGuildMemberPermissions: async () => (1n << 28n) | (1n << 11n), // MANAGE_ROLES + SEND_MESSAGES
  };

  it('creates a role', async () => {
    const createGuildRole = vi.fn(async (_guildId, body) => ({
      ...role('70', 1),
      name: body.name,
    }));
    const h = harness({ profile: 'admin', rest: { ...roleRest, createGuildRole } });
    const result = await execute(h, 'discord_create_role', {
      guild_id: GUILD,
      name: 'Helpers',
      permissions: ['SEND_MESSAGES'],
    });
    expect(result.ok).toBe(true);
    expect(createGuildRole).toHaveBeenCalledOnce();
  });

  it('edits a role below the bot', async () => {
    const editGuildRole = vi.fn(async () => ({ ...role('60', 5), name: 'Renamed' }));
    const h = harness({ profile: 'admin', rest: { ...roleRest, editGuildRole } });
    const result = await execute(h, 'discord_edit_role', {
      guild_id: GUILD,
      role_id: '60',
      name: 'Renamed',
    });
    expect(result.ok).toBe(true);
    expect(dataOf(result).changed).toEqual(['name']);
  });

  it('assigns and removes a role after confirmation', async () => {
    const addMemberRole = vi.fn(async () => undefined);
    const removeMemberRole = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      rest: { ...roleRest, addMemberRole, removeMemberRole },
    });
    const assigned = await confirm(h, 'discord_assign_role', {
      guild_id: GUILD,
      user_id: TARGET,
      role_id: '60',
      reason: 'helper',
    });
    expect(assigned.ok).toBe(true);
    expect(addMemberRole).toHaveBeenCalledOnce();

    const removed = await confirm(h, 'discord_remove_role', {
      guild_id: GUILD,
      user_id: TARGET,
      role_id: '60',
      reason: 'done',
    });
    expect(removed.ok).toBe(true);
    expect(removeMemberRole).toHaveBeenCalledOnce();
  });

  it('lists roles and gets one role', async () => {
    const h = harness({
      profile: 'read_only',
      rest: { listGuildRoles: async () => hierarchyRoles() },
    });
    const listed = await execute(h, 'discord_list_roles', { guild_id: GUILD });
    expect(listed.ok).toBe(true);
    expect(dataOf(listed).total_returned).toBe(3);

    const got = await execute(h, 'discord_get_role', { guild_id: GUILD, role_id: '60' });
    expect(got.ok).toBe(true);
    expect(dataOf(got).role).toMatchObject({ id: '60' });
  });
});

describe('scheduling and event handlers', () => {
  it('schedules, lists and cancels an announcement job', async () => {
    const h = harness({ profile: 'community_ops' });
    const scheduled = await execute(h, 'discord_schedule_announcement', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      run_at: '2026-11-24T12:00:00Z',
      content: 'scheduled hello',
      idempotency_key: 'coverage-key-1',
    });
    expect(scheduled.ok).toBe(true);
    const jobId = (dataOf(scheduled).job as { job_id: string }).job_id;

    const listed = await execute(h, 'discord_list_announcement_jobs', { guild_id: GUILD });
    expect(listed.ok).toBe(true);
    expect(dataOf(listed).count).toBe(1);

    const cancelled = await execute(h, 'discord_cancel_announcement_job', {
      guild_id: GUILD,
      job_id: jobId,
    });
    expect(cancelled.ok).toBe(true);
    expect((dataOf(cancelled).job as { status: string }).status).toBe('cancelled');
  });

  it('creates, edits and deletes scheduled events', async () => {
    const event: DiscordScheduledEvent = {
      id: '20',
      guild_id: GUILD,
      name: 'Town hall',
      description: null,
      status: 1,
      entity_type: 3,
      channel_id: null,
      entity_metadata: { location: 'Online' },
      scheduled_start_time: '2026-12-01T18:00:00.000Z',
      scheduled_end_time: '2026-12-01T19:00:00.000Z',
    };
    const createScheduledEvent = vi.fn(async () => event);
    const editScheduledEvent = vi.fn(async () => ({ ...event, name: 'New name' }));
    const deleteScheduledEvent = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      rest: {
        listScheduledEvents: async () => [event],
        createScheduledEvent,
        editScheduledEvent,
        deleteScheduledEvent,
      },
    });
    const created = await execute(h, 'discord_create_scheduled_event', {
      guild_id: GUILD,
      name: 'Town hall',
      entity_type: 'external',
      location: 'Online',
      scheduled_start_time: '2026-12-01T18:00:00Z',
      scheduled_end_time: '2026-12-01T19:00:00Z',
    });
    expect(created.ok).toBe(true);
    expect(createScheduledEvent).toHaveBeenCalledOnce();

    const edited = await execute(h, 'discord_edit_scheduled_event', {
      guild_id: GUILD,
      event_id: '20',
      name: 'New name',
    });
    expect(edited.ok).toBe(true);
    expect(dataOf(edited).changed).toEqual(['name']);

    const deleted = await confirm(h, 'discord_delete_scheduled_event', {
      guild_id: GUILD,
      event_id: '20',
      reason: 'cancelled',
    });
    expect(deleted.ok).toBe(true);
    expect(deleteScheduledEvent).toHaveBeenCalledOnce();
  });
});

describe('read handlers', () => {
  it('reads the audit log', async () => {
    const log: DiscordAuditLog = {
      audit_log_entries: [
        {
          id: '4194305',
          action_type: 22,
          user_id: '7',
          target_id: '8',
          reason: 'spam',
          changes: [],
        },
      ],
      users: [{ id: '7', username: 'moderator' }],
    };
    const h = harness({ profile: 'admin', rest: { getAuditLog: async () => log } });
    const result = await execute(h, 'discord_get_audit_log', { guild_id: GUILD });
    expect(result.ok).toBe(true);
    expect(dataOf(result).returned).toBe(1);
  });

  it('gets a member and lists members with the guildMembers flag', async () => {
    const h = harness({
      profile: 'community_ops',
      flags: { guildMembers: true },
      rest: {
        getGuildMember: async (_guildId, userId) => member(userId),
        listGuildMembers: async () => [member('7'), member('8')],
      },
    });
    const got = await execute(h, 'discord_get_member', { guild_id: GUILD, user_id: '7' });
    expect(got.ok).toBe(true);
    expect(dataOf(got).member).toMatchObject({ user_id: '7' });

    const listed = await execute(h, 'discord_list_members', { guild_id: GUILD, limit: 10 });
    expect(listed.ok).toBe(true);
    expect(dataOf(listed).count).toBe(2);
  });

  it('lists messages with the messageContent flag', async () => {
    const h = harness({
      profile: 'read_only',
      flags: { messageContent: true },
      rest: { listMessages: async () => [botMessage()] },
    });
    const result = await execute(h, 'discord_list_messages', { channel_id: CHANNEL });
    expect(result.ok).toBe(true);
    expect(dataOf(result).count).toBe(1);
  });

  it('reads activity and growth summaries', async () => {
    const h = harness({ profile: 'read_only' });
    const activity = await execute(h, 'discord_get_activity_summary', {
      guild_id: GUILD,
      from: '2026-11-20',
      to: '2026-11-23',
    });
    expect(activity.ok).toBe(true);
    expect(dataOf(activity).metrics).toBeInstanceOf(Array);

    const growth = await execute(h, 'discord_get_growth_summary', {
      guild_id: GUILD,
      days: 7,
    });
    expect(growth.ok).toBe(true);
    expect(dataOf(growth).window_days).toBe(7);
  });
});

function idType(channelId: string): number {
  return channelId === '5' ? 10 : 11;
}
