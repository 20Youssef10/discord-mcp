/** Scope-filtered tools/list: visibility follows the caller's MCP scopes, authorization does not. */
import type { Principal } from '@discord-mcp/contracts';
import { PROFILE_RANK } from '@discord-mcp/contracts';
import { PROMPT_DEFINITIONS } from '@discord-mcp/core';
import { buildMcpServer } from '@discord-mcp/mcp';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { CHANNEL, harness } from './harness.ts';

interface ToolsListHarness {
  readonly names: string[];
  readonly h: ReturnType<typeof harness>;
}

const READ_ONLY = 'read_only' as const;

const principalWith = (scopes: readonly string[]): Principal => ({
  id: 'scope-test',
  kind: 'static',
  scopes,
});

/** Drives the real buildMcpServer through an in-process MCP client; no ports, no network. */
async function listThroughServer(principal: Principal): Promise<ToolsListHarness> {
  const h = harness({ profile: READ_ONLY });
  const server = buildMcpServer({
    executor: h.executor,
    resources: h.resources,
    prompts: PROMPT_DEFINITIONS,
    principal,
    profile: READ_ONLY,
    logger: h.logger,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tools-list-test', version: '1.0.0' });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = await client.listTools();
    return { names: listed.tools.map((tool) => tool.name), h };
  } finally {
    await client.close();
    await server.close();
    await h.storage.close();
  }
}

describe('scope-filtered tools/list', () => {
  it('shows no tools to a principal with no scopes', async () => {
    const { names, h } = await listThroughServer(principalWith([]));
    expect(names).toEqual([]);
    // The direct executor call agrees with what the transport advertised.
    expect(h.executor.listable(READ_ONLY, PROFILE_RANK, [])).toEqual([]);
  });

  it('shows the 27 default read_only tools to a wildcard local principal (regression)', async () => {
    const local: Principal = { id: 'local', kind: 'local', scopes: ['*'] };
    const { names } = await listThroughServer(local);
    expect(names).toHaveLength(27);
    expect(names).toEqual([...names].sort());
    expect(names).toContain('discord_get_guild');
    expect(names).toContain('discord_get_guild_overview');
    expect(names).toContain('discord_list_active_threads');
    expect(names).toContain('discord_list_pinned_messages');
    expect(names).not.toContain('discord_send_message');
  });

  it('shows exactly the tools whose scopes the narrow principal holds at this profile ceiling', async () => {
    const narrow = principalWith(['discord.guilds.read', 'discord.channels.read']);
    const { names } = await listThroughServer(narrow);

    expect(names).toEqual([
      'discord_get_channel',
      'discord_get_guild',
      'discord_get_guild_metrics',
      'discord_get_guild_overview',
      'discord_list_active_threads',
      'discord_list_archived_threads',
      'discord_list_channels',
      'discord_list_emojis',
      'discord_list_guilds',
      'discord_list_scheduled_event_users',
      'discord_list_scheduled_events',
      'discord_list_stickers',
    ]);
  });

  it('passes the principal scopes from server.ts into executor.listable', async () => {
    const h = harness({ profile: READ_ONLY });
    const narrow = principalWith(['discord.guilds.read']);
    const listable = vi.spyOn(h.executor, 'listable');
    const server = buildMcpServer({
      executor: h.executor,
      resources: h.resources,
      prompts: PROMPT_DEFINITIONS,
      principal: narrow,
      profile: READ_ONLY,
      logger: h.logger,
    });
    expect(listable).toHaveBeenCalledWith(READ_ONLY, PROFILE_RANK, narrow.scopes, narrow.kind);
    await server.close();
    await h.storage.close();
  });

  it('still denies a hidden tool at execution time with SCOPE_MISSING', async () => {
    const narrow = principalWith(['discord.guilds.read', 'discord.channels.read']);
    const { names, h } = await listThroughServer(narrow);
    expect(names).not.toContain('discord_get_message');

    // Visibility filtering is not the authorization boundary: calling the hidden tool directly
    // must still reach the policy engine and be refused.
    const result = await h.executor.execute(narrow, 'discord_get_message', {
      channel_id: CHANNEL,
      message_id: '50',
    });
    expect(result.decision).toBe('denied');
    expect(result.envelope.ok).toBe(false);
    expect(result.envelope.error?.code).toBe('SCOPE_MISSING');

    const noScopes = await h.executor.execute(principalWith([]), 'discord_get_guild', {
      guild_id: '1',
    });
    expect(noScopes.envelope.error?.code).toBe('SCOPE_MISSING');
  });
});
