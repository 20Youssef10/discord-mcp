import type { HandlerEntry } from './executor.ts';
import { readHandlers } from './handlers-read.ts';
import { extraHandlers } from './handlers-extra.ts';
import { writeHandlers } from './handlers-write.ts';
import { playbookHandlers } from './handlers-playbooks.ts';
import { automodHandlers } from './handlers-automod.ts';
import { communityHandlers } from './handlers-community.ts';

/** All tool handlers, in catalog order. */
export const ALL_HANDLERS: readonly HandlerEntry[] = [
  ...readHandlers,
  ...writeHandlers,
  ...extraHandlers,
  ...playbookHandlers,
  ...automodHandlers,
  ...communityHandlers,
].sort((a, b) => a.spec.name.localeCompare(b.spec.name));

export * from './executor.ts';
export * from './permission-preflight.ts';
export * from './role-guards.ts';
export * from './challenge.ts';
export * from './handlers-read.ts';
export * from './handlers-extra.ts';
export * from './handlers-write.ts';
export * from './handlers-playbooks.ts';
export * from './handlers-automod.ts';
export * from './handlers-community.ts';
export * from './resources.ts';
export * from './runner.ts';
export * from './time.ts';
export * from './views.ts';
