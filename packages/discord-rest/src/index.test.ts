import { describe, expect, it } from 'vitest';
import { DiscordRestClient } from './index.ts';

const base = 'https://discord.invalid/api/v10';
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('DiscordRestClient.sendMessage allowed_mentions', () => {
  interface MentionsInput {
    parse?: ('users' | 'everyone' | 'roles')[];
    users?: string[];
    roles?: string[];
    repliedUser?: boolean;
  }
  const bodyOf = async (allowedMentions: MentionsInput): Promise<Record<string, unknown>> => {
    let body: Record<string, unknown> = {};
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async (_input, init) => {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return json({ id: 'm1' });
      },
    });
    // The port type still marks `parse` as required; the policy layer legally
    // omits it, so cast locally instead of changing a file owned elsewhere.
    await client.sendMessage({
      channelId: '2',
      content: 'hi',
      allowedMentions: allowedMentions as Parameters<
        DiscordRestClient['sendMessage']
      >[0]['allowedMentions'],
    });
    return body;
  };

  it('drops parse when an explicit user or role allow-list is non-empty', async () => {
    const body = await bodyOf({
      parse: ['users', 'roles'],
      users: ['7'],
      roles: ['9'],
      repliedUser: true,
    });
    expect(body.allowed_mentions).toEqual({
      users: ['7'],
      roles: ['9'],
      replied_user: true,
    });

    const rolesOnly = await bodyOf({ parse: ['users'], roles: ['9'] });
    expect(rolesOnly.allowed_mentions).toEqual({ roles: ['9'], replied_user: false });
  });

  it('accepts mentions with no parse key at all (policy ALLOW mode)', async () => {
    const body = await bodyOf({ users: ['123'] });

    expect(body.allowed_mentions).toEqual({ users: ['123'], replied_user: false });
    expect(body.allowed_mentions).not.toHaveProperty('parse');
  });

  it('keeps parse when no explicit ids are provided', async () => {
    const body = await bodyOf({ parse: ['users', 'roles'] });
    expect(body.allowed_mentions).toEqual({
      parse: ['users', 'roles'],
      replied_user: false,
    });

    const emptyLists = await bodyOf({ parse: ['everyone'], users: [], roles: [] });
    expect(emptyLists.allowed_mentions).toEqual({
      parse: ['everyone'],
      users: [],
      roles: [],
      replied_user: false,
    });
  });
});

describe('DiscordRestClient.deleteRole caches', () => {
  it('invalidates role and permission caches like editGuildRole', async () => {
    let calls = 0;
    const client = new DiscordRestClient({
      token: 't',
      baseUrl: base,
      fetchImpl: async (input) => {
        calls += 1;
        const url = String(input);
        if (url.endsWith('/roles')) return json([{ id: 'r1', name: 'old' }]);
        if (url.includes('/permissions/member/')) return json({ permissions: '8' });
        return new Response(null, { status: 204 });
      },
    });

    await client.listGuildRoles('1');
    await client.getGuildMemberPermissions('1', '2');
    expect(calls).toBe(2);

    // Cached reads do not hit the network.
    await client.listGuildRoles('1');
    await client.getGuildMemberPermissions('1', '2');
    expect(calls).toBe(2);

    await client.deleteRole('1', 'r1');
    expect(calls).toBe(3);

    await client.listGuildRoles('1');
    await client.getGuildMemberPermissions('1', '2');
    expect(calls).toBe(5);
  });
});
