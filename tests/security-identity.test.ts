import { describe, expect, it } from 'vitest';
import {
  PROFILE_RANK,
  DiscordMcpError,
  type DiscordMessage,
  type DiscordUser,
} from '@discord-mcp/contracts';
import { assertBotIdentity } from '@discord-mcp/core';
import { CHANNEL, GUILD, harness, type Envelope } from './harness.ts';

const message: DiscordMessage = {
  id: '50',
  channel_id: CHANNEL,
  guild_id: GUILD,
  author: null,
  content: 'hello',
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
};

const bot: DiscordUser = {
  id: '99',
  username: 'test-bot',
  discriminator: '0',
  global_name: null,
  avatar: null,
  bot: true,
};

const execute = async (
  h: ReturnType<typeof harness>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Envelope> => (await h.executor.execute(h.principal, name, args)).envelope as Envelope;

describe('fail-closed bot identity', () => {
  it('aborts a write tool with DISCORD_AUTH_INVALID on a 401-shaped identity error', async () => {
    let sent = 0;
    const h = harness({
      rest: {
        getBotIdentity: async () => {
          throw new DiscordMcpError('DISCORD_AUTH_INVALID', 'bad token', {
            details: { status: 401 },
          });
        },
        sendMessage: async () => {
          sent += 1;
          return message;
        },
      },
    });

    const result = await execute(h, 'discord_send_message', {
      channel_id: CHANNEL,
      content: 'hello',
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DISCORD_AUTH_INVALID');
    expect(sent).toBe(0);

    const events = await h.storage.audit.query({ limit: 10 });
    expect(events[0]?.decision).toBe('denied');
  });

  it('maps a network failure to DISCORD_API_UNAVAILABLE', async () => {
    const h = harness({
      rest: {
        getBotIdentity: async () => {
          throw new Error('ECONNRESET');
        },
        sendMessage: async () => message,
      },
    });
    const result = await execute(h, 'discord_send_message', {
      channel_id: CHANNEL,
      content: 'hello',
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DISCORD_API_UNAVAILABLE');
  });

  it('fetches the identity once and caches the success', async () => {
    let fetches = 0;
    const h = harness({
      rest: {
        getBotIdentity: async () => {
          fetches += 1;
          return bot;
        },
        sendMessage: async () => message,
      },
    });
    const args = { channel_id: CHANNEL, content: 'hello' };
    expect((await execute(h, 'discord_send_message', args)).ok).toBe(true);
    expect((await execute(h, 'discord_send_message', args)).ok).toBe(true);
    expect(fetches).toBe(1);
  });

  it('lets read tools succeed even when identity resolution fails', async () => {
    const h = harness({
      rest: {
        getBotIdentity: async () => {
          throw new Error('network down');
        },
      },
    });
    const result = await execute(h, 'discord_get_channel', { channel_id: CHANNEL });
    expect(result.ok).toBe(true);
  });

  it('assertBotIdentity rejects null', () => {
    expect(() => assertBotIdentity(null)).toThrowError(/identity/i);
    try {
      assertBotIdentity(null);
    } catch (error) {
      expect(error).toBeInstanceOf(DiscordMcpError);
      expect((error as DiscordMcpError).code).toBe('DISCORD_AUTH_INVALID');
    }
    expect(() => assertBotIdentity('99')).not.toThrow();
  });

  it('listable hides scopes the caller cannot use, while staying a visibility-only filter', () => {
    const h = harness();
    const all = h.executor.listable('admin', PROFILE_RANK);
    const narrow = h.executor.listable('admin', PROFILE_RANK, ['discord.messages.read']);
    expect(narrow.length).toBeLessThan(all.length);
    expect(narrow.map((spec) => spec.name)).toContain('discord_get_message');
    expect(narrow.map((spec) => spec.name)).not.toContain('discord_send_message');
    // A wildcard still sees everything the profile allows.
    expect(h.executor.listable('admin', PROFILE_RANK, ['*']).length).toBe(all.length);
  });
});
