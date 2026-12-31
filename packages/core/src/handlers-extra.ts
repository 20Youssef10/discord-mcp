/**
 * Handlers for the account-level and guild-completion tools defined in
 * `@discord-mcp/contracts/catalog/account.ts`. Preflight Discord-permission checks for the
 * guild tools live in the executor's requirement switch; this file only adds the checks the
 * executor cannot know (channel types, message ownership, target-channel permissions).
 */
import {
  DiscordMcpError,
  PERMISSION_BITS,
  addReaction,
  bulkDeleteMessages,
  createDm,
  crosspostMessage,
  deleteRole,
  followAnnouncementChannel,
  getCurrentUser,
  getUser,
  hasPermissions,
  leaveGuild,
  listDmChannels,
  missingPermissionNames,
  pruneMembers,
  removeReaction,
  sendDmMessage,
} from '@discord-mcp/contracts';
import { checkMentions } from '@discord-mcp/policy';
import { defineHandler } from './executor.ts';
import { assertBotIdentity } from './permission-preflight.ts';
import { tooOldForBulkDelete } from './challenge.ts';
import { assertBotAbove, roleContext } from './role-guards.ts';
import { messageView } from './views.ts';

export const extraHandlers = [
  defineHandler(getCurrentUser, async (_input, ctx) => {
    const bot = await ctx.rest.getBotIdentity();
    return {
      id: bot.id,
      username: bot.username,
      display_name: bot.global_name ?? null,
      bot: true,
    };
  }),

  defineHandler(getUser, async (input, ctx) => {
    const user = await ctx.rest.getUser(input.user_id);
    return { id: user.id, username: user.username, display_name: user.global_name ?? null };
  }),

  defineHandler(listDmChannels, async (_input, ctx) => {
    const channels = await ctx.rest.listDmChannels();
    return {
      channels: channels.map((channel) => {
        const recipient = channel.recipients?.[0];
        return {
          channel_id: channel.id,
          user_id: recipient?.id ?? '0',
          username: recipient?.username ?? 'unknown',
        };
      }),
    };
  }),

  defineHandler(createDm, async (input, ctx) => {
    const dm = await ctx.rest.createDm(input.user_id);
    return { channel_id: dm.id, user_id: input.user_id };
  }),

  defineHandler(sendDmMessage, async (input, ctx) => {
    const verdict = checkMentions(input, ctx.policy.massMentionMode);
    if (!verdict.ok) throw new DiscordMcpError('MASS_MENTION_DENIED', verdict.message);
    const dm = await ctx.rest.createDm(input.user_id);
    const message = await ctx.rest.sendMessage({
      channelId: dm.id,
      content: input.content,
      embeds: input.embeds,
      allowedMentions: verdict.allowedMentions,
    });
    return {
      message: messageView(message, ctx.botUserId),
      mentions_parse: verdict.allowedMentions.parse ?? [],
    };
  }),

  defineHandler(leaveGuild, async (input, ctx) => {
    await ctx.rest.leaveGuild(input.guild_id);
    return { guild_id: input.guild_id, left: true };
  }),

  defineHandler(pruneMembers, async (input, ctx) => {
    if (input.dry_run === true) {
      const estimate = await ctx.rest.countGuildPrune(input.guild_id, {
        days: input.days,
        includeRoles: input.include_roles,
      });
      return {
        guild_id: input.guild_id,
        days: input.days,
        pruned: 0,
        dry_run: true,
        estimated_pruned: estimate.pruned,
      };
    }
    const result = await ctx.rest.pruneMembers(input.guild_id, {
      days: input.days,
      includeRoles: input.include_roles,
      reason: input.reason,
    });
    return { guild_id: input.guild_id, days: input.days, pruned: result.pruned };
  }),

  defineHandler(bulkDeleteMessages, async (input, ctx) => {
    if (input.dry_run === true) {
      // Message ages come from the snowflake timestamps, so this needs no Discord calls.
      const tooOld = tooOldForBulkDelete(input.message_ids, Date.parse(ctx.nowIso));
      return {
        channel_id: input.channel_id,
        requested: input.message_ids.length,
        deleted: 0,
        dry_run: true,
        would_delete: input.message_ids.length - tooOld.length,
        blocked_too_old: tooOld.length,
        blocked_message_ids: tooOld.slice(0, 100),
      };
    }
    await ctx.rest.bulkDeleteMessages(input.channel_id, input.message_ids, input.reason);
    return {
      channel_id: input.channel_id,
      requested: input.message_ids.length,
      deleted: input.message_ids.length,
    };
  }),

  defineHandler(deleteRole, async (input, ctx) => {
    assertBotIdentity(ctx.botUserId);
    // @everyone is identifiable without any extra lookups, so it is always rejected.
    if (input.role_id === input.guild_id) {
      throw new DiscordMcpError('FORBIDDEN', 'The @everyone role cannot be deleted.');
    }
    const context = await roleContext(ctx, input.guild_id);
    const role = context.roles.find((candidate) => candidate.id === input.role_id);
    if (!role) throw new DiscordMcpError('NOT_FOUND', 'No role with this ID exists in this guild.');
    if (role.managed) {
      throw new DiscordMcpError(
        'FORBIDDEN',
        'This role is managed by an integration and cannot be deleted by hand.',
      );
    }
    assertBotAbove(context, role.position ?? 0, 'this role');
    await ctx.rest.deleteRole(input.guild_id, input.role_id, input.reason);
    return { guild_id: input.guild_id, role_id: input.role_id, deleted: true };
  }),

  defineHandler(crosspostMessage, async (input, ctx) => {
    const channel = ctx.resolvedChannel ?? (await ctx.rest.getChannel(input.channel_id));
    if (channel.type !== 5) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'Crossposting only works in announcement channels; this channel is not one.',
      );
    }
    const message = await ctx.rest.getMessage(input.channel_id, input.message_id);
    if (!message.author || message.author.id !== ctx.botUserId) {
      throw new DiscordMcpError(
        'FORBIDDEN',
        'Only messages authored by this bot can be crossposted. Post the announcement with discord_send_message first.',
      );
    }
    const posted = await ctx.rest.crosspostMessage(input.channel_id, input.message_id);
    return { message: messageView(posted, ctx.botUserId) };
  }),

  defineHandler(followAnnouncementChannel, async (input, ctx) => {
    const source = ctx.resolvedChannel ?? (await ctx.rest.getChannel(input.channel_id));
    const target = await ctx.rest.getChannel(input.target_channel_id);
    // The source is checked by the policy engine; the target is not. Enforce the channel allowlist
    // here so a follow cannot publish into a channel the operator has excluded.
    if (!ctx.isChannelAllowed(input.target_channel_id)) {
      throw new DiscordMcpError(
        'CHANNEL_NOT_ALLOWED',
        'The target channel is not on the allowlist of this server.',
      );
    }
    if (source.type !== 5) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'Only announcement channels can be followed; the source channel is not one.',
      );
    }
    if (!source.guild_id || source.guild_id !== target.guild_id) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'The target channel must be in the same guild as the announcement channel.',
      );
    }
    if (target.type !== 0 && target.type !== 5) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'The target must be a text or announcement channel.',
      );
    }
    assertBotIdentity(ctx.botUserId);
    const permissions = await ctx.rest.getChannelMemberPermissions(
      input.target_channel_id,
      ctx.botUserId,
    );
    if (!hasPermissions(permissions, PERMISSION_BITS.MANAGE_WEBHOOKS)) {
      throw new DiscordMcpError(
        'DISCORD_PERMISSION_MISSING',
        `The bot needs ${missingPermissionNames(permissions, [PERMISSION_BITS.MANAGE_WEBHOOKS]).join(', ')} on the target channel.`,
      );
    }
    const followed = await ctx.rest.followChannel(
      input.channel_id,
      input.target_channel_id,
      input.reason,
    );
    return {
      source_channel_id: input.channel_id,
      target_channel_id: input.target_channel_id,
      webhook_id: followed.webhook_id,
    };
  }),

  defineHandler(addReaction, async (input, ctx) => {
    await ctx.rest.addReaction(input.channel_id, input.message_id, input.emoji);
    return {
      channel_id: input.channel_id,
      message_id: input.message_id,
      emoji: input.emoji,
      added: true,
    };
  }),

  defineHandler(removeReaction, async (input, ctx) => {
    await ctx.rest.removeReaction(input.channel_id, input.message_id, input.emoji);
    return {
      channel_id: input.channel_id,
      message_id: input.message_id,
      emoji: input.emoji,
      removed: true,
    };
  }),
];
