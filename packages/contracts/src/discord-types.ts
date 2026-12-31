/**
 * Minimal, reduced types for the Discord objects this server uses. Only the fields the tool
 * outputs need are declared; the REST adapter strips everything else before returning.
 * Snowflake ids are always strings (Discord returns them as strings in the HTTP API).
 */

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
  discriminator?: string;
  bot?: boolean;
  system?: boolean;
}

export interface DiscordRole {
  id: string;
  name: string;
  color: number;
  position: number;
  /** Bitfield serialized as a decimal string. Use BigInt to inspect it. */
  permissions: string;
  managed: boolean;
  mentionable: boolean;
  hoist: boolean;
  flags?: number;
  description?: string | null;
}

export interface DiscordOverwrite {
  id: string;
  type: 0 | 1;
  allow: string;
  deny: string;
}

export interface DiscordThreadMetadata {
  archived?: boolean;
  auto_archive_duration?: number;
  archive_timestamp?: string | null;
  locked?: boolean;
  invitable?: boolean | null;
  create_timestamp?: string | null;
}

export interface DiscordChannel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string | null;
  topic?: string | null;
  position?: number;
  parent_id?: string | null;
  nsfw?: boolean;
  rate_limit_per_user?: number;
  bitrate?: number;
  user_limit?: number;
  flags?: number;
  permission_overwrites?: DiscordOverwrite[];
  recipients?: DiscordUser[];
  thread_metadata?: DiscordThreadMetadata;
  message_count?: number;
  member_count?: number;
  available_tags?: { id: string; name: string; moderated?: boolean; emoji_id?: string | null }[];
  default_auto_archive_duration?: number;
  default_thread_rate_limit_per_user?: number;
}

export interface DiscordAttachment {
  id: string;
  filename: string;
  content_type?: string | null;
  size: number;
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author?: DiscordUser;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  pinned?: boolean;
  type?: number;
  flags?: number;
  embeds?: unknown[];
  attachments?: DiscordAttachment[];
  mentions?: DiscordUser[];
  mention_roles?: string[];
  mention_everyone?: boolean;
  referenced_message?: DiscordMessage | null;
}

export interface DiscordMember {
  user?: DiscordUser;
  nick?: string | null;
  avatar?: string | null;
  roles: string[];
  joined_at?: string | null;
  premium_since?: string | null;
  pending?: boolean;
  communication_disabled_until?: string | null;
  flags?: number;
  unusual_dm_activity_until?: string | null;
}

export interface DiscordGuild {
  id: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  owner_id?: string;
  afk_timeout?: number;
  verification_level?: number;
  default_message_notifications?: number;
  mfa_level?: number;
  premium_tier?: number;
  features?: string[];
  roles?: DiscordRole[];
  approximate_member_count?: number;
  approximate_presence_count?: number;
  max_members?: number;
  vanity_url_code?: string | null;
}

/** Entry of `GET /users/@me/guilds` (a partial guild). */
export interface DiscordPartialGuild {
  id: string;
  name: string;
  icon?: string | null;
  owner?: boolean;
  permissions?: string;
  features?: string[];
  approximate_member_count?: number;
  approximate_presence_count?: number;
}

export type ScheduledEventStatus = 1 | 2 | 3 | 4; // SCHEDULED, ACTIVE, COMPLETED, CANCELED
export type ScheduledEventEntityType = 1 | 2 | 3; // STAGE_INSTANCE, VOICE, EXTERNAL

export interface DiscordScheduledEvent {
  id: string;
  guild_id: string;
  channel_id?: string | null;
  name: string;
  description?: string | null;
  scheduled_start_time: string;
  scheduled_end_time?: string | null;
  privacy_level: number;
  status: ScheduledEventStatus;
  entity_type: ScheduledEventEntityType;
  entity_metadata?: { location?: string } | null;
  user_count?: number;
  creator_id?: string;
}

export interface DiscordAuditLogChange {
  key: string;
  new_value?: unknown;
  old_value?: unknown;
}

export interface DiscordAuditLogEntry {
  id: string;
  action_type: number;
  user_id?: string | null;
  target_id?: string | null;
  reason?: string | null;
  changes?: DiscordAuditLogChange[];
  options?: unknown;
}

export interface DiscordAuditLog {
  application_commands?: unknown[];
  audit_log_entries: DiscordAuditLogEntry[];
  guild_scheduled_events?: unknown[];
  integrations?: unknown[];
  threads?: unknown[];
  users: DiscordUser[];
  webhooks?: unknown[];
}

export interface DiscordBan {
  user?: DiscordUser;
  reason?: string | null;
}

/** A member object from `GET /guilds/{id}/threads/active`, reduced to the fields we use. */
export interface DiscordThreadMember {
  id?: string;
  thread_id?: string;
  user_id?: string;
  joined_at?: string | null;
}

/** Entry of the paginated `GET /channels/{id}/messages/pins` response. */
export interface DiscordPinnedMessage {
  message: DiscordMessage;
  pinned_at: string;
}

export interface DiscordThread {
  id: string;
  guild_id?: string;
  parent_id?: string | null;
  name: string;
  type: number;
  owner_id?: string;
  thread_metadata?: DiscordThreadMetadata;
}

export interface GatewayBotInfo {
  url: string;
  shards: number;
  session_start_limit: {
    total: number;
    remaining: number;
    reset_after: number;
    max_concurrency: number;
  };
}
