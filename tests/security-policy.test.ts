import { describe, expect, it } from 'vitest';
import type { PrincipalPolicy } from '@discord-mcp/contracts';
import { getToolSpec } from '@discord-mcp/contracts';
import { GUILD, harness, toolName } from './harness.ts';

const READ_GUILD = toolName('get_guild');

/** A per-principal row that applies to every guild and denies no tools. */
const scopedRow = (principalId: string, scopes: string[]): PrincipalPolicy => ({
  principalId,
  guildId: '*',
  scopes,
  deniedTools: [],
  createdAt: '2026-11-23T12:00:00.000Z',
  expiresAt: null,
});

describe('per-principal policies are narrowing-only', () => {
  it('does not let a stored `*` scope satisfy a tool scope', async () => {
    const h = harness();
    await h.storage.principalPolicy.upsert(scopedRow(h.principal.id, ['*']));

    const outcome = await h.policy.evaluate({
      principal: h.principal,
      tool: getToolSpec(READ_GUILD)!,
      guildId: GUILD,
      channelId: null,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('SCOPE_MISSING');
      expect(outcome.message).toMatch(/limited by policy/);
    }
  });

  it('accepts a row whose explicit scope covers the tool scope', async () => {
    const h = harness();
    await h.storage.principalPolicy.upsert(scopedRow(h.principal.id, ['discord.guilds.read']));

    const outcome = await h.policy.evaluate({
      principal: h.principal,
      tool: getToolSpec(READ_GUILD)!,
      guildId: GUILD,
      channelId: null,
    });

    expect(outcome.ok).toBe(true);
  });

  it('still refuses a row that lists an unrelated scope', async () => {
    const h = harness();
    await h.storage.principalPolicy.upsert(scopedRow(h.principal.id, ['discord.messages.write']));

    const outcome = await h.policy.evaluate({
      principal: h.principal,
      tool: getToolSpec(READ_GUILD)!,
      guildId: GUILD,
      channelId: null,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('SCOPE_MISSING');
  });
});
