/** Phase 3 community & safety handlers: overwrites, polls, forum posts, invites, webhooks, assets. */
import type { DiscordChannel } from '@discord-mcp/contracts';
import {
  DiscordMcpError,
  PERMISSION_BITS,
  createForumPost,
  createInvite,
  createPoll,
  createWebhook,
  deleteChannelPermission,
  deleteInvite,
  deleteWebhook,
  editChannelPermissions,
  editMember,
  endPoll,
  getPollVoters,
  hasPermissions,
  listArchivedThreads,
  listEmojis,
  listInvites,
  listStickers,
  listWebhooks,
  parsePermissionBits,
  updateThread,
} from '@discord-mcp/contracts';
import { checkMentions } from '@discord-mcp/policy';
import { defineHandler } from './executor.ts';
import type { ToolContext } from './executor.ts';
import { assertBotIdentity } from './permission-preflight.ts';
import { channelSummary } from './views.ts';

async function requireChannelPerms(
  ctx: ToolContext,
  channelId: string,
  names: (
    | 'MANAGE_ROLES'
    | 'MANAGE_CHANNELS'
    | 'MANAGE_THREADS'
    | 'CREATE_INSTANT_INVITE'
    | 'SEND_MESSAGES'
    | 'CREATE_PUBLIC_THREADS'
    | 'MANAGE_WEBHOOKS'
  )[],
) {
  assertBotIdentity(ctx.botUserId);
  const have = await ctx.rest.getChannelMemberPermissions(channelId, ctx.botUserId);
  if (!hasPermissions(have, ...names.map((name) => PERMISSION_BITS[name]))) {
    throw new DiscordMcpError(
      'DISCORD_PERMISSION_MISSING',
      `The bot lacks the Discord permission(s) ${names.join(', ')} in this channel.`,
    );
  }
}

const stripSecrets = (raw: Record<string, unknown>) => {
  const { token: _token, ...safe } = raw;
  return safe;
};

/**
 * Webhook records embed the webhook token in `url`; dropping `token` alone would leave the
 * credential in the payload, so webhook outputs lose both fields.
 */
const stripWebhookSecrets = (raw: Record<string, unknown>) => {
  const { token: _token, url: _url, ...safe } = stripSecrets(raw) as Record<string, unknown>;
  return safe;
};

export const communityHandlers = [
  defineHandler(editChannelPermissions, async (input, ctx) => {
    await requireChannelPerms(ctx, input.channel_id, ['MANAGE_ROLES']);
    assertBotIdentity(ctx.botUserId);
    const guildPerms = await ctx.rest.getGuildMemberPermissions(ctx.guildId ?? '', ctx.botUserId);
    const isAdmin = (guildPerms & PERMISSION_BITS.ADMINISTRATOR) !== 0n;
    for (const field of [input.allow, input.deny]) {
      if (!field || isAdmin) continue;
      const bits = parsePermissionBits(field);
      if (bits !== 0n && (bits & guildPerms) !== bits) {
        throw new DiscordMcpError(
          'DISCORD_PERMISSION_MISSING',
          'The bot cannot set a permission overwrite granting permissions it does not hold.',
        );
      }
    }
    await ctx.rest.putChannelPermission(
      input.channel_id,
      input.target_id,
      {
        type: input.target_type === 'member' ? 1 : 0,
        ...(input.allow !== undefined ? { allow: input.allow } : {}),
        ...(input.deny !== undefined ? { deny: input.deny } : {}),
      },
      input.reason,
    );
    return { channel_id: input.channel_id, target_id: input.target_id, updated: true };
  }),

  defineHandler(deleteChannelPermission, async (input, ctx) => {
    await requireChannelPerms(ctx, input.channel_id, ['MANAGE_ROLES']);
    await ctx.rest.deleteChannelPermission(input.channel_id, input.target_id, input.reason);
    return { channel_id: input.channel_id, target_id: input.target_id, deleted: true };
  }),

  defineHandler(editMember, async (input, ctx) => {
    assertBotIdentity(ctx.botUserId);
    const [guild, targetPerms] = await Promise.all([
      ctx.rest.getGuild(input.guild_id),
      ctx.rest.getGuildMemberPermissions(input.guild_id, input.user_id),
    ]);
    if (guild.owner_id === input.user_id || (targetPerms & PERMISSION_BITS.ADMINISTRATOR) !== 0n) {
      throw new DiscordMcpError('FORBIDDEN', 'Guild owners and administrators cannot be edited.');
    }
    const botPerms = await ctx.rest.getGuildMemberPermissions(input.guild_id, ctx.botUserId);
    if ((botPerms & PERMISSION_BITS.ADMINISTRATOR) === 0n) {
      const targetMember = await ctx.rest.getGuildMember(input.guild_id, input.user_id);
      const roles = await ctx.rest.listGuildRoles(input.guild_id);
      const botMember = await ctx.rest.getGuildMember(input.guild_id, ctx.botUserId);
      const position = (ids: readonly string[]) =>
        ids.reduce(
          (best, id) => Math.max(best, roles.find((role) => role.id === id)?.position ?? -1),
          -1,
        );
      if (position(targetMember.roles ?? []) >= position(botMember.roles ?? [])) {
        throw new DiscordMcpError(
          'DISCORD_PERMISSION_MISSING',
          'The member is not below the bot in the role hierarchy.',
        );
      }
    }
    const changed = (['nick', 'mute', 'deaf', 'voice_channel_id'] as const).filter(
      (key) => input[key] !== undefined,
    );
    await ctx.rest.patchGuildMember(
      input.guild_id,
      input.user_id,
      {
        ...(input.nick !== undefined ? { nick: input.nick } : {}),
        ...(input.mute !== undefined ? { mute: input.mute } : {}),
        ...(input.deaf !== undefined ? { deaf: input.deaf } : {}),
        ...(input.voice_channel_id !== undefined ? { channel_id: input.voice_channel_id } : {}),
      },
      input.reason,
    );
    return { guild_id: input.guild_id, user_id: input.user_id, changed: [...changed] };
  }),

  defineHandler(listArchivedThreads, async (input, ctx) => {
    const archived = await ctx.rest.listArchivedThreads(input.channel_id, input.visibility, {
      limit: input.limit,
      before: input.before,
    });
    const threads = archived.threads
      .filter((thread) => ctx.isChannelAllowed(thread.id))
      .map((thread) => (input.compact ? channelSummary(thread) : threadSummary(thread)));
    return {
      channel_id: input.channel_id,
      threads,
      count: threads.length,
      has_more: archived.has_more,
    };
  }),

  defineHandler(updateThread, async (input, ctx) => {
    await requireChannelPerms(ctx, input.channel_id, ['MANAGE_THREADS']);
    const changed = (
      ['name', 'archived', 'locked', 'auto_archive_minutes', 'slowmode_seconds'] as const
    ).filter((key) => input[key] !== undefined);
    await ctx.rest.updateThread(input.channel_id, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
      ...(input.locked !== undefined ? { locked: input.locked } : {}),
      ...(input.auto_archive_minutes !== undefined
        ? { auto_archive_duration: input.auto_archive_minutes }
        : {}),
      ...(input.slowmode_seconds !== undefined
        ? { rate_limit_per_user: input.slowmode_seconds }
        : {}),
    });
    return { channel_id: input.channel_id, changed: [...changed] };
  }),

  defineHandler(createForumPost, async (input, ctx) => {
    const channel = ctx.resolvedChannel ?? (await ctx.rest.getChannel(input.channel_id));
    if (channel.type !== 15 && channel.type !== 16) {
      throw new DiscordMcpError(
        'VALIDATION_FAILED',
        'This channel is not a forum or media channel.',
      );
    }
    const verdict = checkMentions(
      { content: input.content, embeds: input.embeds, allowedMentions: { parse: ['users'] } },
      ctx.policy.massMentionMode,
    );
    if (!verdict.ok) throw new DiscordMcpError('MASS_MENTION_DENIED', verdict.message);
    const thread = await ctx.rest.createForumPost(input.channel_id, {
      thread_name: input.thread_name,
      content: input.content,
      embeds: input.embeds,
      applied_tags: input.applied_tags,
      auto_archive_duration: input.auto_archive_minutes,
    });
    return {
      thread_id: thread.id,
      name: thread.name ?? input.thread_name,
      channel_id: input.channel_id,
    };
  }),

  defineHandler(createPoll, async (input, ctx) => {
    const verdict = checkMentions(
      { content: input.question, allowedMentions: { parse: ['users'] } },
      ctx.policy.massMentionMode,
    );
    if (!verdict.ok) throw new DiscordMcpError('MASS_MENTION_DENIED', verdict.message);
    const message = await ctx.rest.createPollMessage(input.channel_id, {
      question: input.question,
      answers: input.answers,
      duration_hours: input.duration_hours,
      allow_multiselect: input.allow_multiselect,
    });
    return { channel_id: input.channel_id, message_id: message.id, question: input.question };
  }),

  defineHandler(endPoll, async (input, ctx) => {
    await ctx.rest.endPoll(input.channel_id, input.message_id);
    return { channel_id: input.channel_id, message_id: input.message_id, ended: true };
  }),

  defineHandler(getPollVoters, async (input, ctx) => {
    const result = await ctx.rest.getPollVoters(
      input.channel_id,
      input.message_id,
      input.answer_id,
      { limit: input.limit, after: input.after },
    );
    return {
      channel_id: input.channel_id,
      message_id: input.message_id,
      answer_id: input.answer_id,
      users: result.users.map((user) =>
        input.compact
          ? { id: user.id }
          : { id: user.id, username: user.username ?? '', display_name: user.global_name ?? null },
      ),
      count: result.users.length,
      has_more: result.has_more,
    };
  }),

  defineHandler(listInvites, async (input, ctx) => {
    const invites = input.channel_id
      ? await ctx.rest.listChannelInvites(input.channel_id)
      : await ctx.rest.listGuildInvites(input.guild_id ?? '');
    return {
      invites: invites.map((invite) =>
        input.compact
          ? { code: String(invite.code ?? ''), uses: Number(invite.uses ?? 0) }
          : stripSecrets(invite),
      ),
      count: invites.length,
    };
  }),

  defineHandler(createInvite, async (input, ctx) => {
    await requireChannelPerms(ctx, input.channel_id, ['CREATE_INSTANT_INVITE']);
    const invite = await ctx.rest.createInvite(
      input.channel_id,
      {
        max_age_seconds: input.max_age_seconds,
        max_uses: input.max_uses,
        temporary: input.temporary,
        unique: input.unique,
      },
      input.reason,
    );
    return {
      code: String(invite.code ?? ''),
      url: String(invite.url ?? `https://discord.gg/${String(invite.code ?? '')}`),
      uses: Number(invite.uses ?? 0),
      max_uses: Number(invite.max_uses ?? input.max_uses),
    };
  }),

  defineHandler(deleteInvite, async (input, ctx) => {
    await ctx.rest.deleteInvite(input.code, input.reason);
    return { code: input.code, deleted: true };
  }),

  defineHandler(createWebhook, async (input, ctx) => {
    await requireChannelPerms(ctx, input.channel_id, ['MANAGE_WEBHOOKS']);
    const webhook = await ctx.rest.createChannelWebhook(
      input.channel_id,
      { name: input.name, ...(input.avatar !== undefined ? { avatar: input.avatar } : {}) },
      input.reason,
    );
    return { webhook: stripWebhookSecrets(webhook) };
  }),

  defineHandler(deleteWebhook, async (input, ctx) => {
    await ctx.rest.deleteWebhook(input.webhook_id, input.reason);
    return { webhook_id: input.webhook_id, deleted: true };
  }),

  defineHandler(listWebhooks, async (input, ctx) => {
    const webhooks = input.channel_id
      ? await ctx.rest.listChannelWebhooks(input.channel_id)
      : await ctx.rest.listGuildWebhooks(input.guild_id ?? '');
    return {
      webhooks: webhooks.map((hook) => {
        const safe = stripWebhookSecrets(hook);
        return input.compact
          ? {
              id: String(safe.id ?? ''),
              name: String(safe.name ?? ''),
              channel_id: safe.channel_id,
            }
          : safe;
      }),
      count: webhooks.length,
    };
  }),

  defineHandler(listEmojis, async (input, ctx) => {
    const emojis = await ctx.rest.listGuildEmojis(input.guild_id);
    return {
      emojis: emojis.map((emoji) =>
        input.compact
          ? { id: String(emoji.id ?? ''), name: String(emoji.name ?? '') }
          : stripSecrets(emoji),
      ),
      count: emojis.length,
    };
  }),

  defineHandler(listStickers, async (input, ctx) => {
    const stickers = await ctx.rest.listGuildStickers(input.guild_id);
    return {
      stickers: stickers.map((sticker) =>
        input.compact
          ? { id: String(sticker.id ?? ''), name: String(sticker.name ?? '') }
          : stripSecrets(sticker),
      ),
      count: stickers.length,
    };
  }),
];

function threadSummary(channel: DiscordChannel) {
  const meta = channel.thread_metadata;
  return {
    ...channelSummary(channel),
    archived: meta?.archived ?? true,
    locked: meta?.locked ?? false,
    ...(meta?.auto_archive_duration !== undefined
      ? { auto_archive_minutes: meta.auto_archive_duration }
      : {}),
  };
}
