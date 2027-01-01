import { describe, expect, it } from 'vitest';
import type { DiscordRestPort, Principal } from '@discord-mcp/contracts';
import { PROFILE_RANK, TOOL_NAMES } from '@discord-mcp/contracts';
import {
  checkMentions,
  confirmationFingerprint,
  hasScope,
  missingScopes,
} from '@discord-mcp/policy';
import { CHANNEL, GUILD, harness, PROMPTS, toolName, tokenOf, type Envelope } from './harness.ts';

const execute = async (
  h: ReturnType<typeof harness>,
  suffix: string,
  args: Record<string, unknown>,
  principal?: Principal,
) =>
  (await h.executor.execute(principal ?? h.principal, toolName(suffix), args)).envelope as Envelope;

describe('scope checks', () => {
  it('grants wildcard to local and static callers only', () => {
    expect(hasScope(['*'], 'discord.messages.write')).toBe(true);
    expect(hasScope(['discord.guilds.read'], 'discord.guilds.read')).toBe(true);
    expect(hasScope(['discord.guilds.read'], 'discord.messages.write')).toBe(false);
    expect(hasScope(['*'], 'discord.messages.write', { allowWildcard: false })).toBe(false);
    expect(
      missingScopes(['discord.guilds.read'], ['discord.guilds.read', 'discord.channels.read']),
    ).toEqual(['discord.channels.read']);
  });

  it('denies a caller without the required scope', async () => {
    const h = harness();
    const limited: Principal = { id: 'p', kind: 'static', scopes: [] };
    const envelope = await execute(h, 'get_guild', { guild_id: GUILD }, limited);
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('SCOPE_MISSING');
  });
});

describe('allowlists and profiles', () => {
  it('denies a guild outside the allowlist', async () => {
    const h = harness();
    const envelope = await execute(h, 'get_guild', { guild_id: '999' });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('GUILD_NOT_ALLOWED');
  });

  it('fails closed when the allowlist is empty', async () => {
    const h = harness({ allowedGuilds: [], allowedChannels: [] });
    const envelope = await execute(h, 'get_guild', { guild_id: GUILD });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('GUILD_NOT_ALLOWED');
  });

  it('denies a channel outside the channel allowlist', async () => {
    const h = harness({
      rest: {
        getChannel: async () =>
          ({
            id: '777',
            name: 'secret',
            type: 0,
            guild_id: GUILD,
            position: 1,
          }) as unknown as Awaited<ReturnType<DiscordRestPort['getChannel']>>,
      },
    });
    const envelope = await execute(h, 'get_channel', { channel_id: '777' });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('CHANNEL_NOT_ALLOWED');
  });

  it('hides write tools from the read_only profile', async () => {
    const h = harness({ profile: 'read_only' });
    const listed = h.executor.listable('read_only', PROFILE_RANK).map((entry) => entry.name);
    expect(listed.length).toBeLessThan(TOOL_NAMES.length);
    expect(listed).not.toContain(toolName('send_message'));
    expect(listed).toContain(toolName('get_guild'));
    const envelope = await execute(h, 'send_message', { channel_id: CHANNEL, content: 'hi' });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('TOOL_DISABLED');
  });
});

describe('confirmation gate', () => {
  it('requires and then accepts a confirmation token for a destructive tool', async () => {
    let deleted = 0;
    const h = harness({ profile: 'admin', rest: { deleteMessage: async () => void deleted++ } });
    const args = { channel_id: CHANNEL, message_id: '50' };
    const first = await execute(h, 'delete_message', args);
    expect(first.ok).toBe(false);
    expect(first.confirmation).toBeDefined();
    expect(deleted).toBe(0);

    const second = await execute(h, 'delete_message', {
      ...args,
      confirmation_token: 'not-a-real-token',
    });
    expect(second.ok).toBe(false);
    expect(second.error?.code).toMatch(/CONFIRMATION/);

    const third = await execute(h, 'delete_message', {
      ...args,
      confirmation_token: tokenOf(first),
    });
    expect(third.ok).toBe(true);
    expect(deleted).toBe(1);

    const replay = await execute(h, 'delete_message', {
      ...args,
      confirmation_token: tokenOf(first),
    });
    expect(replay.ok).toBe(false);
    expect(deleted).toBe(1);
  });

  it('binds the confirmation to the exact arguments', async () => {
    let deleted = 0;
    const h = harness({ profile: 'admin', rest: { deleteMessage: async () => void deleted++ } });
    const first = await execute(h, 'delete_message', { channel_id: CHANNEL, message_id: '50' });
    const swapped = await execute(h, 'delete_message', {
      channel_id: CHANNEL,
      message_id: '51',
      confirmation_token: tokenOf(first),
    });
    expect(swapped.ok).toBe(false);
    expect(deleted).toBe(0);
  });

  it('ignores the token field when fingerprinting', () => {
    const a = confirmationFingerprint('discord_delete_message', {
      channel_id: CHANNEL,
      message_id: '50',
      confirmation_token: 'a',
    });
    const b = confirmationFingerprint('discord_delete_message', {
      confirmation_id: 'x',
      channel_id: CHANNEL,
      message_id: '50',
    });
    const c = confirmationFingerprint('discord_delete_message', {
      channel_id: CHANNEL,
      message_id: '51',
    });
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    const base = confirmationFingerprint('discord_delete_message', {
      channel_id: CHANNEL,
      message_id: '50',
    });
    expect(a).toBe(base);
  });
});

describe('mention guard', () => {
  it('denies @everyone by default and forces the safe allowed_mentions payload', async () => {
    const h = harness();
    const sent: unknown[] = [];
    h.rest.sendMessage = async (body) => {
      sent.push(body);
      return {
        id: '50',
        channel_id: CHANNEL,
        guild_id: GUILD,
        author: { id: '99', username: 'test-bot', discriminator: '0' },
        content: body.content ?? '',
        timestamp: '2026-11-23T12:00:00.000Z',
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        attachments: [],
        embeds: [],
        pinned: false,
        type: 0,
      } as never;
    };
    const denied = await execute(h, 'send_message', {
      channel_id: CHANNEL,
      content: '@everyone meeting now',
    });
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('MASS_MENTION_DENIED');
    expect(sent).toHaveLength(0);

    const ok = await execute(h, 'send_message', {
      channel_id: CHANNEL,
      content: 'hello <@123456789012345678>',
    });
    expect(ok.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(checkMentions({}, 'deny')).toEqual({
      ok: true,
      allowedMentions: { parse: ['users'], repliedUser: false },
    });
  });
});

describe('audit and analytics', () => {
  it('records decisions without message content or tokens', async () => {
    const h = harness({ profile: 'admin' });
    await execute(h, 'send_message', { channel_id: CHANNEL, content: 'secret body text' });
    await execute(h, 'delete_message', { channel_id: CHANNEL, message_id: '50' });
    const events = await h.storage.audit.query({ guildId: GUILD, limit: 10 });
    const text = JSON.stringify(events);
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(text).not.toContain('secret body text');
    expect(text.toLowerCase()).not.toContain('token');
  });
});

describe('resources and prompts', () => {
  it('reads guild channels through the policy engine and rejects unknown URIs', async () => {
    const h = harness({
      rest: {
        listGuildChannels: async () =>
          [
            { id: CHANNEL, name: 'general', type: 0, guild_id: GUILD, position: 0 },
            { id: '777', name: 'hidden', type: 0, guild_id: GUILD, position: 1 },
          ] as unknown as Awaited<ReturnType<DiscordRestPort['listGuildChannels']>>,
      },
    });
    const text = await h.resources.read(h.principal, `discord://guilds/${GUILD}/channels`);
    const parsed = JSON.parse(text) as { ok: boolean; data: { id: string }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.map((item) => item.id)).toEqual([CHANNEL]);
    await expect(h.resources.read(h.principal, 'discord://unknown')).rejects.toThrow(
      /Unknown resource/,
    );
  });

  it('exposes the four blueprint prompts with a rendered body', async () => {
    const h = harness();
    expect(h.executor.specs().length).toBe(64);
    expect(PROMPTS.map((prompt) => prompt.name)).toEqual([
      'discord_draft_announcement',
      'discord_summarize_audit_log',
      'discord_review_channel_setup',
      'discord_explain_activity_summary',
      'discord_permission_audit',
      'discord_triage_incident',
      'discord_plan_event',
      'discord_weekly_digest',
    ]);
    for (const prompt of PROMPTS)
      expect(prompt.render({ guild_id: GUILD, topic: 'x' })).toContain(GUILD);
  });
});
