import { describe, expect, it } from 'vitest';
import type { DiscordChannel, DiscordRole } from '@discord-mcp/contracts';
import { CHANNEL, GUILD, harness, tokenOf, type Envelope } from './harness.ts';

const TARGET = '3';

const execute = async (
  h: ReturnType<typeof harness>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Envelope> => (await h.executor.execute(h.principal, name, args)).envelope as Envelope;

const channel = (id: string, type: number): DiscordChannel =>
  ({ id, type, guild_id: GUILD, name: `channel-${id}`, position: 0 }) as DiscordChannel;

const role = (id: string, position: number, managed = false): DiscordRole =>
  ({ id, name: `role-${id}`, position, managed }) as DiscordRole;

/** delete_role is destructive, so the guards only run on the confirmed second call. */
const deleteRole = async (h: ReturnType<typeof harness>, roleId: string): Promise<Envelope> => {
  const args = { guild_id: GUILD, role_id: roleId };
  const first = await execute(h, 'discord_delete_role', args);
  if (!first.confirmation) return first;
  return execute(h, 'discord_delete_role', { ...args, confirmation_token: tokenOf(first) });
};

describe('follow target allowlist', () => {
  const rest = {
    getChannel: async (id: string) => channel(id, id === CHANNEL ? 5 : 0),
  };

  it('rejects a non-allowlisted target without following', async () => {
    let followed = 0;
    const h = harness({
      profile: 'admin',
      allowedChannels: [CHANNEL],
      rest: {
        ...rest,
        followChannel: async () => {
          followed += 1;
          return { webhook_id: '900' } as never;
        },
      },
    });
    const result = await execute(h, 'discord_follow_announcement_channel', {
      channel_id: CHANNEL,
      target_channel_id: TARGET,
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CHANNEL_NOT_ALLOWED');
    expect(followed).toBe(0);
  });

  it('succeeds when the source and target are both allowlisted', async () => {
    let followed = 0;
    const h = harness({
      profile: 'admin',
      allowedChannels: [CHANNEL, TARGET],
      rest: {
        ...rest,
        followChannel: async () => {
          followed += 1;
          return { webhook_id: '900' } as never;
        },
      },
    });
    const result = await execute(h, 'discord_follow_announcement_channel', {
      channel_id: CHANNEL,
      target_channel_id: TARGET,
    });
    expect(result.ok).toBe(true);
    expect(followed).toBe(1);
  });
});

describe('delete_role hierarchy guards', () => {
  const roleRest = {
    getGuildMember: async (_guildId: string, userId: string) =>
      ({ user: { id: userId, username: 'bot' }, roles: ['100'] }) as never,
    listGuildRoles: async () => [
      role(GUILD, 0),
      role('100', 10),
      role('60', 5),
      role('70', 20),
      role('80', 5, true),
    ],
  };

  it('rejects @everyone', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: { ...roleRest, deleteRole: async () => void (deleted += 1) },
    });
    const result = await deleteRole(h, GUILD);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('FORBIDDEN');
    expect(deleted).toBe(0);
  });

  it('rejects a managed role', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: { ...roleRest, deleteRole: async () => void (deleted += 1) },
    });
    const result = await deleteRole(h, '80');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('FORBIDDEN');
    expect(deleted).toBe(0);
  });

  it('rejects a role above the bot', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: { ...roleRest, deleteRole: async () => void (deleted += 1) },
    });
    const result = await deleteRole(h, '70');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DISCORD_PERMISSION_MISSING');
    expect(deleted).toBe(0);
  });

  it('rejects a missing role', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: { ...roleRest, deleteRole: async () => void (deleted += 1) },
    });
    const result = await deleteRole(h, '999');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('NOT_FOUND');
    expect(deleted).toBe(0);
  });

  it('allows a role below the bot', async () => {
    let deleted = 0;
    const h = harness({
      profile: 'admin',
      rest: { ...roleRest, deleteRole: async () => void (deleted += 1) },
    });
    const result = await deleteRole(h, '60');
    expect(result.ok).toBe(true);
    expect(deleted).toBe(1);
  });
});
