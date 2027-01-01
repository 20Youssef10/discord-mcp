import type { ToolName } from '../types.ts';
import { TOOL_NAMES } from '../types.ts';
import type { ToolSpec } from './common.ts';
import * as analytics from './analytics.ts';
import * as auditQuery from './audit-query.ts';
import * as account from './account.ts';
import * as automod from './automod.ts';
import * as automation from './automation.ts';
import * as channels from './channels.ts';
import * as community from './community.ts';
import * as events from './events.ts';
import * as guilds from './guilds.ts';
import * as members from './members.ts';
import * as messages from './messages.ts';
import * as moderation from './moderation.ts';
import * as playbooks from './playbooks.ts';
import * as roles from './roles.ts';

const SPEC_MODULES = [
  account,
  automod,
  guilds,
  channels,
  community,
  messages,
  members,
  roles,
  moderation,
  events,
  analytics,
  automation,
  playbooks,
  auditQuery,
] as const;

function isToolSpec(value: unknown): value is ToolSpec {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'name' in value &&
    'input' in value &&
    'output' in value &&
    'risk' in value
  );
}

/** Every tool, sorted by name so tools/list is deterministic. */
export const TOOL_CATALOG: readonly ToolSpec[] = SPEC_MODULES.flatMap((mod) =>
  Object.values(mod).filter(isToolSpec),
).sort((a, b) => a.name.localeCompare(b.name));

export function getToolSpec(name: string): ToolSpec | undefined {
  return TOOL_CATALOG.find((spec) => spec.name === name);
}

/** Names in catalog order (alphabetical). */
export const CATALOG_TOOL_NAMES: readonly ToolName[] = TOOL_CATALOG.map((spec) => spec.name);

/** Problems found in the catalog; empty when it is consistent with `TOOL_NAMES`. Used by tests. */
export function catalogIntegrity(): string[] {
  const problems: string[] = [];
  const seen = new Map<string, number>();
  for (const spec of TOOL_CATALOG) seen.set(spec.name, (seen.get(spec.name) ?? 0) + 1);
  for (const [name, count] of seen)
    if (count > 1) problems.push(`duplicate tool ${name} (${count})`);
  for (const name of TOOL_NAMES) if (!seen.has(name)) problems.push(`missing tool ${name}`);
  for (const name of seen.keys())
    if (!(TOOL_NAMES as readonly string[]).includes(name)) {
      problems.push(`tool ${name} is not in TOOL_NAMES`);
    }
  for (const spec of TOOL_CATALOG) {
    if (spec.name !== (TOOL_CATALOG.find((other) => other.name >= spec.name) ?? spec).name) {
      problems.push(`catalog is not sorted at ${spec.name}`);
    }
  }
  return problems;
}

/**
 * Problems in a prompt catalog: empty or duplicate names. Takes names as an argument so contracts
 * stays independent of the package that defines the prompts. Used by tests.
 */
export function promptIntegrity(names: readonly string[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, number>();
  for (const name of names) {
    if (name.trim().length === 0) problems.push('empty prompt name');
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  for (const [name, count] of seen)
    if (count > 1) problems.push(`duplicate prompt ${name} (${count})`);
  return problems;
}

export {
  account,
  analytics,
  automod,
  auditQuery,
  automation,
  channels,
  events,
  guilds,
  members,
  messages,
  moderation,
  playbooks,
  roles,
};
export * from './analytics.ts';
export * from './automod.ts';
export * from './account.ts';
export * from './audit-actions.ts';
export * from './audit-query.ts';
export * from './automation.ts';
export * from './channels.ts';
export * from './community.ts';
export * from './common.ts';
export * from './events.ts';
export * from './guilds.ts';
export * from './members.ts';
export * from './messages.ts';
export * from './moderation.ts';
export * from './playbooks.ts';
export * from './roles.ts';
