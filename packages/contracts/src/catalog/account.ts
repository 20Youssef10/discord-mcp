/**
 * Account-level and guild-completion tools.
 *
 * Account tools (bot identity, global user lookup, direct messages, leaving a guild) have no
 * guild_id: the guild allowlist does not apply to them, but scopes, the profile ceiling and
 * feature flags still do. Direct-message tools handle personal data, so they sit at the admin
 * profile and are hidden unless the operator enabled the directMessages feature flag
 * (MCP_ENABLE_DIRECT_MESSAGES). The guild-completion tools here (prune, bulk delete, role
 * deletion, crosspost, follow, reactions) fill the destructive gaps the core catalog left open.
 */
import { z } from 'zod/v4';
import {
  ChannelId,
  ConfirmationToken,
  EmbedsInput,
  GuildId,
  MessageContentInput,
  MessageId,
  MessageView,
  Reason,
  Snowflake,
  UserId,
  defineTool,
} from './common.ts';

const CONFIRM_HINT =
  'Requires the admin profile and a confirmation token: call once without confirmation_token to receive the ' +
  'challenge, then repeat the call unchanged with it.';
const DM_HINT =
  'Requires the admin profile and the direct messages feature flag (MCP_ENABLE_DIRECT_MESSAGES), because ' +
  'DMs contain personal data of Discord users.';

const EmojiInput = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => !/\s/.test(value), { message: 'the emoji must not contain whitespace' })
  .describe(
    'A unicode emoji (e.g. 👍) or a custom emoji as name:id (e.g. thumbsup:123456789012345678)',
  );

// ---------------------------------------------------------------------------
// Account-level
// ---------------------------------------------------------------------------

export const getCurrentUser = defineTool({
  name: 'discord_get_current_user',
  title: 'Current bot account',
  description:
    'Returns the bot account this server runs as: its Discord user ID and name. Use it to tell the user which ' +
    'bot they are talking to before any external action. Account-level read: works even when the guild ' +
    'allowlist is empty.',
  risk: 'read',
  scopes: ['discord.account.read'],
  minProfile: 'read_only',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({}),
  output: z.object({
    id: UserId,
    username: z.string(),
    display_name: z.string().nullable(),
    bot: z.boolean(),
  }),
});

export const getUser = defineTool({
  name: 'discord_get_user',
  title: 'Look up user by ID',
  description:
    'Looks up any Discord user by ID and returns their public name. This is a global lookup, not a guild ' +
    'lookup: it does not need the user to share a server with the bot. Account-level read: works even when ' +
    'the guild allowlist is empty.',
  risk: 'read',
  scopes: ['discord.account.read'],
  minProfile: 'read_only',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({ user_id: UserId }),
  output: z.object({
    id: UserId,
    username: z.string(),
    display_name: z.string().nullable(),
  }),
});

export const listDmChannels = defineTool({
  name: 'discord_list_dm_channels',
  title: 'List direct message channels',
  description:
    'Lists the direct message channels this bot is part of, with the recipient of each. ' + DM_HINT,
  risk: 'read',
  scopes: ['discord.dm.read'],
  minProfile: 'admin',
  requiresConfirmation: false,
  featureFlag: 'directMessages',
  input: z.object({}),
  output: z.object({
    channels: z
      .array(
        z.object({
          channel_id: ChannelId,
          user_id: UserId,
          username: z.string(),
        }),
      )
      .max(100),
  }),
});

export const createDm = defineTool({
  name: 'discord_create_dm',
  title: 'Open a direct message channel',
  description:
    'Opens (or returns the existing) direct message channel with one user. Opening a DM channel does not send ' +
    'anything; use discord_send_dm_message afterwards. ' +
    DM_HINT,
  risk: 'write',
  scopes: ['discord.dm.write'],
  minProfile: 'admin',
  requiresConfirmation: false,
  featureFlag: 'directMessages',
  input: z.object({ user_id: UserId }),
  output: z.object({
    channel_id: ChannelId,
    user_id: UserId,
  }),
});

export const sendDmMessage = defineTool({
  name: 'discord_send_dm_message',
  title: 'Send a direct message',
  description:
    'Sends a Discord direct message to a user as the bot. This is an external, visible action in a private ' +
    'space: send it only when the user asked for it. Mass mentions are rejected. ' +
    DM_HINT,
  risk: 'write',
  scopes: ['discord.dm.write'],
  minProfile: 'admin',
  requiresConfirmation: false,
  featureFlag: 'directMessages',
  input: z
    .object({
      user_id: UserId,
      content: MessageContentInput.optional(),
      embeds: EmbedsInput.optional(),
    })
    .refine((value) => Boolean(value.content || value.embeds?.length), {
      message: 'pass content, embeds or both',
    }),
  output: z.object({
    message: MessageView,
    mentions_parse: z.array(z.string()),
  }),
});

export const leaveGuild = defineTool({
  name: 'discord_leave_guild',
  title: 'Leave guild (destructive)',
  description:
    'Makes the bot leave a server. The server loses every Discord MCP capability immediately and someone ' +
    'with Manage Server must re-invite the bot to restore it. ' +
    CONFIRM_HINT,
  risk: 'destructive',
  scopes: ['discord.account.write'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: null,
  input: z.object({
    guild_id: GuildId,
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({
    guild_id: GuildId,
    left: z.boolean(),
  }),
});

// ---------------------------------------------------------------------------
// Guild completion: moderation and cleanup
// ---------------------------------------------------------------------------

export const pruneMembers = defineTool({
  name: 'discord_prune_members',
  title: 'Prune inactive members (destructive)',
  description:
    'Kicks every member who has not been active (not logged in) for the given number of days. By default only ' +
    'members without roles are pruned; pass include_roles to limit the prune to members holding those roles. ' +
    'Discord only allows 1-30 days. The bot needs the Kick Members permission. ' +
    CONFIRM_HINT,
  risk: 'destructive',
  scopes: ['discord.moderation.kick'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: 'moderation',
  input: z.object({
    guild_id: GuildId,
    days: z
      .number()
      .int()
      .min(1)
      .max(30)
      .default(7)
      .describe('Kick members inactive for at least this many days (1-30)'),
    include_roles: z
      .array(Snowflake)
      .max(10)
      .optional()
      .describe(
        'Only prune members who hold one of these role IDs; without this, only role-less members are pruned',
      ),
    reason: Reason,
    dry_run: z
      .boolean()
      .optional()
      .describe(
        'Set true to only count the members Discord would remove (same as discord_prune_preview) without kicking anyone',
      ),
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({
    guild_id: GuildId,
    days: z.number().int(),
    pruned: z.number().int().describe('How many members Discord removed (0 on dry runs)'),
    dry_run: z.boolean().optional().describe('True when nobody was kicked'),
    estimated_pruned: z
      .number()
      .int()
      .optional()
      .describe('Present on dry runs: members Discord would remove for this window'),
  }),
});

export const bulkDeleteMessages = defineTool({
  name: 'discord_bulk_delete_messages',
  title: 'Bulk delete messages (destructive)',
  description:
    'Deletes 2-100 messages from one channel in a single call. Discord only accepts messages that are at most ' +
    '14 days old; anything older fails the whole request, so split old cleanups into edit-channel sweeps or ask ' +
    'Discord support for a data deletion. The bot needs the Manage Messages permission. ' +
    CONFIRM_HINT,
  risk: 'destructive',
  scopes: ['discord.messages.write'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: null,
  input: z.object({
    channel_id: ChannelId,
    message_ids: z
      .array(MessageId)
      .min(2)
      .max(100)
      .describe('The messages to delete, 2-100 IDs, all posted within the last 14 days'),
    reason: Reason,
    dry_run: z
      .boolean()
      .optional()
      .describe(
        'Set true to check message ages and return which IDs Discord would accept, without deleting anything',
      ),
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({
    channel_id: ChannelId,
    requested: z.number().int(),
    deleted: z.number().int().describe('How many messages Discord deleted (0 on dry runs)'),
    dry_run: z.boolean().optional().describe('True when nothing was deleted'),
    would_delete: z
      .number()
      .int()
      .optional()
      .describe('Present on dry runs: messages young enough for Discord to accept'),
    blocked_too_old: z
      .number()
      .int()
      .optional()
      .describe('Present on dry runs: messages older than 14 days that Discord rejects'),
    blocked_message_ids: z
      .array(MessageId)
      .max(100)
      .optional()
      .describe('Present on dry runs: the too-old IDs, oldest last'),
  }),
});

export const deleteRole = defineTool({
  name: 'discord_delete_role',
  title: 'Delete role (destructive)',
  description:
    'Deletes a role from the guild. Members lose the role immediately; re-creating an identical role will not ' +
    'restore per-channel overrides. The bot needs the Manage Roles permission and must be above the role in the ' +
    'hierarchy. ' +
    CONFIRM_HINT,
  risk: 'destructive',
  scopes: ['discord.roles.write'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: null,
  input: z.object({
    guild_id: GuildId,
    role_id: Snowflake.describe('Discord role ID'),
    reason: Reason,
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({
    guild_id: GuildId,
    role_id: Snowflake,
    deleted: z.boolean(),
  }),
});

// ---------------------------------------------------------------------------
// Guild completion: publishing and reactions
// ---------------------------------------------------------------------------

export const crosspostMessage = defineTool({
  name: 'discord_crosspost_message',
  title: 'Crosspost to followers',
  description:
    'Publishes one message the bot posted in an announcement channel to every channel that follows it. Only ' +
    'announcement channels and only messages authored by this bot can be crossposted. The bot needs Send ' +
    'Messages there.',
  risk: 'write',
  scopes: ['discord.messages.write'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    channel_id: ChannelId,
    message_id: MessageId,
  }),
  output: z.object({
    message: MessageView,
  }),
});

export const followAnnouncementChannel = defineTool({
  name: 'discord_follow_announcement_channel',
  title: 'Follow an announcement channel',
  description:
    'Makes a text channel of this server receive every message that the given announcement channel publishes, ' +
    'via a webhook Discord creates for this purpose. The bot needs Manage Webhooks on the target channel.',
  risk: 'write',
  scopes: ['discord.channels.write'],
  minProfile: 'admin',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    channel_id: ChannelId.describe('The announcement channel to follow'),
    target_channel_id: ChannelId.describe('The text channel that will receive the announcements'),
    reason: Reason,
  }),
  output: z.object({
    source_channel_id: ChannelId,
    target_channel_id: ChannelId,
    webhook_id: Snowflake,
  }),
});

export const addReaction = defineTool({
  name: 'discord_add_reaction',
  title: 'Add a reaction',
  description:
    "Adds the bot's reaction to a message. Unicode emojis and this server's custom emojis (name:id) are both " +
    'accepted. The bot needs Add Reactions and Read Message History in the channel.',
  risk: 'write',
  scopes: ['discord.messages.write'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    channel_id: ChannelId,
    message_id: MessageId,
    emoji: EmojiInput,
  }),
  output: z.object({
    channel_id: ChannelId,
    message_id: MessageId,
    emoji: z.string(),
    added: z.boolean(),
  }),
});

export const removeReaction = defineTool({
  name: 'discord_remove_reaction',
  title: 'Remove own reaction',
  description:
    "Removes the bot's own reaction from a message. It never removes other users' reactions.",
  risk: 'write',
  scopes: ['discord.messages.write'],
  minProfile: 'community_ops',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    channel_id: ChannelId,
    message_id: MessageId,
    emoji: EmojiInput,
  }),
  output: z.object({
    channel_id: ChannelId,
    message_id: MessageId,
    emoji: z.string(),
    removed: z.boolean(),
  }),
});

export type SendDmMessageOutput = z.infer<typeof sendDmMessage.output>;
export type PruneMembersOutput = z.infer<typeof pruneMembers.output>;
export type BulkDeleteMessagesOutput = z.infer<typeof bulkDeleteMessages.output>;
