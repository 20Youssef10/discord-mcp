/** Writing, elevated and destructive tools. Each one re-checks what Discord itself would enforce. */
import type { EmbedInput, PermissionName } from '@discord-mcp/contracts';
import {
  DiscordMcpError,
  PERMISSION_BITS,
  assignRole,
  banMember,
  cancelAnnouncementJob,
  createChannel,
  createRole,
  createScheduledEvent,
  createThread,
  deleteChannel,
  deleteMessage,
  deleteScheduledEvent,
  editAnnouncementJob,
  editChannel,
  editMessage,
  editRole,
  editScheduledEvent,
  formatPermissionBits,
  hasPermissions,
  kickMember,
  pinMessage,
  removeRole,
  retryAnnouncementJob,
  scheduleAnnouncement,
  sendMessage,
  timeoutMember,
  unbanMember,
  unpinMessage,
} from '@discord-mcp/contracts';
import type { DiffEntry } from '@discord-mcp/contracts';
import { checkMentions } from '@discord-mcp/policy';
import type { RecurrenceSpec } from '@discord-mcp/contracts';
import { nextOccurrence, toJobView, validateRecurrence } from '@discord-mcp/automation';
import { defineHandler } from './executor.ts';
import type { ToolContext } from './executor.ts';
import { assertBotIdentity } from './permission-preflight.ts';
import { memberRoleGuard, roleContext, assertBotAbove } from './role-guards.ts';
import { roleDiffEntry } from './challenge.ts';
import { channelDetail, channelTypeName, eventView, messageView, roleView } from './views.ts';

interface MentionInput {
  readonly content?: string;
  readonly embeds?: EmbedInput[];
  readonly allowed_mentions?: {
    readonly parse?: ('users' | 'everyone' | 'roles')[];
    readonly users?: string[];
    readonly roles?: string[];
    readonly replied_user?: boolean;
  };
}

/** Applies the mass-mention policy or throws `MASS_MENTION_DENIED`; returns what Discord may ping. */
function mentionsFor(input: MentionInput, ctx: ToolContext) {
  const verdict = checkMentions(
    {
      content: input.content,
      embeds: input.embeds,
      allowedMentions: {
        parse: input.allowed_mentions?.parse,
        users: input.allowed_mentions?.users,
        roles: input.allowed_mentions?.roles,
        repliedUser: input.allowed_mentions?.replied_user,
      },
    },
    ctx.policy.massMentionMode,
  );
  if (!verdict.ok) throw new DiscordMcpError('MASS_MENTION_DENIED', verdict.message);
  return verdict.allowedMentions;
}

async function requireChannelPermission(
  ctx: ToolContext,
  channelId: string,
  ...names: PermissionName[]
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

function permissionBits(names: readonly PermissionName[] | undefined): string | undefined {
  if (names === undefined) return undefined;
  return formatPermissionBits(names.reduce((bits, name) => bits | PERMISSION_BITS[name], 0n));
}

/** The bot may only grant permissions it holds itself. */
async function assertGrantable(
  ctx: ToolContext,
  guildId: string,
  names: readonly PermissionName[] | undefined,
) {
  if (!names) return;
  assertBotIdentity(ctx.botUserId);
  const have = await ctx.rest.getGuildMemberPermissions(guildId, ctx.botUserId);
  for (const name of names) {
    if (!hasPermissions(have, PERMISSION_BITS[name])) {
      throw new DiscordMcpError(
        'DISCORD_PERMISSION_MISSING',
        `The bot cannot grant the ${name} permission because it does not hold it itself.`,
      );
    }
  }
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof DiscordMcpError && error.code === 'NOT_FOUND';
}

async function moderationGuard(
  ctx: ToolContext,
  guildId: string,
  userId: string,
  options: { allowNonMember?: boolean } = {},
) {
  assertBotIdentity(ctx.botUserId);
  const [guild, targetPerms] = await Promise.all([
    ctx.rest.getGuild(guildId),
    ctx.rest.getGuildMemberPermissions(guildId, userId).catch((error: unknown) => {
      if (options.allowNonMember && isNotFoundError(error)) return 0n;
      throw error;
    }),
  ]);
  if (guild.owner_id === userId) {
    throw new DiscordMcpError('FORBIDDEN', 'The guild owner cannot be moderated.');
  }
  if ((targetPerms & PERMISSION_BITS.ADMINISTRATOR) !== 0n) {
    throw new DiscordMcpError(
      'FORBIDDEN',
      'Members with the Administrator permission cannot be moderated.',
    );
  }
  let member;
  try {
    member = await ctx.rest.getGuildMember(guildId, userId);
  } catch (error) {
    if (options.allowNonMember && isNotFoundError(error)) return;
    throw error;
  }
  const context = await roleContext(ctx, guildId);
  if (context.isOwner) return;
  const memberTop = (member.roles ?? []).reduce(
    (best, id) => Math.max(best, context.positions.get(id) ?? -1),
    -1,
  );
  if (memberTop >= context.botTop) {
    throw new DiscordMcpError(
      'DISCORD_PERMISSION_MISSING',
      'The member is not below the bot in the role hierarchy; Discord would reject the action.',
    );
  }
}

const EVENT_ENTITY: Record<'stage' | 'voice' | 'external', 1 | 2 | 3> = {
  stage: 1,
  voice: 2,
  external: 3,
};
const EVENT_STATUS: Record<string, 1 | 2 | 3 | 4> = {
  scheduled: 1,
  active: 2,
  completed: 3,
  cancelled: 4,
  canceled: 4,
};

export const writeHandlers = [
  defineHandler(sendMessage, async (input, ctx) => {
    const allowedMentions = mentionsFor(input, ctx);
    const message = await ctx.rest.sendMessage({
      channelId: input.channel_id,
      content: input.content,
      embeds: input.embeds,
      allowedMentions,
      replyToMessageId: input.reply_to_message_id,
    });
    await ctx.analytics.recordMessageSent(message.guild_id ?? ctx.guildId ?? '-');
    return {
      message: messageView(message, ctx.botUserId),
      mentions_parse: allowedMentions.parse ?? [],
    };
  }),

  defineHandler(editMessage, async (input, ctx) => {
    const allowedMentions = mentionsFor(input, ctx);
    const changed = [
      ...(input.content !== undefined ? ['content'] : []),
      ...(input.embeds !== undefined ? ['embeds'] : []),
    ];
    const message = await ctx.rest.editMessage(input.channel_id, input.message_id, {
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.embeds !== undefined ? { embeds: input.embeds } : {}),
      allowedMentions,
    });
    return { message: messageView(message, ctx.botUserId), changed };
  }),

  defineHandler(deleteMessage, async (input, ctx) => {
    const message = await ctx.rest.getMessage(input.channel_id, input.message_id);
    const own = Boolean(ctx.botUserId && message.author?.id === ctx.botUserId);
    if (!own) await requireChannelPermission(ctx, input.channel_id, 'MANAGE_MESSAGES');
    await ctx.rest.deleteMessage(input.channel_id, input.message_id, input.reason);
    return {
      channel_id: input.channel_id,
      message_id: input.message_id,
      deleted: true,
      author_id: message.author?.id ?? null,
    };
  }),

  defineHandler(createThread, async (input, ctx) => {
    const type: 10 | 11 | 12 = input.message_id
      ? ctx.resolvedChannel?.type === 5
        ? 10
        : 11
      : input.type === 'private'
        ? 12
        : 11;
    const thread = await ctx.rest.createThread({
      channelId: input.channel_id,
      name: input.name,
      messageId: input.message_id,
      type,
      autoArchiveDuration: input.auto_archive_minutes,
      rateLimitPerUser: input.slowmode_seconds,
    });
    const typeName = channelTypeName(thread.type);
    const threadType: 'announcement_thread' | 'public_thread' | 'private_thread' =
      typeName === 'announcement_thread'
        ? 'announcement_thread'
        : typeName === 'private_thread'
          ? 'private_thread'
          : 'public_thread';
    return {
      thread_id: thread.id,
      name: thread.name ?? input.name,
      parent_id: thread.parent_id ?? input.channel_id,
      type: threadType,
      auto_archive_minutes:
        thread.thread_metadata?.auto_archive_duration ?? input.auto_archive_minutes ?? 1440,
    };
  }),

  defineHandler(pinMessage, async (input, ctx) => {
    await requireChannelPermission(ctx, input.channel_id, 'PIN_MESSAGES');
    await ctx.rest.pinMessage(input.channel_id, input.message_id);
    return { channel_id: input.channel_id, message_id: input.message_id, pinned: true };
  }),

  defineHandler(unpinMessage, async (input, ctx) => {
    await requireChannelPermission(ctx, input.channel_id, 'PIN_MESSAGES');
    await ctx.rest.unpinMessage(input.channel_id, input.message_id);
    return { channel_id: input.channel_id, message_id: input.message_id, pinned: false };
  }),

  defineHandler(createChannel, async (input, ctx) => {
    const channel = await ctx.rest.createGuildChannel(input.guild_id, {
      name: input.name,
      type: input.type,
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
      parentId: input.parent_id,
      position: input.position,
      rateLimitPerUser: input.slowmode_seconds,
      nsfw: input.nsfw,
      userLimit: input.user_limit,
      bitrate: input.bitrate_kbps === undefined ? undefined : input.bitrate_kbps * 1000,
    });
    return { channel: channelDetail(channel) };
  }),

  defineHandler(editChannel, async (input, ctx) => {
    const changed = (
      [
        'name',
        'topic',
        'parent_id',
        'position',
        'slowmode_seconds',
        'nsfw',
        'user_limit',
        'bitrate_kbps',
        'archived',
        'locked',
      ] as const
    ).filter((key) => input[key] !== undefined);
    if (input.dry_run === true) {
      const current = ctx.resolvedChannel ?? (await ctx.rest.getChannel(input.channel_id));
      const detail = channelDetail(current);
      const changes: DiffEntry[] = [];
      for (const field of changed) {
        let before: unknown;
        if (field === 'bitrate_kbps') {
          before = current.bitrate === undefined ? undefined : Math.round(current.bitrate / 1000);
        } else if (field === 'archived') {
          before = current.thread_metadata?.archived;
        } else if (field === 'locked') {
          before = current.thread_metadata?.locked;
        } else {
          before = (detail as Record<string, unknown>)[field];
        }
        const after = (input as Record<string, unknown>)[field];
        changes.push({
          field,
          ...(before !== undefined && before !== null
            ? { before: before as string | number | boolean }
            : { before: null }),
          ...(after !== undefined && after !== null
            ? { after: after as string | number | boolean }
            : { after: null }),
        });
      }
      return { channel: detail, changed: [...changed], dry_run: true, changes };
    }
    const channel = await ctx.rest.editChannel(input.channel_id, {
      name: input.name,
      topic: input.topic,
      parentId: input.parent_id,
      position: input.position,
      rateLimitPerUser: input.slowmode_seconds,
      nsfw: input.nsfw,
      userLimit: input.user_limit,
      bitrate: input.bitrate_kbps === undefined ? undefined : input.bitrate_kbps * 1000,
      archived: input.archived,
      locked: input.locked,
    });
    return { channel: channelDetail(channel), changed: [...changed] };
  }),

  defineHandler(deleteChannel, async (input, ctx) => {
    const channel = ctx.resolvedChannel;
    await ctx.rest.deleteChannel(input.channel_id);
    return {
      channel_id: input.channel_id,
      deleted: true,
      was_name: channel?.name ?? null,
      was_type: channel ? channelTypeName(channel.type) : 'text',
    };
  }),

  defineHandler(createRole, async (input, ctx) => {
    await assertGrantable(ctx, input.guild_id, input.permissions);
    const role = await ctx.rest.createGuildRole(
      input.guild_id,
      {
        name: input.name,
        permissions: permissionBits(input.permissions),
        color: input.color,
        hoist: input.hoist,
        mentionable: input.mentionable,
      },
      input.reason,
    );
    return { role: roleView(role, input.guild_id) };
  }),

  defineHandler(editRole, async (input, ctx) => {
    await assertGrantable(ctx, input.guild_id, input.permissions);
    assertBotIdentity(ctx.botUserId);
    const context = await roleContext(ctx, input.guild_id);
    const role = context.roles.find((candidate) => candidate.id === input.role_id);
    if (!role) throw new DiscordMcpError('NOT_FOUND', 'No role with this ID exists in this guild.');
    if (role.managed || role.id === input.guild_id) {
      throw new DiscordMcpError(
        'FORBIDDEN',
        'Managed roles and the @everyone role cannot be edited.',
      );
    }
    assertBotAbove(context, context.positions.get(role.id) ?? -1, 'this role');
    const changed = (['name', 'permissions', 'color', 'hoist', 'mentionable'] as const).filter(
      (key) => input[key] !== undefined,
    );
    if (input.dry_run === true) {
      const changes: DiffEntry[] = [];
      for (const field of changed) {
        const before =
          field === 'color'
            ? role.color
            : field === 'permissions'
              ? (role.permissions ?? '0')
              : (role[field] as string | boolean | number | undefined);
        const after =
          field === 'color'
            ? input.color === null
              ? 0
              : input.color
            : field === 'permissions'
              ? permissionBits(input.permissions)
              : (input[field] as string | boolean | number | undefined);
        const entry = roleDiffEntry(field, before, after);
        if (entry) changes.push(entry);
      }
      return {
        role: roleView(role, input.guild_id),
        changed: [...changed],
        dry_run: true,
        changes,
      };
    }
    const updated = await ctx.rest.editGuildRole(
      input.guild_id,
      input.role_id,
      {
        name: input.name,
        permissions: permissionBits(input.permissions),
        color: input.color === null ? 0 : input.color,
        hoist: input.hoist,
        mentionable: input.mentionable,
      },
      input.reason,
    );
    return { role: roleView(updated, input.guild_id), changed: [...changed] };
  }),

  defineHandler(assignRole, async (input, ctx) => {
    await memberRoleGuard(ctx, input.guild_id, input.user_id, input.role_id);
    if (input.dry_run === true) {
      return {
        guild_id: input.guild_id,
        user_id: input.user_id,
        role_id: input.role_id,
        assigned: false,
        dry_run: true,
        would_assign: true,
      };
    }
    await ctx.rest.addMemberRole(input.guild_id, input.user_id, input.role_id, input.reason);
    return {
      guild_id: input.guild_id,
      user_id: input.user_id,
      role_id: input.role_id,
      assigned: true,
    };
  }),

  defineHandler(removeRole, async (input, ctx) => {
    await memberRoleGuard(ctx, input.guild_id, input.user_id, input.role_id);
    if (input.dry_run === true) {
      return {
        guild_id: input.guild_id,
        user_id: input.user_id,
        role_id: input.role_id,
        removed: false,
        dry_run: true,
        would_remove: true,
      };
    }
    await ctx.rest.removeMemberRole(input.guild_id, input.user_id, input.role_id, input.reason);
    return {
      guild_id: input.guild_id,
      user_id: input.user_id,
      role_id: input.role_id,
      removed: true,
    };
  }),

  defineHandler(timeoutMember, async (input, ctx) => {
    await moderationGuard(ctx, input.guild_id, input.user_id);
    const until = new Date(Date.parse(ctx.nowIso) + input.duration_minutes * 60_000).toISOString();
    await ctx.rest.timeoutMember(input.guild_id, input.user_id, until, input.reason);
    return { guild_id: input.guild_id, user_id: input.user_id, timed_out_until: until };
  }),

  defineHandler(kickMember, async (input, ctx) => {
    await moderationGuard(ctx, input.guild_id, input.user_id);
    await ctx.rest.kickMember(input.guild_id, input.user_id, input.reason);
    return { guild_id: input.guild_id, user_id: input.user_id, kicked: true };
  }),

  defineHandler(banMember, async (input, ctx) => {
    await moderationGuard(ctx, input.guild_id, input.user_id, { allowNonMember: true });
    await ctx.rest.banMember(input.guild_id, input.user_id, {
      deleteMessageSeconds: input.delete_message_seconds,
      reason: input.reason,
    });
    return {
      guild_id: input.guild_id,
      user_id: input.user_id,
      banned: true,
      delete_message_seconds: input.delete_message_seconds,
    };
  }),

  defineHandler(unbanMember, async (input, ctx) => {
    await ctx.rest.unbanMember(input.guild_id, input.user_id);
    return { guild_id: input.guild_id, user_id: input.user_id, unbanned: true };
  }),

  defineHandler(createScheduledEvent, async (input, ctx) => {
    const event = await ctx.rest.createScheduledEvent(input.guild_id, {
      name: input.name,
      description: input.description,
      entityType: EVENT_ENTITY[input.entity_type],
      channelId: input.channel_id,
      location: input.location,
      scheduledStartTime: input.scheduled_start_time,
      scheduledEndTime: input.scheduled_end_time,
      privacyLevel: 2,
    });
    return { event: eventView(event) };
  }),

  defineHandler(editScheduledEvent, async (input, ctx) => {
    const existing = (await ctx.rest.listScheduledEvents(input.guild_id)).find(
      (event) => event.id === input.event_id,
    );
    if (!existing)
      throw new DiscordMcpError(
        'NOT_FOUND',
        'No scheduled event with this ID exists in this guild.',
      );
    if (existing.status === 3 || existing.status === 4) {
      throw new DiscordMcpError(
        'CONFLICT',
        `A ${existing.status === 3 ? 'completed' : 'cancelled'} event cannot be edited.`,
      );
    }
    const changed = (
      [
        'name',
        'description',
        'scheduled_start_time',
        'scheduled_end_time',
        'status',
        'channel_id',
        'location',
      ] as const
    ).filter((key) => input[key] !== undefined);
    const event = await ctx.rest.editScheduledEvent(input.guild_id, input.event_id, {
      name: input.name,
      description: input.description,
      channelId: input.channel_id,
      location: input.location,
      scheduledStartTime: input.scheduled_start_time,
      scheduledEndTime: input.scheduled_end_time,
      status: input.status ? EVENT_STATUS[input.status] : undefined,
      entityType: existing.entity_type,
    });
    const sync = await ctx.automation.syncEventJobs(
      input.guild_id,
      input.event_id,
      event.status === 3 || event.status === 4 ? null : event.scheduled_start_time,
    );
    return {
      event: eventView(event),
      changed: [...changed],
      linked_jobs_cancelled: sync.cancelled,
      linked_jobs_rescheduled: sync.rescheduled,
    };
  }),

  defineHandler(deleteScheduledEvent, async (input, ctx) => {
    await ctx.rest.deleteScheduledEvent(input.guild_id, input.event_id);
    const sync = await ctx.automation.syncEventJobs(input.guild_id, input.event_id, null);
    return {
      guild_id: input.guild_id,
      event_id: input.event_id,
      deleted: true,
      linked_jobs_cancelled: sync.cancelled,
    };
  }),

  defineHandler(scheduleAnnouncement, async (input, ctx) => {
    const allowedMentions = mentionsFor(input, ctx);
    let runAt = input.run_at;
    let recurrence: RecurrenceSpec | undefined;
    let eventBinding:
      { eventId: string; offsetMinutes: number; originalStartTime: string } | undefined;

    if (input.recurrence) {
      recurrence = {
        kind: input.recurrence.kind,
        timezone: input.recurrence.timezone,
        ...(input.recurrence.expression ? { expression: input.recurrence.expression } : {}),
        ...(input.recurrence.interval_hours !== undefined
          ? { intervalHours: input.recurrence.interval_hours }
          : {}),
        ...(input.recurrence.max_runs !== undefined ? { maxRuns: input.recurrence.max_runs } : {}),
        ...(input.recurrence.ends_at ? { endsAt: input.recurrence.ends_at } : {}),
      };
      validateRecurrence(recurrence, Date.parse(ctx.nowIso));
      const first = nextOccurrence(recurrence, ctx.nowIso, 0);
      if (!first) {
        throw new DiscordMcpError('VALIDATION_FAILED', 'This recurrence has no future occurrence.');
      }
      runAt = first;
    } else if (input.event_id) {
      const event = await ctx.rest.getScheduledEvent(input.guild_id, input.event_id);
      if (event.status === 3 || event.status === 4) {
        throw new DiscordMcpError(
          'CONFLICT',
          'Reminders cannot be bound to a completed or cancelled event.',
        );
      }
      const offsetMinutes = input.offset_minutes ?? 0;
      const startMs = Date.parse(event.scheduled_start_time);
      if (!Number.isFinite(startMs)) {
        throw new DiscordMcpError('VALIDATION_FAILED', 'The event has an invalid start time.');
      }
      runAt = new Date(startMs + offsetMinutes * 60_000).toISOString();
      eventBinding = {
        eventId: event.id,
        offsetMinutes,
        originalStartTime: event.scheduled_start_time,
      };
    }
    if (!runAt) {
      throw new DiscordMcpError('VALIDATION_FAILED', 'Pass run_at, recurrence or event_id.');
    }
    const { job, created } = await ctx.automation.schedule({
      guildId: input.guild_id,
      channelId: input.channel_id,
      createdBy: ctx.principal.id,
      createdByKind: ctx.principal.kind,
      createdByScopes: ctx.principal.scopes,
      runAt,
      payload: { content: input.content ?? '', embeds: input.embeds ?? [], allowedMentions },
      idempotencyKey: input.idempotency_key,
      ...(recurrence ? { recurrence } : {}),
      ...(eventBinding ? { eventBinding } : {}),
    });
    if (created) await ctx.analytics.recordJob(input.guild_id, 'scheduled');
    return { job: toJobView(job), created };
  }),

  defineHandler(cancelAnnouncementJob, async (input, ctx) => {
    const existing = await ctx.automation.get(input.job_id);
    if (existing.guildId !== input.guild_id) {
      throw new DiscordMcpError(
        'NOT_FOUND',
        'No announcement job with this ID exists in this guild.',
      );
    }
    const job = await ctx.automation.cancel(
      input.job_id,
      ctx.principal.id,
      ctx.principal.scopes.includes('*') && ctx.principal.kind !== 'oidc',
    );
    await ctx.analytics.recordJob(input.guild_id, 'cancelled');
    return { job: toJobView(job) };
  }),

  defineHandler(editAnnouncementJob, async (input, ctx) => {
    const existing = await ctx.automation.get(input.job_id);
    if (existing.guildId !== input.guild_id) {
      throw new DiscordMcpError(
        'NOT_FOUND',
        'No announcement job with this ID exists in this guild.',
      );
    }
    const mergedContent = input.content ?? existing.payload.content;
    const mergedEmbeds = input.embeds ?? existing.payload.embeds;
    const effectiveAllowedMentions =
      input.allowed_mentions !== undefined
        ? mentionsFor(
            {
              content: mergedContent,
              embeds: mergedEmbeds,
              allowed_mentions: input.allowed_mentions,
            },
            ctx,
          )
        : existing.payload.allowedMentions;
    // The merged announcement (new text plus stored mention settings) must pass the mass-mention
    // policy exactly like a fresh schedule would.
    const verdict = checkMentions(
      {
        content: mergedContent,
        embeds: mergedEmbeds,
        allowedMentions: effectiveAllowedMentions,
      },
      ctx.policy.massMentionMode,
    );
    if (!verdict.ok) throw new DiscordMcpError('MASS_MENTION_DENIED', verdict.message);
    const { job, changed } = await ctx.automation.editJob(
      input.job_id,
      {
        principalId: ctx.principal.id,
        isWildcardCaller: ctx.principal.scopes.includes('*') && ctx.principal.kind !== 'oidc',
      },
      {
        ...(input.channel_id !== undefined ? { channelId: input.channel_id } : {}),
        ...(input.run_at !== undefined ? { runAt: input.run_at } : {}),
        ...(input.recurrence !== undefined
          ? {
              recurrence:
                input.recurrence === null
                  ? null
                  : ({
                      kind: input.recurrence.kind,
                      timezone: input.recurrence.timezone,
                      ...(input.recurrence.expression
                        ? { expression: input.recurrence.expression }
                        : {}),
                      ...(input.recurrence.interval_hours !== undefined
                        ? { intervalHours: input.recurrence.interval_hours }
                        : {}),
                      ...(input.recurrence.max_runs !== undefined
                        ? { maxRuns: input.recurrence.max_runs }
                        : {}),
                      ...(input.recurrence.ends_at ? { endsAt: input.recurrence.ends_at } : {}),
                    } satisfies RecurrenceSpec),
            }
          : {}),
        payload: {
          content: mergedContent,
          embeds: mergedEmbeds,
          allowedMentions: verdict.allowedMentions,
        },
      },
    );
    return { job: toJobView(job), changed };
  }),

  defineHandler(retryAnnouncementJob, async (input, ctx) => {
    const existing = await ctx.automation.get(input.job_id);
    if (existing.guildId !== input.guild_id) {
      throw new DiscordMcpError(
        'NOT_FOUND',
        'No announcement job with this ID exists in this guild.',
      );
    }
    const job = await ctx.automation.retryJob(
      input.job_id,
      {
        principalId: ctx.principal.id,
        isWildcardCaller: ctx.principal.scopes.includes('*') && ctx.principal.kind !== 'oidc',
      },
      input.run_at,
    );
    return { job: toJobView(job) };
  }),
];
