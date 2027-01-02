import type { DiscordRestPort, DiscordUser } from '@discord-mcp/contracts';
import { createFakeRest } from '@discord-mcp/contracts/testing';
import { describe, expect, it } from 'vitest';

/**
 * Independently enumerated port methods. `satisfies` rejects names that are not on the port; the
 * guard below rejects a new port method that has been omitted from this list.
 */
const REST_METHODS = [
  'getBotIdentity',
  'getUser',
  'listDmChannels',
  'createDm',
  'leaveGuild',
  'pruneMembers',
  'bulkDeleteMessages',
  'deleteRole',
  'crosspostMessage',
  'followChannel',
  'addReaction',
  'removeReaction',
  'listBotGuilds',
  'getGuild',
  'getAuditLog',
  'getGuildMemberPermissions',
  'getChannelMemberPermissions',
  'listGuildChannels',
  'getChannel',
  'createGuildChannel',
  'editChannel',
  'deleteChannel',
  'listMessages',
  'getMessage',
  'sendMessage',
  'editMessage',
  'deleteMessage',
  'createThread',
  'pinMessage',
  'unpinMessage',
  'listPinnedMessages',
  'listActiveGuildThreads',
  'listMessageReactions',
  'listScheduledEventUsers',
  'listGuildBans',
  'getGuildBan',
  'countGuildPrune',
  'getRateLimitHealth',
  'getGuildMember',
  'listGuildMembers',
  'listGuildRoles',
  'createGuildRole',
  'editGuildRole',
  'addMemberRole',
  'removeMemberRole',
  'timeoutMember',
  'kickMember',
  'banMember',
  'unbanMember',
  'listScheduledEvents',
  'getScheduledEvent',
  'createScheduledEvent',
  'editScheduledEvent',
  'deleteScheduledEvent',
  'listAutomodRules',
  'getAutomodRule',
  'createAutomodRule',
  'editAutomodRule',
  'deleteAutomodRule',
  'putChannelPermission',
  'deleteChannelPermission',
  'patchGuildMember',
  'listArchivedThreads',
  'updateThread',
  'createForumPost',
  'createPollMessage',
  'endPoll',
  'getPollVoters',
  'listChannelInvites',
  'listGuildInvites',
  'createInvite',
  'deleteInvite',
  'listChannelWebhooks',
  'listGuildWebhooks',
  'createChannelWebhook',
  'deleteWebhook',
  'listGuildEmojis',
  'listGuildStickers',
  'getGatewayBot',
] as const satisfies readonly (keyof DiscordRestPort)[];

type MissingMethods = Exclude<keyof DiscordRestPort, (typeof REST_METHODS)[number]>;
// Adding a method to DiscordRestPort without adding it above breaks this assignment at typecheck.
const exhaustiveness: Record<MissingMethods, never> = {};

describe('createFakeRest', () => {
  it('stubs exactly the methods of DiscordRestPort', () => {
    expect(exhaustiveness).toEqual({});
    expect(REST_METHODS).toHaveLength(79);
    expect(Object.keys(createFakeRest()).sort()).toEqual([...REST_METHODS].sort());
  });

  it('makes every unstubbed method reject with a "not stubbed" error', async () => {
    const rest = createFakeRest() as unknown as Record<string, () => Promise<unknown>>;
    for (const name of REST_METHODS) {
      await expect(rest[name]()).rejects.toThrow(/not stubbed/);
    }
  });

  it('uses overrides without losing the other stubs', async () => {
    const user = { id: '7' } as DiscordUser;
    const rest = createFakeRest({ getUser: async () => user });
    expect(await rest.getUser('7')).toBe(user);
    await expect(rest.getBotIdentity()).rejects.toThrow(/not stubbed/);
  });
});
