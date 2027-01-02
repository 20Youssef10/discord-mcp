/** Operating profiles. A profile is an upper bound on what the deployment allows. */
export const PROFILES = ['read_only', 'community_ops', 'admin'] as const;
export type Profile = (typeof PROFILES)[number];
export const PROFILE_RANK: Readonly<Record<Profile, number>> = {
  read_only: 0,
  community_ops: 1,
  admin: 2,
};

/** Risk tiers. `elevated` and `destructive` always need a confirmation token. */
export type RiskLevel = 'read' | 'write' | 'elevated' | 'destructive';

/**
 * MCP scopes. They are separate from Discord permissions: a scope lets a caller use a tool, it
 * never makes the bot more powerful in Discord. There is deliberately no catch-all scope name in
 * this list; `*` is only accepted as the local (stdio) operator default and in static token files.
 */
export const MCP_SCOPES = [
  'discord.guilds.read',
  'discord.channels.read',
  'discord.channels.write',
  'discord.messages.read',
  'discord.messages.write',
  'discord.members.read',
  'discord.members.write',
  'discord.roles.read',
  'discord.roles.write',
  'discord.audit.read',
  'discord.automod.read',
  'discord.automod.write',
  'discord.moderation.read',
  'discord.moderation.timeout',
  'discord.moderation.kick',
  'discord.moderation.ban',
  'discord.events.write',
  'discord.analytics.read',
  'discord.automation.read',
  'discord.automation.write',
  'discord.invites.read',
  'discord.invites.write',
  'discord.webhooks.read',
  'discord.webhooks.write',
  'discord.account.read',
  'discord.account.write',
  'discord.dm.read',
  'discord.dm.write',
] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/** Operator switches that gate individual tools. */
export type FeatureFlag =
  'messageContent' | 'guildMembers' | 'moderation' | 'directMessages' | 'webhooks';

/** The identity of whoever is calling the MCP server (never the bot). */
export interface Principal {
  /** Stable id, namespaced by identity kind, e.g. `local:operator`, `oidc:user-123`. */
  readonly id: string;
  readonly kind: 'local' | 'static' | 'oidc';
  /** Scopes granted by the credential. May contain `*` for the local operator. */
  readonly scopes: readonly string[];
  readonly displayName?: string;
}

export type ToolDecision = 'allowed' | 'denied' | 'approval_required';
export type ToolResult = 'success' | 'failed' | 'rejected';

/** Tool names, in one place, so the catalog and the handlers cannot drift apart. */
export const TOOL_NAMES = [
  'discord_add_reaction',
  'discord_assign_role',
  'discord_ban_member',
  'discord_bulk_delete_messages',
  'discord_cancel_announcement_job',
  'discord_create_automod_rule',
  'discord_create_channel',
  'discord_create_dm',
  'discord_create_forum_post',
  'discord_create_invite',
  'discord_create_poll',
  'discord_create_role',
  'discord_create_scheduled_event',
  'discord_create_thread',
  'discord_create_webhook',
  'discord_crosspost_message',
  'discord_delete_automod_rule',
  'discord_delete_channel',
  'discord_delete_channel_permission',
  'discord_delete_invite',
  'discord_delete_message',
  'discord_delete_role',
  'discord_delete_scheduled_event',
  'discord_delete_webhook',
  'discord_edit_announcement_job',
  'discord_edit_automod_rule',
  'discord_edit_channel',
  'discord_edit_channel_permissions',
  'discord_edit_member',
  'discord_edit_message',
  'discord_edit_role',
  'discord_edit_scheduled_event',
  'discord_end_poll',
  'discord_follow_announcement_channel',
  'discord_get_activity_summary',
  'discord_get_audit_log',
  'discord_get_ban',
  'discord_get_channel',
  'discord_get_current_user',
  'discord_get_growth_summary',
  'discord_get_guild',
  'discord_get_guild_metrics',
  'discord_get_guild_overview',
  'discord_get_member',
  'discord_get_message',
  'discord_get_message_context',
  'discord_get_poll_voters',
  'discord_get_role',
  'discord_get_user',
  'discord_kick_member',
  'discord_leave_guild',
  'discord_list_active_threads',
  'discord_list_announcement_jobs',
  'discord_list_archived_threads',
  'discord_list_automod_rules',
  'discord_list_bans',
  'discord_list_channels',
  'discord_list_dm_channels',
  'discord_list_emojis',
  'discord_list_guilds',
  'discord_list_invites',
  'discord_list_members',
  'discord_list_messages',
  'discord_list_pinned_messages',
  'discord_list_reactions',
  'discord_list_roles',
  'discord_list_scheduled_event_users',
  'discord_list_scheduled_events',
  'discord_list_stickers',
  'discord_list_webhooks',
  'discord_pin_message',
  'discord_prune_members',
  'discord_prune_preview',
  'discord_query_mcp_audit',
  'discord_remove_reaction',
  'discord_remove_role',
  'discord_retry_announcement_job',
  'discord_run_playbook',
  'discord_schedule_announcement',
  'discord_search_channel_history',
  'discord_send_dm_message',
  'discord_send_message',
  'discord_timeout_member',
  'discord_unban_member',
  'discord_unpin_message',
  'discord_update_thread',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
