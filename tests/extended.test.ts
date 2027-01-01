import { describe, expect, it } from 'vitest';
import {
  CATALOG_TOOL_NAMES,
  MCP_SCOPES,
  PROFILE_RANK,
  TOOL_CATALOG,
  catalogIntegrity,
  getToolSpec,
} from '@discord-mcp/contracts';
import { CHANNEL, GUILD, harness, tokenOf, type Envelope } from './harness.ts';

const suffix = (name: string) => name.replace('discord_', '');
const tool = (name: string) => `discord_${suffix(name)}`;

const execute = async (
  h: ReturnType<typeof harness>,
  name: string,
  args: Record<string, unknown> = {},
) => (await h.executor.execute(h.principal, name, args)).envelope as Envelope;

const dataOf = (envelope: Envelope): Record<string, unknown> =>
  (envelope as { ok: boolean; data?: Record<string, unknown> }).data ?? {};

const NEW_TOOLS = [
  'discord_get_current_user',
  'discord_get_user',
  'discord_list_dm_channels',
  'discord_create_dm',
  'discord_send_dm_message',
  'discord_leave_guild',
  'discord_prune_members',
  'discord_bulk_delete_messages',
  'discord_delete_role',
  'discord_crosspost_message',
  'discord_follow_announcement_channel',
  'discord_add_reaction',
  'discord_remove_reaction',
] as const;

describe('extended catalog', () => {
  it('keeps the catalog consistent and lists every new tool', () => {
    expect(catalogIntegrity()).toEqual([]);
    expect(TOOL_CATALOG.length).toBe(84);
    for (const name of NEW_TOOLS) expect(CATALOG_TOOL_NAMES).toContain(name);
    for (const spec of TOOL_CATALOG) {
      for (const scope of spec.scopes) expect(MCP_SCOPES).toContain(scope);
    }
  });

  it('marks the new destructive tools as confirmation-gated and destructive', () => {
    for (const name of [
      'discord_leave_guild',
      'discord_prune_members',
      'discord_bulk_delete_messages',
      'discord_delete_role',
    ]) {
      const spec = getToolSpec(name);
      expect(spec?.requiresConfirmation).toBe(true);
      expect(spec?.annotations.destructiveHint).toBe(true);
    }
    expect(getToolSpec('discord_add_reaction')?.annotations.readOnlyHint).toBe(false);
    expect(getToolSpec('discord_get_current_user')?.annotations.readOnlyHint).toBe(true);
  });
});

describe('account-level tools', () => {
  it('reads the bot identity and any user even with an empty guild allowlist', async () => {
    const h = harness({ allowedGuilds: [] });
    const who = await execute(h, tool('get_current_user'));
    expect(who.ok).toBe(true);
    expect(dataOf(who).id).toBe('99');
    const user = await execute(h, tool('get_user'), { user_id: '7' });
    expect(user.ok).toBe(true);
    expect(dataOf(user).id).toBe('7');
  });

  it('leaves a guild only with a confirmation token', async () => {
    let left = 0;
    const h = harness({ profile: 'admin', rest: { leaveGuild: async () => void left++ } });
    const first = await execute(h, tool('leave_guild'), { guild_id: GUILD });
    expect(first.ok).toBe(false);
    expect(first.confirmation).toBeDefined();
    expect(left).toBe(0);
    const second = await execute(h, tool('leave_guild'), {
      guild_id: GUILD,
      confirmation_token: 'not-a-real-token-0123',
    });
    expect(second.ok).toBe(false);
    const third = await execute(h, tool('leave_guild'), {
      guild_id: GUILD,
      confirmation_token: tokenOf(first),
    });
    expect(third.ok).toBe(true);
    expect(dataOf(third).left).toBe(true);
    expect(left).toBe(1);
  });
});

describe('direct message tools', () => {
  it('hides DM tools unless the directMessages flag is on', () => {
    const off = harness({ profile: 'admin' });
    const listed = off.executor.listable('admin', PROFILE_RANK).map((spec) => spec.name);
    expect(listed).not.toContain('discord_send_dm_message');
    expect(listed).not.toContain('discord_list_dm_channels');
  });

  it('opens a DM and sends into it, and still refuses mass mentions', async () => {
    const sent: unknown[] = [];
    const h = harness({
      profile: 'admin',
      flags: { directMessages: true },
      rest: {
        createDm: async (recipientId: string) =>
          ({ id: '500', type: 1, recipients: [{ id: recipientId, username: 'dm-user' }] }) as never,
        sendMessage: async (body: unknown) => {
          sent.push(body);
          return {
            id: '50',
            channel_id: '500',
            author: { id: '99', username: 'test-bot' },
            content: 'dm',
            timestamp: '2026-11-23T12:00:00.000Z',
            attachments: [],
            embeds: [],
          } as never;
        },
      },
    });
    const opened = await execute(h, tool('create_dm'), { user_id: '7' });
    expect(opened.ok).toBe(true);
    expect(dataOf(opened).channel_id).toBe('500');

    const denied = await execute(h, tool('send_dm_message'), {
      user_id: '7',
      content: '@everyone check this',
    });
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('MASS_MENTION_DENIED');
    expect(sent).toHaveLength(0);

    const ok = await execute(h, tool('send_dm_message'), { user_id: '7', content: 'hello there' });
    expect(ok.ok).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe('guild completion tools', () => {
  it('prunes inactive members after confirmation and reports the count', async () => {
    const h = harness({
      profile: 'admin',
      flags: { moderation: true },
      rest: { pruneMembers: async () => ({ pruned: 3 }) as never },
    });
    const first = await execute(h, tool('prune_members'), { guild_id: GUILD, days: 7 });
    expect(first.ok).toBe(false);
    expect(first.confirmation).toBeDefined();
    const done = await execute(h, tool('prune_members'), {
      guild_id: GUILD,
      days: 7,
      confirmation_token: tokenOf(first),
    });
    expect(done.ok).toBe(true);
    expect(dataOf(done).pruned).toBe(3);
  });

  it('bulk-deletes messages after confirmation', async () => {
    const deleted: string[][] = [];
    const h = harness({
      profile: 'admin',
      rest: {
        bulkDeleteMessages: async (_channel: string, ids: readonly string[]) => {
          deleted.push([...ids]);
        },
      },
    });
    const first = await execute(h, tool('bulk_delete_messages'), {
      channel_id: CHANNEL,
      message_ids: ['50', '51'],
    });
    expect(first.ok).toBe(false);
    expect(first.confirmation).toBeDefined();
    const done = await execute(h, tool('bulk_delete_messages'), {
      channel_id: CHANNEL,
      message_ids: ['50', '51'],
      confirmation_token: tokenOf(first),
    });
    expect(done.ok).toBe(true);
    expect(deleted).toEqual([['50', '51']]);
  });

  it('deletes a role only after confirmation', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: {
        deleteRole: async () => void deleted++,
        getGuildMember: async (_guildId: string, userId: string) =>
          ({ user: { id: userId, username: 'bot' }, roles: ['100'] }) as never,
        listGuildRoles: async () =>
          [
            { id: GUILD, name: '@everyone', position: 0 },
            { id: '100', name: 'bot', position: 10 },
            { id: '60', name: 'target', position: 5 },
          ] as never,
      },
    });
    const first = await execute(h, tool('delete_role'), { guild_id: GUILD, role_id: '60' });
    expect(first.ok).toBe(false);
    const done = await execute(h, tool('delete_role'), {
      guild_id: GUILD,
      role_id: '60',
      confirmation_token: tokenOf(first),
    });
    expect(done.ok).toBe(true);
    expect(deleted).toBe(1);
  });

  it('crossposts only the bot own messages in announcement channels', async () => {
    const h = harness({
      profile: 'community_ops',
      rest: {
        getChannel: async (id: string) =>
          ({ id, type: 0, guild_id: GUILD, name: 'general' }) as never,
        crosspostMessage: async () =>
          ({
            id: '50',
            channel_id: CHANNEL,
            author: { id: '99', username: 'test-bot' },
            content: 'news',
            timestamp: '2026-11-23T12:00:00.000Z',
            attachments: [],
            embeds: [],
          }) as never,
      },
    });
    const rejected = await execute(h, tool('crosspost_message'), {
      channel_id: CHANNEL,
      message_id: '50',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe('VALIDATION_FAILED');

    const announced = harness({
      profile: 'community_ops',
      rest: {
        getChannel: async (id: string) => ({ id, type: 5, guild_id: GUILD, name: 'news' }) as never,
        crosspostMessage: async () =>
          ({
            id: '50',
            channel_id: CHANNEL,
            author: { id: '99', username: 'test-bot' },
            content: 'news',
            timestamp: '2026-11-23T12:00:00.000Z',
            attachments: [],
            embeds: [],
          }) as never,
      },
    });
    const ok = await execute(announced, tool('crosspost_message'), {
      channel_id: CHANNEL,
      message_id: '50',
    });
    expect(ok.ok).toBe(true);
  });

  it('follows an announcement channel and requires Manage Webhooks on the target', async () => {
    const h = harness({
      profile: 'admin',
      allowedChannels: ['5', '6'],
      rest: {
        getChannel: async (id: string) =>
          ({
            id,
            type: id === '5' ? 5 : 0,
            guild_id: GUILD,
            name: id === '5' ? 'news' : 'mirror',
          }) as never,
        followChannel: async () => ({ webhook_id: '900' }) as never,
      },
    });
    const denied = await harness({
      profile: 'admin',
      allowedChannels: ['5', '6'],
      rest: {
        getChannel: async (id: string) =>
          ({
            id,
            type: id === '5' ? 5 : 0,
            guild_id: GUILD,
            name: id === '5' ? 'news' : 'mirror',
          }) as never,
        getChannelMemberPermissions: async () => 0n,
        followChannel: async () => ({ webhook_id: '900' }) as never,
      },
    });
    const noPerm = await execute(denied, tool('follow_announcement_channel'), {
      channel_id: '5',
      target_channel_id: '6',
    });
    expect(noPerm.ok).toBe(false);
    expect(noPerm.error?.code).toBe('DISCORD_PERMISSION_MISSING');

    const ok = await execute(h, tool('follow_announcement_channel'), {
      channel_id: '5',
      target_channel_id: '6',
    });
    expect(ok.ok).toBe(true);
    expect(dataOf(ok).webhook_id).toBe('900');
  });

  it('adds and removes the bot own reaction', async () => {
    const touched: string[] = [];
    const h = harness({
      profile: 'community_ops',
      rest: {
        addReaction: async (_channel: string, _message: string, emoji: string) =>
          void touched.push(`+${emoji}`),
        removeReaction: async (_channel: string, _message: string, emoji: string) =>
          void touched.push(`-${emoji}`),
      },
    });
    const added = await execute(h, tool('add_reaction'), {
      channel_id: CHANNEL,
      message_id: '50',
      emoji: 'thumbsup:123456789012345678',
    });
    expect(added.ok).toBe(true);
    const removed = await execute(h, tool('remove_reaction'), {
      channel_id: CHANNEL,
      message_id: '50',
      emoji: '👍',
    });
    expect(removed.ok).toBe(true);
    expect(touched).toEqual(['+thumbsup:123456789012345678', '-👍']);
  });
});
