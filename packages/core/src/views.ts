/** Discord object -> tool output views. Discord text is copied as plain data, never interpreted. */
import type {
  DiscordAuditLogChange,
  DiscordChannel,
  DiscordGuild,
  DiscordMember,
  DiscordMessage,
  DiscordPartialGuild,
  DiscordRole,
  DiscordScheduledEvent,
  DiscordUser,
} from '@discord-mcp/contracts';
import { PERMISSION_BITS, PERMISSION_NAMES, parsePermissionBits } from '@discord-mcp/contracts';
import type { ChannelType } from '@discord-mcp/contracts';

/** Discord epoch (2015-01-01) used to derive timestamps from snowflake ids. */
export const DISCORD_EPOCH_MS = 1_420_070_400_000;

/**
 * Prompt-injection hygiene (opt-in via MCP_SANITIZE_UNTRUSTED_TEXT): strips zero-width and
 * bidirectional override characters from Discord-authored text fields. IDs, snowflakes and hash
 * inputs never pass through this function, so exact identifiers stay untouched.
 */
let sanitizeText = false;
export function configureTextSanitizer(enabled: boolean): void {
  sanitizeText = enabled;
}
const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
export function untrustedText(value: string): string {
  return sanitizeText ? value.replace(INVISIBLE_CHARS, '') : value;
}
export function untrustedTextOrNull(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : untrustedText(value);
}

export function snowflakeToIso(id: string): string {
  if (!/^\d{1,20}$/.test(id)) return new Date(0).toISOString();
  return new Date(Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS).toISOString();
}

const CHANNEL_TYPE_NAMES: Record<number, ChannelType> = {
  0: 'text',
  1: 'dm',
  2: 'voice',
  3: 'group_dm',
  4: 'category',
  5: 'announcement',
  10: 'announcement_thread',
  11: 'public_thread',
  12: 'private_thread',
  13: 'stage',
  14: 'directory',
  15: 'forum',
  16: 'media',
};

export function channelTypeName(type: number): ChannelType {
  return CHANNEL_TYPE_NAMES[type] ?? 'text';
}

export function isThread(channel: DiscordChannel): boolean {
  return channel.type === 10 || channel.type === 11 || channel.type === 12;
}

export function userRef(user: DiscordUser) {
  return {
    id: user.id,
    username: untrustedText(user.username ?? ''),
    display_name: untrustedTextOrNull(user.global_name),
  };
}

export function messageView(message: DiscordMessage, botUserId: string | null) {
  const fromThisBot = Boolean(botUserId && message.author?.id === botUserId);
  return {
    id: message.id,
    channel_id: message.channel_id,
    ...(message.guild_id ? { guild_id: message.guild_id } : {}),
    author: message.author ? userRef(message.author) : null,
    content: untrustedText(message.content ?? ''),
    timestamp: message.timestamp,
    edited_timestamp: message.edited_timestamp ?? null,
    pinned: message.pinned ?? false,
    attachment_count: message.attachments?.length ?? 0,
    embed_count: message.embeds?.length ?? 0,
    ...(message.referenced_message ? { reply_to_message_id: message.referenced_message.id } : {}),
    from_this_bot: fromThisBot,
  };
}

export function channelSummary(channel: DiscordChannel) {
  return {
    id: channel.id,
    name: untrustedTextOrNull(channel.name),
    type: channelTypeName(channel.type),
    parent_id: channel.parent_id ?? null,
    position: channel.position ?? 0,
    ...(channel.topic ? { topic: untrustedText(channel.topic) } : {}),
  };
}

export function channelDetail(channel: DiscordChannel) {
  const metadata = channel.thread_metadata;
  return {
    ...channelSummary(channel),
    guild_id: channel.guild_id ?? '',
    nsfw: channel.nsfw ?? false,
    slowmode_seconds: channel.rate_limit_per_user ?? 0,
    is_thread: isThread(channel),
    ...(metadata?.archived !== undefined ? { archived: metadata.archived } : {}),
    ...(metadata?.locked !== undefined ? { locked: metadata.locked } : {}),
    ...(metadata?.auto_archive_duration !== undefined
      ? { auto_archive_minutes: metadata.auto_archive_duration }
      : {}),
    created_at: snowflakeToIso(channel.id),
  };
}

export function guildSummary(guild: DiscordPartialGuild | DiscordGuild) {
  return {
    id: guild.id,
    name: untrustedText(guild.name ?? ''),
    ...(guild.approximate_member_count !== undefined
      ? { approximate_member_count: guild.approximate_member_count }
      : {}),
    ...(guild.approximate_presence_count !== undefined
      ? { approximate_presence_count: guild.approximate_presence_count }
      : {}),
    ...('owner' in guild && guild.owner !== undefined
      ? { bot_is_owner: Boolean(guild.owner) }
      : {}),
  };
}

export function guildDetail(guild: DiscordGuild) {
  return {
    ...guildSummary(guild),
    description: untrustedTextOrNull(guild.description),
    ...(guild.owner_id ? { owner_id: guild.owner_id } : {}),
    features: guild.features ?? [],
    role_count: guild.roles?.length ?? 0,
    ...(guild.mfa_level !== undefined ? { mfa_level: guild.mfa_level } : {}),
    ...(guild.verification_level !== undefined
      ? { verification_level: guild.verification_level }
      : {}),
    created_at: snowflakeToIso(guild.id),
  };
}

export function memberView(member: DiscordMember) {
  return {
    user_id: member.user?.id ?? '',
    username: untrustedTextOrNull(member.user?.username),
    display_name: untrustedTextOrNull(member.user?.global_name),
    nick: untrustedTextOrNull(member.nick),
    is_bot: Boolean(member.user?.bot),
    joined_at: member.joined_at ?? null,
    roles: member.roles ?? [],
    pending: member.pending ?? false,
    timed_out_until: member.communication_disabled_until ?? null,
  };
}

export function permissionNames(bitfield: string): string[] {
  const bits = parsePermissionBits(bitfield);
  return PERMISSION_NAMES.filter((name) => (bits & PERMISSION_BITS[name]) !== 0n);
}

export function roleView(role: DiscordRole, guildId: string) {
  return {
    id: role.id,
    name: untrustedText(role.name ?? ''),
    color: role.color ?? 0,
    position: role.position ?? 0,
    permissions: role.permissions ?? '0',
    permission_names: permissionNames(role.permissions ?? '0'),
    managed: Boolean(role.managed),
    mentionable: Boolean(role.mentionable),
    hoist: Boolean(role.hoist),
    is_everyone: role.id === guildId,
  };
}

const EVENT_STATUS: Record<number, 'scheduled' | 'active' | 'completed' | 'cancelled'> = {
  1: 'scheduled',
  2: 'active',
  3: 'completed',
  4: 'cancelled',
};
const EVENT_ENTITY: Record<number, 'stage' | 'voice' | 'external'> = {
  1: 'stage',
  2: 'voice',
  3: 'external',
};

export function eventView(event: DiscordScheduledEvent) {
  return {
    id: event.id,
    guild_id: event.guild_id,
    name: untrustedText(event.name ?? ''),
    description: untrustedTextOrNull(event.description),
    status: EVENT_STATUS[event.status] ?? 'scheduled',
    entity_type: EVENT_ENTITY[event.entity_type] ?? 'stage',
    channel_id: event.channel_id ?? null,
    location: untrustedTextOrNull(event.entity_metadata?.location),
    scheduled_start_time: event.scheduled_start_time,
    scheduled_end_time: event.scheduled_end_time ?? null,
    ...(event.user_count !== undefined ? { user_count: event.user_count } : {}),
    ...(event.creator_id ? { creator_id: event.creator_id } : {}),
  };
}

/** Compact projections for `compact: true` list calls: keep IDs and decision-relevant fields only. */
export function compactMessageView(message: DiscordMessage) {
  return {
    id: message.id,
    author_id: message.author?.id ?? null,
    content: untrustedText(message.content ?? ''),
    timestamp: message.timestamp,
  };
}

export function compactChannelView(channel: DiscordChannel) {
  return {
    id: channel.id,
    name: untrustedTextOrNull(channel.name),
    type: channelTypeName(channel.type),
  };
}

export function compactMemberView(member: DiscordMember) {
  return {
    user_id: member.user?.id ?? '',
    username: untrustedTextOrNull(member.user?.username),
    nick: untrustedTextOrNull(member.nick),
    roles: member.roles ?? [],
  };
}

export function compactRoleView(role: DiscordRole) {
  return {
    id: role.id,
    name: untrustedText(role.name ?? ''),
    permissions: role.permissions ?? '0',
  };
}

export function compactEventView(event: DiscordScheduledEvent) {
  return {
    id: event.id,
    name: untrustedText(event.name ?? ''),
    status: EVENT_STATUS[event.status] ?? 'scheduled',
    scheduled_start_time: event.scheduled_start_time,
  };
}

export function compactGuildView(guild: DiscordPartialGuild | DiscordGuild) {
  return { id: guild.id, name: untrustedText(guild.name ?? '') };
}

export function compactBanView(ban: {
  user_id: string;
  username: string | null;
  reason: string | null;
}) {
  return {
    user_id: ban.user_id,
    username: untrustedTextOrNull(ban.username),
    reason: untrustedTextOrNull(ban.reason),
  };
}

export function changeView(change: DiscordAuditLogChange) {
  const text = (value: unknown): { text: string; truncated: boolean } | undefined => {
    if (value === undefined || value === null) return undefined;
    const raw = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
    return { text: raw.slice(0, 200), truncated: raw.length > 200 };
  };
  const oldValue = text(change.old_value);
  const newValue = text(change.new_value);
  const truncated = Boolean(oldValue?.truncated || newValue?.truncated);
  return {
    key: change.key,
    ...(oldValue ? { old_value: oldValue.text } : {}),
    ...(newValue ? { new_value: newValue.text } : {}),
    ...(oldValue || newValue ? { truncated } : {}),
  };
}
