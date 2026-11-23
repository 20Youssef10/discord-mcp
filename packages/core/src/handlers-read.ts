/** Read-only tools. Everything they return is copied from Discord as plain data. */
import { auditActionName } from '@discord-mcp/contracts';
import {
  DiscordMcpError,
  getActivitySummary,
  getAuditLog,
  getChannel,
  getGuild,
  getGuildMetrics,
  getGrowthSummary,
  getMember,
  getMessage,
  getRole,
  listAnnouncementJobs,
  listChannels,
  listGuilds,
  listMembers,
  listMessages,
  listRoles,
  listScheduledEvents,
} from '@discord-mcp/contracts';
import { toJobView } from '@discord-mcp/automation';
import { defineHandler } from './executor.ts';
import {
  changeView,
  channelDetail,
  channelSummary,
  channelTypeName,
  eventView,
  guildDetail,
  guildSummary,
  memberView,
  messageView,
  roleView,
  snowflakeToIso,
  userRef,
} from './views.ts';

export const readHandlers = [
  defineHandler(listGuilds, async (input, ctx) => {
    const guilds = await ctx.rest.listBotGuilds({
      limit: input.limit,
      before: input.before,
      after: input.after,
      withCounts: true,
    });
    const allowed = ctx.policy.enforceGuildAllowlist
      ? await ctx.policy.resolveAllowedGuilds()
      : null;
    const visible = guilds
      .filter((guild) => !allowed || allowed.has(guild.id))
      .slice(0, input.limit);
    return {
      guilds: visible.map(guildSummary),
      total_returned: visible.length,
      allowlist_active: Boolean(allowed),
      allowlist_size: allowed?.size ?? 0,
    };
  }),

  defineHandler(getGuild, async (input, ctx) => ({
    guild: guildDetail(await ctx.rest.getGuild(input.guild_id, { withCounts: true })),
  })),

  defineHandler(getGuildMetrics, async (input, ctx) => {
    const guild = await ctx.rest.getGuild(input.guild_id, {
      withCounts: input.include_approximate_counts,
    });
    const channels = await ctx.rest.listGuildChannels(input.guild_id);
    const channelCounts: Record<string, number> = {};
    for (const channel of channels) {
      const type = channelTypeName(channel.type);
      channelCounts[type] = (channelCounts[type] ?? 0) + 1;
    }
    return {
      guild_id: guild.id,
      captured_at: ctx.nowIso,
      ...(guild.approximate_member_count !== undefined
        ? { approximate_member_count: guild.approximate_member_count }
        : {}),
      ...(guild.approximate_presence_count !== undefined
        ? { approximate_presence_count: guild.approximate_presence_count }
        : {}),
      role_count: guild.roles?.length ?? 0,
      channel_counts: channelCounts,
    };
  }),

  defineHandler(getAuditLog, async (input, ctx) => {
    const log = await ctx.rest.getAuditLog(input.guild_id, {
      limit: input.limit,
      userId: input.user_id,
      actionType: input.action_type,
      before: input.before,
    });
    const entries = log.audit_log_entries ?? [];
    return {
      guild_id: input.guild_id,
      entries: entries.map((entry) => {
        const name = auditActionName(entry.action_type);
        return {
          id: entry.id,
          action_type: entry.action_type,
          ...(name ? { action_name: name } : {}),
          user_id: entry.user_id ?? null,
          target_id: entry.target_id ?? null,
          reason: entry.reason ?? null,
          changes: (entry.changes ?? []).map(changeView),
          created_at: snowflakeToIso(entry.id),
        };
      }),
      users: (log.users ?? []).map(userRef),
      returned: entries.length,
      has_more: entries.length >= input.limit,
    };
  }),

  defineHandler(listChannels, async (input, ctx) => {
    const channels = await ctx.rest.listGuildChannels(input.guild_id);
    const visible = channels
      .filter((channel) => ctx.isChannelAllowed(channel.id))
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.id.localeCompare(b.id));
    return {
      guild_id: input.guild_id,
      channels: visible.map(channelSummary),
      total_returned: visible.length,
    };
  }),

  defineHandler(getChannel, async (input, ctx) => ({
    channel: channelDetail(ctx.resolvedChannel ?? (await ctx.rest.getChannel(input.channel_id))),
  })),

  defineHandler(listMessages, async (input, ctx) => {
    const messages = await ctx.rest.listMessages(input.channel_id, {
      limit: input.limit,
      before: input.before,
      after: input.after,
      around: input.around,
    });
    const views = messages.map((message) => messageView(message, ctx.botUserId));
    return {
      channel_id: input.channel_id,
      guild_id: ctx.guildId ?? '',
      messages: views,
      count: views.length,
      content_withheld: views.some((view) => !view.from_this_bot && view.content.length === 0),
    };
  }),

  defineHandler(getMessage, async (input, ctx) => ({
    message: messageView(
      await ctx.rest.getMessage(input.channel_id, input.message_id),
      ctx.botUserId,
    ),
  })),

  defineHandler(getMember, async (input, ctx) => ({
    member: memberView(await ctx.rest.getGuildMember(input.guild_id, input.user_id)),
  })),

  defineHandler(listMembers, async (input, ctx) => {
    const members = await ctx.rest.listGuildMembers(input.guild_id, {
      limit: input.limit,
      after: input.after,
    });
    const last = members[members.length - 1]?.user?.id;
    return {
      guild_id: input.guild_id,
      members: members.map(memberView),
      count: members.length,
      ...(last ? { next_after: last } : {}),
      has_more: members.length >= input.limit,
    };
  }),

  defineHandler(listRoles, async (input, ctx) => {
    const roles = await ctx.rest.listGuildRoles(input.guild_id);
    const sorted = [...roles].sort((a, b) => (b.position ?? 0) - (a.position ?? 0));
    return {
      guild_id: input.guild_id,
      roles: sorted.map((role) => roleView(role, input.guild_id)),
      total_returned: sorted.length,
    };
  }),

  defineHandler(getRole, async (input, ctx) => {
    const roles = await ctx.rest.listGuildRoles(input.guild_id);
    const role = roles.find((candidate) => candidate.id === input.role_id);
    if (!role) throw new DiscordMcpError('NOT_FOUND', 'No role with this ID exists in this guild.');
    return { role: roleView(role, input.guild_id) };
  }),

  defineHandler(listScheduledEvents, async (input, ctx) => {
    const events = await ctx.rest.listScheduledEvents(input.guild_id, {
      withUserCount: input.with_user_count,
    });
    return { guild_id: input.guild_id, events: events.map(eventView), count: events.length };
  }),

  defineHandler(getActivitySummary, async (input, ctx) =>
    ctx.analytics.activitySummary({
      guildId: input.guild_id,
      from: input.from,
      to: input.to,
      granularity: input.granularity,
      metrics: input.metrics,
    }),
  ),

  defineHandler(getGrowthSummary, async (input, ctx) =>
    ctx.analytics.growthSummary({
      guildId: input.guild_id,
      days: input.days,
      compareToPrevious: input.compare_to_previous,
    }),
  ),

  defineHandler(listAnnouncementJobs, async (input, ctx) => {
    const jobs = await ctx.automation.list({
      guildId: input.guild_id,
      status: input.status,
      limit: input.limit,
    });
    return { guild_id: input.guild_id, jobs: jobs.map(toJobView), count: jobs.length };
  }),
];
