/**
 * v0.2.0 milestone regression coverage: the ten new tools, dry-run previews, enriched
 * confirmation challenges, the two new resources, and the npm/registry packaging metadata.
 * See docs/discord_mcp_v0.2.0_implementation_plan.md.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DiscordMcpError } from '@discord-mcp/contracts';
import { CATALOG_TOOL_NAMES, getToolSpec, MCP_SCOPES } from '@discord-mcp/contracts';
import type { DiscordChannel } from '@discord-mcp/contracts';
import { DiscordRestClient } from '@discord-mcp/discord-rest';
import { CHANNEL, GUILD, harness } from './harness.ts';
import type { Envelope } from './harness.ts';

const run = async (
  h: ReturnType<typeof harness>,
  tool: string,
  args: Record<string, unknown>,
): Promise<Envelope> => {
  const result = await h.executor.execute(h.principal, tool, args);
  return result.envelope as Envelope;
};

const snowflakeFor = (iso: string): string =>
  ((BigInt(Date.parse(iso)) - 1_420_070_400_000n) << 22n).toString();

const textChannel = (id: string, overrides: Partial<DiscordChannel> = {}): DiscordChannel =>
  ({
    id,
    name: `channel-${id}`,
    type: 0,
    guild_id: GUILD,
    position: 0,
    topic: null,
    ...overrides,
  }) as DiscordChannel;

// ---------------------------------------------------------------------------
// Catalog integrity for the ten new tools
// ---------------------------------------------------------------------------

const NEW_TOOLS = [
  'discord_get_guild_overview',
  'discord_list_bans',
  'discord_get_ban',
  'discord_prune_preview',
  'discord_list_active_threads',
  'discord_list_pinned_messages',
  'discord_unpin_message',
  'discord_edit_announcement_job',
  'discord_retry_announcement_job',
  'discord_query_mcp_audit',
] as const;

describe('v0.2.0 catalog', () => {
  it('registers all ten new tools with valid scopes', () => {
    expect(CATALOG_TOOL_NAMES.length).toBeGreaterThanOrEqual(60);
    for (const name of NEW_TOOLS) {
      expect(CATALOG_TOOL_NAMES).toContain(name);
      const spec = getToolSpec(name);
      expect(spec, name).toBeTruthy();
      for (const scope of spec!.scopes) expect(MCP_SCOPES).toContain(scope);
    }
  });

  it('keeps the moderation reads at admin behind the moderation flag and the new scope', () => {
    expect(MCP_SCOPES).toContain('discord.moderation.read');
    for (const name of ['discord_list_bans', 'discord_get_ban', 'discord_prune_preview']) {
      const spec = getToolSpec(name);
      expect(spec?.minProfile).toBe('admin');
      expect(spec?.featureFlag).toBe('moderation');
      expect(spec?.scopes).toContain('discord.moderation.read');
      expect(spec?.annotations.readOnlyHint).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Guild overview
// ---------------------------------------------------------------------------

describe('discord_get_guild_overview', () => {
  it('composes guild, channel, event and 7-day activity data in one call', async () => {
    const h = harness({
      rest: {
        listScheduledEvents: async () =>
          [
            {
              id: '11',
              guild_id: GUILD,
              name: 'active soon',
              description: null,
              scheduled_start_time: '2026-11-24T12:00:00.000Z',
              scheduled_end_time: null,
              privacy_level: 2,
              status: 1,
              entity_type: 2,
              entity_metadata: null,
            },
            {
              id: '12',
              guild_id: GUILD,
              name: 'completed',
              description: null,
              scheduled_start_time: '2026-11-20T12:00:00.000Z',
              scheduled_end_time: null,
              privacy_level: 2,
              status: 3,
              entity_type: 2,
              entity_metadata: null,
            },
          ] as never,
        listGuildChannels: async () => [textChannel(CHANNEL), textChannel('5', { type: 4 })],
      },
    });
    const envelope = await run(h, 'discord_get_guild_overview', { guild_id: GUILD });
    expect(envelope.ok).toBe(true);
    const data = envelope.data as {
      guild: { id: string; role_count: number };
      channel_counts: Record<string, number>;
      channel_count: number;
      upcoming_events: { id: string }[];
      upcoming_event_count: number;
      activity: { tool_calls: number; from: string; to: string };
      captured_at: string;
    };
    expect(data.guild.id).toBe(GUILD);
    expect(data.channel_counts).toEqual({ text: 1, category: 1 });
    expect(data.channel_count).toBe(2);
    expect(data.upcoming_events.map((event) => event.id)).toEqual(['11']);
    expect(data.upcoming_event_count).toBe(1);
    expect(data.activity.from).toBe('2026-11-17');
    expect(data.activity.to).toBe('2026-11-23');
    expect(data.captured_at).toBe('2026-11-23T12:00:00.000Z');
  });

  it('is denied outside the allowlist and needs both guild and channel scopes', async () => {
    const h = harness({ allowedGuilds: ['999'] });
    const envelope = await run(h, 'discord_get_guild_overview', { guild_id: GUILD });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('GUILD_NOT_ALLOWED');

    const h2 = harness();
    const denied = await h2.executor.execute(
      { id: 'static:x', kind: 'static', scopes: ['discord.guilds.read'] },
      'discord_get_guild_overview',
      { guild_id: GUILD },
    );
    expect(denied.envelope.error?.code).toBe('SCOPE_MISSING');
    await h2.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Bans and prune preview
// ---------------------------------------------------------------------------

describe('ban reads and prune preview', () => {
  it('lists bans with reasons and pagination', async () => {
    const listGuildBans = vi.fn(async () => [
      { user: { id: '7', username: 'a', global_name: null }, reason: 'raid' },
      { user: { id: '8', username: 'b', global_name: 'Bee' }, reason: null },
    ]);
    const h = harness({ profile: 'admin', moderation: true, rest: { listGuildBans } });
    const envelope = await run(h, 'discord_list_bans', { guild_id: GUILD, limit: 2 });
    expect(envelope.ok).toBe(true);
    expect(listGuildBans).toHaveBeenCalledWith(GUILD, {
      limit: 2,
      before: undefined,
      after: undefined,
    });
    const data = envelope.data as {
      bans: { user_id: string; reason: string | null }[];
      count: number;
      has_more: boolean;
    };
    expect(data.bans).toEqual([
      { user_id: '7', username: 'a', display_name: null, reason: 'raid' },
      { user_id: '8', username: 'b', display_name: 'Bee', reason: null },
    ]);
    expect(data.count).toBe(2);
    expect(data.has_more).toBe(true);
  });

  it('returns one ban and NOT_FOUND for an unbanned user', async () => {
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: {
        getGuildBan: vi
          .fn()
          .mockResolvedValueOnce({
            user: { id: '7', username: 'a', global_name: null },
            reason: 'spam',
          })
          .mockRejectedValueOnce(new DiscordMcpError('NOT_FOUND', 'no ban')),
      },
    });
    const found = await run(h, 'discord_get_ban', { guild_id: GUILD, user_id: '7' });
    expect(found.ok).toBe(true);
    expect(found.data).toMatchObject({ user_id: '7', reason: 'spam' });
    const missing = await run(h, 'discord_get_ban', { guild_id: GUILD, user_id: '9' });
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('NOT_FOUND');
  });

  it('previews a prune without kicking anyone', async () => {
    const countGuildPrune = vi.fn(async () => ({ pruned: 12 }));
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: { countGuildPrune },
    });
    const envelope = await run(h, 'discord_prune_preview', { guild_id: GUILD, days: 14 });
    expect(envelope.ok).toBe(true);
    expect(countGuildPrune).toHaveBeenCalledWith(GUILD, { days: 14, includeRoles: undefined });
    expect(envelope.data).toEqual({
      guild_id: GUILD,
      days: 14,
      estimated_pruned: 12,
      include_roles: [],
    });
  });

  it('hides the moderation reads without the admin profile or the moderation flag', async () => {
    const h = harness({ profile: 'community_ops', moderation: true });
    const denied = await run(h, 'discord_list_bans', { guild_id: GUILD });
    expect(denied.error?.code).toBe('TOOL_DISABLED');

    const h2 = harness({ profile: 'admin' });
    const disabled = await run(h2, 'discord_list_bans', { guild_id: GUILD });
    expect(disabled.error?.code).toBe('FEATURE_DISABLED');
    await h2.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Threads and pins
// ---------------------------------------------------------------------------

describe('threads and pins', () => {
  it('lists active threads filtered by the channel allowlist', async () => {
    const listActiveGuildThreads = vi.fn(async () => ({
      threads: [
        textChannel('30', { type: 11, name: 'thread-a' }),
        textChannel('31', { type: 12, name: 'thread-b' }),
      ],
      members: [{ user_id: '99', thread_id: '30' }],
    }));
    const h = harness({
      rest: { listActiveGuildThreads },
      allowedChannels: [CHANNEL, '30'],
    });
    const envelope = await run(h, 'discord_list_active_threads', { guild_id: GUILD });
    expect(envelope.ok).toBe(true);
    expect(listActiveGuildThreads).toHaveBeenCalledWith(GUILD);
    const data = envelope.data as { threads: { id: string; archived?: boolean }[]; count: number };
    expect(data.threads.map((thread) => thread.id)).toEqual(['30']);
    expect(data.count).toBe(1);
  });

  it('lists pinned messages with pinned_at and has_more', async () => {
    const listPinnedMessages = vi.fn(async () => ({
      items: [
        {
          message: {
            id: '50',
            channel_id: CHANNEL,
            guild_id: GUILD,
            author: { id: '9', username: 'u', global_name: null },
            content: 'pinned note',
            timestamp: '2026-11-23T10:00:00.000Z',
            edited_timestamp: null,
            pinned: true,
            attachments: [],
            embeds: [],
          },
          pinned_at: '2026-11-23T11:00:00.000Z',
        },
      ],
      hasMore: true,
    }));
    const h = harness({ rest: { listPinnedMessages } });
    const envelope = await run(h, 'discord_list_pinned_messages', { channel_id: CHANNEL });
    expect(envelope.ok).toBe(true);
    expect(listPinnedMessages).toHaveBeenCalledWith(CHANNEL, { limit: 50, before: undefined });
    const data = envelope.data as {
      messages: { id: string; pinned_at: string }[];
      has_more: boolean;
    };
    expect(data.messages[0]).toMatchObject({ id: '50', pinned_at: '2026-11-23T11:00:00.000Z' });
    expect(data.has_more).toBe(true);
  });

  it('unpins a message only with PIN_MESSAGES', async () => {
    const unpinMessage = vi.fn(async () => undefined);
    const h = harness({ rest: { unpinMessage } });
    const ok = await run(h, 'discord_unpin_message', { channel_id: CHANNEL, message_id: '50' });
    expect(ok.ok).toBe(true);
    expect(ok.data).toEqual({ channel_id: CHANNEL, message_id: '50', pinned: false });
    expect(unpinMessage).toHaveBeenCalledOnce();

    const restricted = harness({
      rest: {
        unpinMessage,
        getChannelMemberPermissions: async () => (1n << 10n) | (1n << 16n), // VIEW + history only
      },
    });
    const denied = await run(restricted, 'discord_unpin_message', {
      channel_id: CHANNEL,
      message_id: '50',
    });
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('DISCORD_PERMISSION_MISSING');
    await restricted.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Announcement job lifecycle
// ---------------------------------------------------------------------------

describe('announcement job edit and retry', () => {
  const scheduleOne = async (h: ReturnType<typeof harness>): Promise<string> => {
    const envelope = await run(h, 'discord_schedule_announcement', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      run_at: h.clock.isoAfter(3600),
      content: 'hello',
      idempotency_key: 'edit-me-1',
    });
    expect(envelope.ok).toBe(true);
    return (envelope.data as { job: { job_id: string } }).job.job_id;
  };

  it('edits content and run time of a pending job without recreating it', async () => {
    const h = harness();
    const jobId = await scheduleOne(h);
    const envelope = await run(h, 'discord_edit_announcement_job', {
      guild_id: GUILD,
      job_id: jobId,
      content: 'edited text',
      run_at: h.clock.isoAfter(7200),
    });
    expect(envelope.ok).toBe(true);
    const data = envelope.data as {
      job: { content_preview: string; run_at: string; status: string };
      changed: string[];
    };
    expect(data.job.content_preview).toBe('edited text');
    expect(data.job.run_at).toBe(h.clock.isoAfter(7200));
    expect(data.job.status).toBe('pending');
    expect(data.changed).toEqual(['content', 'run_at']);
    const stored = await h.storage.automationJobs.get(jobId);
    expect(stored?.payload.allowedMentions).toMatchObject({ parse: ['users'] });
  });

  it('rejects edits to non-pending jobs and bad run times', async () => {
    const h = harness();
    const jobId = await scheduleOne(h);
    await h.storage.automationJobs.update({
      ...(await h.storage.automationJobs.get(jobId))!,
      status: 'succeeded',
    });
    const gone = await run(h, 'discord_edit_announcement_job', {
      guild_id: GUILD,
      job_id: jobId,
      content: 'nope',
    });
    expect(gone.ok).toBe(false);
    expect(gone.error?.code).toBe('JOB_NOT_EDITABLE');

    const h2 = harness();
    const other = await scheduleOne(h2);
    const past = await run(h2, 'discord_edit_announcement_job', {
      guild_id: GUILD,
      job_id: other,
      run_at: '2026-11-23T00:00:00Z',
    });
    expect(past.ok).toBe(false);
    expect(past.error?.code).toBe('VALIDATION_FAILED');
    await h2.storage.close();
  });

  it('only the creator (or wildcard) may edit a job', async () => {
    const h = harness();
    const jobId = await scheduleOne(h);
    const outsider = await h.executor.execute(
      { id: 'static:other', kind: 'static', scopes: ['discord.automation.write'] },
      'discord_edit_announcement_job',
      { guild_id: GUILD, job_id: jobId, content: 'hijack' },
    );
    expect(outsider.envelope.error?.code).toBe('FORBIDDEN');
    await h.storage.close();
  });

  it('requeues a failed job and resets the attempt counter', async () => {
    const h = harness();
    const jobId = await scheduleOne(h);
    const job = (await h.storage.automationJobs.get(jobId))!;
    await h.storage.automationJobs.update({
      ...job,
      status: 'failed',
      attemptCount: 3,
      lastErrorCode: 'DISCORD_PERMISSION_MISSING',
    });
    const envelope = await run(h, 'discord_retry_announcement_job', {
      guild_id: GUILD,
      job_id: jobId,
    });
    expect(envelope.ok).toBe(true);
    const data = envelope.data as {
      job: { status: string; attempt_count: number; last_error_code: string | null };
    };
    expect(data.job.status).toBe('pending');
    expect(data.job.attempt_count).toBe(0);
    expect(data.job.last_error_code).toBe('DISCORD_PERMISSION_MISSING');
    expect(Date.parse(data.job.run_at)).toBeGreaterThan(Date.parse(h.clock.nowIso()));
  });

  it('refuses to retry jobs that are not failed', async () => {
    const h = harness();
    const jobId = await scheduleOne(h);
    const envelope = await run(h, 'discord_retry_announcement_job', {
      guild_id: GUILD,
      job_id: jobId,
    });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('JOB_NOT_RETRYABLE');
  });
});

// ---------------------------------------------------------------------------
// MCP audit query
// ---------------------------------------------------------------------------

describe('discord_query_mcp_audit', () => {
  it('returns structural events for the guild with filters applied', async () => {
    const h = harness({ profile: 'admin' });
    await run(h, 'discord_get_guild', { guild_id: GUILD });
    await run(h, 'discord_get_channel', { channel_id: CHANNEL });

    const envelope = await run(h, 'discord_query_mcp_audit', {
      tool_name: 'discord_get_channel',
      limit: 10,
    });
    expect(envelope.ok).toBe(true);
    const data = envelope.data as {
      events: { tool_name: string; decision: string; metadata: Record<string, unknown> }[];
      count: number;
      filter: Record<string, unknown>;
    };
    expect(data.count).toBe(1);
    expect(data.events[0]?.tool_name).toBe('discord_get_channel');
    expect(data.events[0]?.decision).toBe('allowed');
    expect(data.filter).toMatchObject({ toolName: 'discord_get_channel', limit: 10 });
    const auditRow = JSON.stringify(data.events[0]);
    expect(auditRow).not.toContain('"content"');
  });

  it('is admin-only and honours the since filter', async () => {
    const h = harness();
    const denied = await run(h, 'discord_query_mcp_audit', {});
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('TOOL_DISABLED');

    const h2 = harness({ profile: 'admin' });
    await run(h2, 'discord_get_guild', { guild_id: GUILD });
    const before = h2.clock.nowIso();
    h2.clock.advance(1000);
    const after = h2.clock.nowIso();
    await run(h2, 'discord_get_channel', { channel_id: CHANNEL });

    const filtered = await run(h2, 'discord_query_mcp_audit', { since: after, limit: 10 });
    const data = filtered.data as { events: { tool_name: string }[] };
    // The query's own audit row is written after the handler ran, so it cannot see itself.
    expect(data.events.map((event) => event.tool_name)).toEqual(['discord_get_channel']);
    expect(before).toBeTruthy();
    await h2.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Dry runs
// ---------------------------------------------------------------------------

describe('dry_run previews', () => {
  it('previews edit_channel without touching Discord and without a confirmation token', async () => {
    const editChannel = vi.fn();
    const h = harness({ rest: { editChannel } });
    const envelope = await run(h, 'discord_edit_channel', {
      channel_id: CHANNEL,
      name: 'renamed',
      slowmode_seconds: 10,
      dry_run: true,
    });
    expect(envelope.ok).toBe(true);
    expect(editChannel).not.toHaveBeenCalled();
    const data = envelope.data as {
      dry_run: boolean;
      changed: string[];
      changes: { field: string; before: unknown; after: unknown }[];
    };
    expect(data.dry_run).toBe(true);
    expect(data.changed).toEqual(['name', 'slowmode_seconds']);
    expect(data.changes).toEqual([
      { field: 'name', before: 'general', after: 'renamed' },
      { field: 'slowmode_seconds', before: 0, after: 10 },
    ]);
  });

  it('previews edit_role with decoded permission names and never calls Discord', async () => {
    const editGuildRole = vi.fn();
    const h = harness({
      profile: 'admin',
      rest: {
        editGuildRole,
        listGuildRoles: async () => [
          {
            id: '55',
            name: 'mods',
            color: 0,
            position: 5,
            permissions: '1024', // VIEW_CHANNEL
            managed: false,
            mentionable: false,
            hoist: false,
          },
          {
            id: '100',
            name: 'bot-top',
            color: 0,
            position: 10,
            permissions: '0',
            managed: false,
            mentionable: false,
            hoist: false,
          },
        ],
        getGuildMemberPermissions: async () => (1n << 28n) | (1n << 10n) | (1n << 11n),
        getGuildMember: async () => ({ roles: ['100'], user: { id: '99', username: 'bot' } }),
      },
    });
    const envelope = await run(h, 'discord_edit_role', {
      guild_id: GUILD,
      role_id: '55',
      name: 'moderators',
      permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      dry_run: true,
    });
    expect(envelope.ok).toBe(true);
    expect(editGuildRole).not.toHaveBeenCalled();
    const data = envelope.data as {
      dry_run: boolean;
      role: { id: string };
      changes: { field: string; before: unknown; after: unknown }[];
    };
    expect(data.dry_run).toBe(true);
    expect(data.role.id).toBe('55');
    expect(data.changes).toEqual([
      { field: 'name', before: 'mods', after: 'moderators' },
      { field: 'permissions', before: 'VIEW_CHANNEL', after: 'VIEW_CHANNEL, SEND_MESSAGES' },
    ]);
  });

  it('previews assign_role by running every guard but assigning nothing', async () => {
    const addMemberRole = vi.fn(async () => undefined);
    const h = harness({
      profile: 'admin',
      rest: {
        addMemberRole,
        listGuildRoles: async () => [
          {
            id: '55',
            name: 'helper',
            color: 0,
            position: 2,
            permissions: '0',
            managed: false,
            mentionable: false,
            hoist: false,
          },
          {
            id: '100',
            name: 'bot-top',
            color: 0,
            position: 10,
            permissions: '0',
            managed: false,
            mentionable: false,
            hoist: false,
          },
        ],
        getGuildMemberPermissions: async () => 1n << 28n,
        getGuildMember: async (_guildId: string, userId: string) =>
          userId === '99'
            ? { roles: ['100'], user: { id: '99', username: 'bot' } }
            : { roles: [], user: { id: userId, username: 'user' } },
      },
    });
    const envelope = await run(h, 'discord_assign_role', {
      guild_id: GUILD,
      user_id: '9',
      role_id: '55',
      dry_run: true,
    });
    expect(envelope.ok).toBe(true);
    expect(addMemberRole).not.toHaveBeenCalled();
    expect(envelope.data).toEqual({
      guild_id: GUILD,
      user_id: '9',
      role_id: '55',
      assigned: false,
      dry_run: true,
      would_assign: true,
    });

    const missing = await run(h, 'discord_assign_role', {
      guild_id: GUILD,
      user_id: '9',
      role_id: '404',
      dry_run: true,
    });
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('NOT_FOUND');
  });

  it('previews bulk_delete with per-message age checks from snowflakes alone', async () => {
    const bulkDeleteMessages = vi.fn();
    const now = Date.parse('2026-11-23T12:00:00.000Z');
    const fresh = [
      snowflakeFor(new Date(now - 86_400_000).toISOString()),
      snowflakeFor(new Date(now - 2 * 86_400_000).toISOString()),
    ];
    const stale = snowflakeFor(new Date(now - 20 * 86_400_000).toISOString());
    const h = harness({ profile: 'admin', rest: { bulkDeleteMessages } });
    const envelope = await run(h, 'discord_bulk_delete_messages', {
      channel_id: CHANNEL,
      message_ids: [...fresh, stale],
      dry_run: true,
    });
    expect(envelope.ok).toBe(true);
    expect(bulkDeleteMessages).not.toHaveBeenCalled();
    const data = envelope.data as {
      dry_run: boolean;
      deleted: number;
      would_delete: number;
      blocked_too_old: number;
      blocked_message_ids: string[];
    };
    expect(data).toMatchObject({
      channel_id: CHANNEL,
      requested: 3,
      deleted: 0,
      dry_run: true,
      would_delete: 2,
      blocked_too_old: 1,
    });
    expect(data.blocked_message_ids).toEqual([stale]);
  });

  it('previews prune_members with the exact Discord count and kicks nobody', async () => {
    const pruneMembers = vi.fn();
    const countGuildPrune = vi.fn(async () => ({ pruned: 7 }));
    const h = harness({
      profile: 'admin',
      moderation: true,
      rest: { pruneMembers, countGuildPrune },
    });
    const envelope = await run(h, 'discord_prune_members', {
      guild_id: GUILD,
      days: 30,
      dry_run: true,
    });
    expect(envelope.ok).toBe(true);
    expect(pruneMembers).not.toHaveBeenCalled();
    expect(countGuildPrune).toHaveBeenCalledWith(GUILD, { days: 30, includeRoles: undefined });
    expect(envelope.data).toEqual({
      guild_id: GUILD,
      days: 30,
      pruned: 0,
      dry_run: true,
      estimated_pruned: 7,
    });
  });
});

// ---------------------------------------------------------------------------
// Enriched confirmation challenges
// ---------------------------------------------------------------------------

describe('enriched confirmation challenges', () => {
  it('warns about bulk-delete age limits and scope', async () => {
    const now = Date.parse('2026-11-23T12:00:00.000Z');
    const stale = snowflakeFor(new Date(now - 30 * 86_400_000).toISOString());
    const fresh = snowflakeFor(new Date(now - 3_600_000).toISOString());
    const h = harness({ profile: 'admin' });
    const envelope = await run(h, 'discord_bulk_delete_messages', {
      channel_id: CHANNEL,
      message_ids: [fresh, stale],
    });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.confirmation?.warnings?.[0]).toContain('permanently deletes 2 message(s)');
    expect(
      envelope.confirmation?.warnings?.some((line) => line.includes('older than 14 days')),
    ).toBe(true);
    expect(envelope.confirmation?.warnings?.some((line) => line.includes(stale))).toBe(true);
  });

  it('warns about role deletion overrides', async () => {
    const h = harness({ profile: 'admin' });
    const envelope = await run(h, 'discord_delete_role', { guild_id: GUILD, role_id: '55' });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.confirmation?.warnings?.[0]).toContain('per-channel permission overrides');
  });

  it('warns about prune scope, ban side effects and channel deletion', async () => {
    const h = harness({ profile: 'admin', moderation: true });
    const prune = await run(h, 'discord_prune_members', { guild_id: GUILD, days: 7 });
    expect(prune.confirmation?.warnings?.[0]).toContain('inactive for 7 day(s)');
    expect(prune.confirmation?.warnings?.[0]).toContain('discord_prune_preview');

    const ban = await run(h, 'discord_ban_member', {
      guild_id: GUILD,
      user_id: '9',
      delete_message_seconds: 86_400,
    });
    expect(ban.confirmation?.warnings?.[0]).toContain(
      'deletes their messages from the last 1 day(s)',
    );

    const timeout = await run(h, 'discord_timeout_member', {
      guild_id: GUILD,
      user_id: '9',
      duration_minutes: 28 * 24 * 60,
    });
    expect(timeout.confirmation?.warnings?.[0]).toContain('28 day(s)');

    const del = await run(h, 'discord_delete_channel', { channel_id: CHANNEL });
    expect(del.confirmation?.warnings?.[0]).toContain('"general"');
  });
});

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

describe('v0.2.0 resources', () => {
  it('serves upcoming events for a guild', async () => {
    const h = harness({
      rest: {
        listScheduledEvents: async () =>
          [
            {
              id: '11',
              guild_id: GUILD,
              name: 'soon',
              description: null,
              scheduled_start_time: '2026-11-24T12:00:00.000Z',
              scheduled_end_time: null,
              privacy_level: 2,
              status: 1,
              entity_type: 2,
              entity_metadata: null,
            },
            {
              id: '12',
              guild_id: GUILD,
              name: 'over',
              description: null,
              scheduled_start_time: '2026-11-20T12:00:00.000Z',
              scheduled_end_time: null,
              privacy_level: 2,
              status: 3,
              entity_type: 2,
              entity_metadata: null,
            },
          ] as never,
      },
    });
    const text = await h.resources.read(h.principal, `discord://guilds/${GUILD}/events`);
    const body = JSON.parse(text) as {
      ok: boolean;
      data: { events: { id: string }[]; count: number };
    };
    expect(body.ok).toBe(true);
    expect(body.data.events.map((event) => event.id)).toEqual(['11']);
    expect(body.data.count).toBe(1);
  });

  it('serves server status without secrets and gates it behind account.read', async () => {
    const h = harness();
    const text = await h.resources.read(h.principal, 'discord://server/status');
    const body = JSON.parse(text) as {
      ok: boolean;
      data: {
        bot: { id: string; username: string };
        profile_ceiling: string;
        feature_flags: Record<string, unknown>;
        rate_limit: { bucketCount: number };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.bot).toEqual({ id: '99', username: 'test-bot', display_name: null });
    expect(body.data.profile_ceiling).toBe('community_ops');
    expect(body.data.feature_flags).toEqual({
      messageContent: false,
      guildMembers: false,
      moderation: false,
      directMessages: false,
      webhooks: false,
    });
    expect(body.data.rate_limit.bucketCount).toBe(0);
    expect(text).not.toContain('token');

    const outsider = h.resources.read(
      { id: 'static:x', kind: 'static', scopes: ['discord.guilds.read'] },
      'discord://server/status',
    );
    await expect(outsider).rejects.toThrow('SCOPE_MISSING');
    await h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// REST client request shapes for the new endpoints
// ---------------------------------------------------------------------------

describe('Discord REST client v10 additions', () => {
  const base = 'https://discord.example.invalid/api/v10';

  interface Call {
    url: string;
    init: RequestInit | undefined;
  }

  const clientWith = async (
    responder: (input: string, init: RequestInit | undefined) => Response,
  ): Promise<{ calls: Call[]; client: DiscordRestClient }> => {
    const calls: Call[] = [];
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init });
        return responder(String(input), init);
      },
      sleep: async () => undefined,
    });
    return { calls, client };
  };

  it('reads bans with the documented pagination query', async () => {
    const { calls, client } = await clientWith(
      () =>
        new Response(JSON.stringify([{ user: { id: '7' }, reason: 'x' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await client.listGuildBans(GUILD, { limit: 500, after: '3' });
    expect(calls[0]?.url).toBe(`${base}/guilds/${GUILD}/bans?limit=500&after=3`);
    await client.getGuildBan(GUILD, '7');
    expect(calls[1]?.url).toBe(`${base}/guilds/${GUILD}/bans/7`);
  });

  it('counts prunes with days and role filters as query parameters', async () => {
    const { calls, client } = await clientWith(
      () =>
        new Response(JSON.stringify({ pruned: 4 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const result = await client.countGuildPrune(GUILD, {
      days: 7,
      includeRoles: ['55', '56'],
    });
    expect(result.pruned).toBe(4);
    expect(calls[0]?.url).toBe(
      `${base}/guilds/${GUILD}/prune?days=7&include_roles=55&include_roles=56`,
    );
    expect(calls[0]?.init?.method).toBe('GET');
  });

  it('lists active threads from the guild-level endpoint', async () => {
    const { calls, client } = await clientWith(
      () =>
        new Response(JSON.stringify({ threads: [], members: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const active = await client.listActiveGuildThreads(GUILD);
    expect(active).toEqual({ threads: [], members: [] });
    expect(calls[0]?.url).toBe(`${base}/guilds/${GUILD}/threads/active`);
    expect(calls[0]?.init?.method).toBe('GET');
  });

  it('uses the paginated pins endpoints for listing and unpinning', async () => {
    const { calls, client } = await clientWith((url) => {
      if (url.includes('/messages/pins?')) {
        return new Response(
          JSON.stringify({
            items: [{ message: { id: '5', content: 'x' }, pinned_at: '2026-01-01T00:00:00+00:00' }],
            has_more: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(undefined, { status: 204 });
    });
    const pins = await client.listPinnedMessages(CHANNEL, {
      limit: 10,
      before: '2026-01-01T00:00:00Z',
    });
    expect(pins.items).toHaveLength(1);
    expect(pins.hasMore).toBe(true);
    expect(calls[0]?.url).toBe(
      `${base}/channels/${CHANNEL}/messages/pins?limit=10&before=2026-01-01T00%3A00%3A00Z`,
    );
    await client.unpinMessage(CHANNEL, '5');
    expect(calls[1]?.url).toBe(`${base}/channels/${CHANNEL}/messages/pins/5`);
    expect(calls[1]?.init?.method).toBe('DELETE');
  });

  it('reports local rate-limit health without calling Discord', async () => {
    const { calls, client } = await clientWith(() => new Response(undefined, { status: 204 }));
    const health = await client.getRateLimitHealth();
    expect(health).toEqual({
      bucketCount: 0,
      exhaustedBuckets: 0,
      globallyLimited: false,
      nextResetAt: null,
    });
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Packaging metadata
// ---------------------------------------------------------------------------

describe('npm and MCP Registry packaging', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    private: boolean;
    bin: Record<string, string>;
    files: string[];
  };
  const serverJson = JSON.parse(readFileSync(path.join(root, 'server.json'), 'utf8')) as {
    $schema: string;
    name: string;
    version: string;
    packages: { registryType: string; identifier: string; version: string }[];
  };

  it('publishes @shinzero/discord-mcp with a bin entry and shipped bundles', () => {
    expect(pkg.name).toBe('@shinzero/discord-mcp');
    expect(pkg.version).toBe('0.4.0');
    expect(pkg.private).toBe(false);
    expect(pkg.bin['discord-mcp']).toBe('./bin/discord-mcp.js');
    expect(existsSync(path.join(root, 'bin', 'discord-mcp.js'))).toBe(true);
    for (const shipped of [
      'apps/mcp-stdio/dist',
      'apps/mcp-http/dist',
      'apps/discord-gateway/dist',
    ]) {
      expect(pkg.files).toContain(shipped);
    }
  });

  it('keeps server.json in sync with the MCP Registry schema', () => {
    expect(serverJson.$schema).toBe(
      'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    );
    expect(serverJson.name).toBe('io.github.20youssef10/discord-mcp');
    expect(serverJson.version).toBe(pkg.version);
    const [npmPackage] = serverJson.packages;
    expect(npmPackage.registryType).toBe('npm');
    expect(npmPackage.identifier).toBe('@shinzero/discord-mcp');
    expect(npmPackage.version).toBe(pkg.version);
  });

  it('bumps every workspace package to the same version', () => {
    for (const top of ['packages', 'apps']) {
      for (const dir of readdirSync(path.join(root, top))) {
        const file = path.join(root, top, dir, 'package.json');
        if (!existsSync(file)) continue;
        const workspace = JSON.parse(readFileSync(file, 'utf8')) as { version: string };
        expect(workspace.version, file).toBe(pkg.version);
      }
    }
  });
});
