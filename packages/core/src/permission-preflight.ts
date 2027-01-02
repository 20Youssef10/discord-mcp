/**
 * Discord permission pre-flight, shared by interactive tool calls and background jobs.
 *
 * This module is also the home of `assertBotIdentity`: any path that needs to know who the bot is
 * (a permission check, a role-hierarchy check, a follow) must fail closed instead of silently
 * skipping the check when the identity could not be learned.
 */
import type {
  DiscordChannel,
  DiscordRestPort,
  PermissionName,
  ToolSpec,
} from '@discord-mcp/contracts';
import {
  DiscordMcpError,
  PERMISSION_BITS,
  hasPermissions,
  missingPermissionNames,
} from '@discord-mcp/contracts';
import { isThread } from './views.ts';

/**
 * Narrows a nullable bot identity to a string, or throws a stable, safe auth error.
 * Read-only helpers that genuinely do not need the bot id should keep using
 * `if (!botUserId) return` instead of calling this.
 */
export function assertBotIdentity(botUserId: string | null): asserts botUserId is string {
  if (!botUserId) {
    throw new DiscordMcpError(
      'DISCORD_AUTH_INVALID',
      'The bot identity is unavailable, so this action cannot be authorized. Retry in a moment.',
    );
  }
}

export interface PermissionRequirement {
  readonly scope: 'guild' | 'channel';
  readonly required: readonly PermissionName[];
  /** Satisfied when any one group is fully held. */
  readonly alternatives?: readonly (readonly PermissionName[])[];
  /** Override the channel checked (defaults to the tool's channel_id). */
  readonly channelId?: string;
}

/** The subset of `ToolContext` the permission check actually needs. */
export interface PreflightContext {
  readonly rest: DiscordRestPort;
  readonly botUserId: string | null;
  readonly guildId: string | null;
  readonly channelId: string | null;
  readonly resolvedChannel: DiscordChannel | null;
}

/** Maps a tool name and its arguments to the Discord permissions the bot needs for it. */
export function permissionRequirement(
  name: string,
  args: Record<string, unknown>,
  ctx: PreflightContext,
): PermissionRequirement | null {
  const guild = (
    required: PermissionName[],
    alternatives?: PermissionName[][],
  ): PermissionRequirement => ({
    scope: 'guild',
    required,
    alternatives,
  });
  const channel = (
    required: PermissionName[],
    alternatives?: PermissionName[][],
    channelId?: string,
  ): PermissionRequirement => ({
    scope: 'channel',
    required,
    alternatives,
    ...(channelId !== undefined ? { channelId } : {}),
  });
  const thread = ctx.resolvedChannel ? isThread(ctx.resolvedChannel) : false;
  switch (name) {
    case 'discord_add_reaction':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'ADD_REACTIONS']);
    case 'discord_remove_reaction':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY']);
    case 'discord_bulk_delete_messages':
      return channel(['VIEW_CHANNEL', 'MANAGE_MESSAGES']);
    case 'discord_crosspost_message':
      return channel(['VIEW_CHANNEL', 'SEND_MESSAGES']);
    case 'discord_prune_members':
      return guild(['KICK_MEMBERS']);
    case 'discord_delete_role':
      return guild(['MANAGE_ROLES']);
    case 'discord_create_channel':
      return guild(['MANAGE_CHANNELS']);
    case 'discord_edit_channel':
    case 'discord_delete_channel':
      return channel(thread ? ['MANAGE_THREADS'] : ['MANAGE_CHANNELS']);
    case 'discord_list_messages':
    case 'discord_get_message':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY']);
    case 'discord_send_message':
      return channel([
        'VIEW_CHANNEL',
        'SEND_MESSAGES',
        ...(args.embeds ? ['EMBED_LINKS' as const] : []),
        ...(args.reply_to_message_id ? ['READ_MESSAGE_HISTORY' as const] : []),
      ]);
    case 'discord_edit_message':
    case 'discord_delete_message':
      return channel(['VIEW_CHANNEL']);
    case 'discord_pin_message':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'PIN_MESSAGES']);
    case 'discord_unpin_message':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'PIN_MESSAGES']);
    case 'discord_list_pinned_messages':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY']);
    case 'discord_list_active_threads':
      return guild(['VIEW_CHANNEL']);
    case 'discord_list_bans':
    case 'discord_get_ban':
      return guild(['BAN_MEMBERS']);
    case 'discord_prune_preview':
      return guild(['KICK_MEMBERS']);
    case 'discord_create_thread':
      return args.message_id !== undefined
        ? channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'CREATE_PUBLIC_THREADS'])
        : channel(
            ['VIEW_CHANNEL'],
            [[args.type === 'private' ? 'CREATE_PRIVATE_THREADS' : 'CREATE_PUBLIC_THREADS']],
          );
    case 'discord_follow_announcement_channel':
      return channel(
        ['VIEW_CHANNEL', 'MANAGE_WEBHOOKS'],
        undefined,
        typeof args.target_channel_id === 'string' ? args.target_channel_id : undefined,
      );
    case 'discord_list_roles':
    case 'discord_get_role':
      return null;
    case 'discord_create_role':
    case 'discord_edit_role':
    case 'discord_assign_role':
    case 'discord_remove_role':
      return guild(['MANAGE_ROLES']);
    case 'discord_timeout_member':
      return guild(['MODERATE_MEMBERS']);
    case 'discord_kick_member':
      return guild(['KICK_MEMBERS']);
    case 'discord_ban_member':
    case 'discord_unban_member':
      return guild(['BAN_MEMBERS']);
    case 'discord_list_automod_rules':
    case 'discord_create_automod_rule':
    case 'discord_edit_automod_rule':
    case 'discord_delete_automod_rule':
      return guild(['MANAGE_GUILD']);
    case 'discord_edit_channel_permissions':
    case 'discord_delete_channel_permission':
      return channel(['MANAGE_ROLES']);
    case 'discord_edit_member': {
      const required: PermissionName[] = [];
      if (args.nick !== undefined) required.push('MANAGE_NICKNAMES');
      if (args.mute !== undefined || args.deaf !== undefined) required.push('MUTE_MEMBERS');
      if (args.voice_channel_id !== undefined) required.push('MOVE_MEMBERS');
      return guild(required);
    }
    case 'discord_list_archived_threads':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY']);
    case 'discord_update_thread':
      return channel(['MANAGE_THREADS']);
    case 'discord_create_forum_post':
      return channel(['VIEW_CHANNEL', 'SEND_MESSAGES', 'CREATE_PUBLIC_THREADS']);
    case 'discord_create_poll':
    case 'discord_end_poll':
      return channel(['VIEW_CHANNEL', 'SEND_MESSAGES']);
    case 'discord_get_poll_voters':
      return channel(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY']);
    case 'discord_list_invites':
      return args.channel_id !== undefined ? channel(['MANAGE_CHANNELS']) : guild(['MANAGE_GUILD']);
    case 'discord_create_invite':
      return channel(['CREATE_INSTANT_INVITE']);
    case 'discord_delete_invite':
      return guild(['MANAGE_GUILD']);
    case 'discord_list_webhooks':
      return args.channel_id !== undefined
        ? channel(['MANAGE_WEBHOOKS'])
        : guild(['MANAGE_WEBHOOKS']);
    case 'discord_create_webhook':
      return channel(['MANAGE_WEBHOOKS']);
    case 'discord_delete_webhook':
      return guild(['MANAGE_WEBHOOKS']);
    case 'discord_create_scheduled_event':
      return guild([], [['CREATE_EVENTS'], ['MANAGE_EVENTS']]);
    case 'discord_edit_scheduled_event':
    case 'discord_delete_scheduled_event':
      return guild(['MANAGE_EVENTS']);
    default:
      return null;
  }
}

/**
 * Checks the bot's Discord permissions for a tool. Tells the caller what is missing instead of
 * letting Discord return a bare 403. Read-only tools may run without an identity: their check is
 * opportunistic and is skipped when the bot id is not known.
 */
export async function runPermissionPreflight(
  spec: ToolSpec,
  args: Record<string, unknown>,
  ctx: PreflightContext,
): Promise<void> {
  const requirement = permissionRequirement(spec.name, args, ctx);
  if (!requirement) return;
  if (spec.risk === 'read' && !ctx.botUserId) return;
  assertBotIdentity(ctx.botUserId);

  const have =
    requirement.scope === 'guild'
      ? await ctx.rest.getGuildMemberPermissions(ctx.guildId ?? '', ctx.botUserId)
      : await ctx.rest.getChannelMemberPermissions(
          requirement.channelId ?? ctx.channelId ?? '',
          ctx.botUserId,
        );
  const bits = (names: readonly PermissionName[]) => names.map((name) => PERMISSION_BITS[name]);
  const requiredOk = hasPermissions(have, ...bits(requirement.required));
  const alternativesOk =
    !requirement.alternatives ||
    requirement.alternatives.some((group) => hasPermissions(have, ...bits(group)));
  if (requiredOk && alternativesOk) return;
  const missing = missingPermissionNames(have, [
    ...bits(requirement.required),
    ...bits(requirement.alternatives?.[0] ?? []),
  ]);
  throw new DiscordMcpError(
    'DISCORD_PERMISSION_MISSING',
    `The bot lacks the Discord permission(s) ${missing.join(', ')} needed for ${spec.title}. Ask a server administrator to grant them.`,
    { details: { missing_permissions: missing } },
  );
}
