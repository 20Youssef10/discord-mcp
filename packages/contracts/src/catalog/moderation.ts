import { z } from 'zod/v4';
import { ConfirmationToken, GuildId, IsoDateTime, Reason, UserId, defineTool } from './common.ts';

/** 28 days, the maximum Discord allows for a timeout. */
export const MAX_TIMEOUT_MINUTES = 28 * 24 * 60;
/** 7 days of messages, the maximum Discord deletes when banning. */
export const MAX_BAN_DELETE_SECONDS = 7 * 24 * 60 * 60;

const CONFIRM_HINT =
  'Requires the admin profile with moderation enabled and a confirmation token: call once without ' +
  'confirmation_token to receive the challenge, then repeat the call unchanged with it.';

export const timeoutMember = defineTool({
  name: 'discord_timeout_member',
  title: 'Timeout member (elevated)',
  description:
    'Times out a member so they cannot send messages or speak in the guild until the timeout expires ' +
    '(at most 28 days). The bot needs the Moderate Members permission and must be above the member in the role ' +
    'hierarchy; guild owners and administrators cannot be timed out. ' +
    CONFIRM_HINT,
  risk: 'elevated',
  scopes: ['discord.moderation.timeout'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: 'moderation',
  input: z.object({
    guild_id: GuildId,
    user_id: UserId,
    duration_minutes: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_MINUTES)
      .describe('Timeout length, 1-40320 minutes'),
    reason: Reason,
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({
    guild_id: GuildId,
    user_id: UserId,
    timed_out_until: IsoDateTime,
  }),
});

export const kickMember = defineTool({
  name: 'discord_kick_member',
  title: 'Kick member (destructive)',
  description:
    'Removes a member from the guild. They can rejoin. The bot needs the Kick Members permission and must be above ' +
    'the member in the role hierarchy. ' +
    CONFIRM_HINT,
  risk: 'destructive',
  scopes: ['discord.moderation.kick'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: 'moderation',
  input: z.object({
    guild_id: GuildId,
    user_id: UserId,
    reason: Reason,
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({ guild_id: GuildId, user_id: UserId, kicked: z.boolean() }),
});

export const banMember = defineTool({
  name: 'discord_ban_member',
  title: 'Ban member (destructive)',
  description:
    'Bans a user from the guild and optionally deletes their recent messages (up to 7 days). The bot needs the Ban ' +
    'Members permission and, when the user is a member, must be above them in the role hierarchy. ' +
    CONFIRM_HINT,
  risk: 'destructive',
  scopes: ['discord.moderation.ban'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: 'moderation',
  input: z.object({
    guild_id: GuildId,
    user_id: UserId,
    reason: Reason,
    delete_message_seconds: z
      .number()
      .int()
      .min(0)
      .max(MAX_BAN_DELETE_SECONDS)
      .default(0)
      .describe("Delete the user's messages from the last N seconds (0-604800); 0 deletes nothing"),
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({
    guild_id: GuildId,
    user_id: UserId,
    banned: z.boolean(),
    delete_message_seconds: z.number().int(),
  }),
});

export const unbanMember = defineTool({
  name: 'discord_unban_member',
  title: 'Unban member (elevated)',
  description:
    'Lifts a guild ban. The user is not re-added to the guild. The bot needs the Ban Members permission. ' +
    CONFIRM_HINT,
  risk: 'elevated',
  scopes: ['discord.moderation.ban'],
  minProfile: 'admin',
  requiresConfirmation: true,
  featureFlag: 'moderation',
  input: z.object({
    guild_id: GuildId,
    user_id: UserId,
    confirmation_token: ConfirmationToken,
  }),
  output: z.object({ guild_id: GuildId, user_id: UserId, unbanned: z.boolean() }),
});

export type TimeoutMemberOutput = z.infer<typeof timeoutMember.output>;
export type KickMemberOutput = z.infer<typeof kickMember.output>;
export type BanMemberOutput = z.infer<typeof banMember.output>;
export type UnbanMemberOutput = z.infer<typeof unbanMember.output>;
