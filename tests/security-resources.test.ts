import { describe, expect, it } from 'vitest';
import type { DiscordChannel, GuildConfig } from '@discord-mcp/contracts';
import { CHANNEL, GUILD, harness } from './harness.ts';

const OTHER = '3';

const config = (allowedChannelIds: string[]): GuildConfig => ({
  guildId: GUILD,
  enabled: true,
  profile: 'community_ops',
  allowedChannelIds,
  settings: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const channel = (id: string): DiscordChannel =>
  ({ id, guild_id: GUILD, name: `channel-${id}`, type: 0, position: 0 }) as DiscordChannel;

const readChannels = async (h: ReturnType<typeof harness>): Promise<string[]> => {
  const text = await h.resources.read(h.principal, `discord://guilds/${GUILD}/channels`);
  const parsed = JSON.parse(text) as { data: { id: string }[] };
  return parsed.data.map((entry) => entry.id);
};

describe('guild channel resource', () => {
  it('hides a channel excluded by the per-guild GuildConfig', async () => {
    const h = harness({
      allowedChannels: [CHANNEL, OTHER],
      rest: { listGuildChannels: async () => [channel(CHANNEL), channel(OTHER)] },
    });
    await h.storage.guildConfig.upsert(config([CHANNEL]));
    expect(await readChannels(h)).toEqual([CHANNEL]);
  });

  it('still applies the global channel allowlist', async () => {
    const h = harness({
      allowedChannels: [CHANNEL],
      rest: { listGuildChannels: async () => [channel(CHANNEL), channel(OTHER)] },
    });
    // The guild row allows both, but the deployment-wide allowlist only allows CHANNEL.
    await h.storage.guildConfig.upsert(config([CHANNEL, OTHER]));
    expect(await readChannels(h)).toEqual([CHANNEL]);
  });
});
