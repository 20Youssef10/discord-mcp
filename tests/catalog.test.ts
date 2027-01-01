import { describe, expect, it } from 'vitest';
import {
  CATALOG_TOOL_NAMES,
  MCP_SCOPES,
  PERMISSION_BITS,
  TOOL_NAMES,
  catalogIntegrity,
  formatPermissionBits,
  hasPermissions,
  missingPermissionNames,
  parsePermissionBits,
  promptIntegrity,
} from '@discord-mcp/contracts';
import { TOOL_CATALOG, getToolSpec } from '@discord-mcp/contracts';
import { PROMPT_DEFINITIONS } from '@discord-mcp/core';

describe('tool catalog', () => {
  it('contains exactly the 60 tools, sorted by name', () => {
    expect(CATALOG_TOOL_NAMES).toHaveLength(64);
    expect([...CATALOG_TOOL_NAMES]).toEqual([...TOOL_NAMES].sort());
    expect(CATALOG_TOOL_NAMES).toEqual([...CATALOG_TOOL_NAMES].sort((a, b) => a.localeCompare(b)));
    expect(catalogIntegrity()).toEqual([]);
    expect(Object.keys(TOOL_CATALOG).length).toBe(64);
  });

  it('every tool references known scopes, a profile and a confirmation input when required', () => {
    for (const name of CATALOG_TOOL_NAMES) {
      const spec = getToolSpec(name);
      expect(spec.name).toBe(name);
      expect(spec.scopes.length).toBeGreaterThan(0);
      for (const scope of spec.scopes) expect(MCP_SCOPES).toContain(scope);
      expect(spec.description.length).toBeGreaterThan(20);
      if (spec.requiresConfirmation) {
        expect(spec.input.shape.confirmation_token).toBeDefined();
      }
      expect(spec.annotations.readOnlyHint).toBe(spec.risk === 'read');
    }
  });

  it('is read-only by default: no write tool is available to the read_only profile', () => {
    const readOnly = CATALOG_TOOL_NAMES.filter(
      (name) => getToolSpec(name).minProfile === 'read_only',
    );
    for (const name of readOnly) expect(getToolSpec(name).risk).toBe('read');
    expect(readOnly.length).toBeGreaterThanOrEqual(13);
  });

  it('prompt catalog is consistent', () => {
    expect(PROMPT_DEFINITIONS.length).toBeGreaterThan(0);
    expect(promptIntegrity(PROMPT_DEFINITIONS.map((definition) => definition.name))).toEqual([]);
  });
});

describe('permissions', () => {
  it('parses, formats and checks permission bits', () => {
    const bits =
      PERMISSION_BITS.ADMINISTRATOR |
      PERMISSION_BITS.SEND_MESSAGES |
      PERMISSION_BITS.MANAGE_CHANNELS;
    expect(parsePermissionBits(formatPermissionBits(bits))).toBe(bits);
    expect(hasPermissions(bits, PERMISSION_BITS.SEND_MESSAGES)).toBe(true);
    expect(missingPermissionNames(bits, [PERMISSION_BITS.BAN_MEMBERS])).toEqual(['BAN_MEMBERS']);
    expect(missingPermissionNames(bits, [PERMISSION_BITS.MANAGE_CHANNELS])).toEqual([]);
    expect(hasPermissions(0n, PERMISSION_BITS.VIEW_CHANNEL)).toBe(false);
  });
});
