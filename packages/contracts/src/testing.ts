/**
 * Test doubles shared by the packages' test suites. Nothing in `src/` outside tests imports this file.
 */
import type { Clock, DiscordRestPort, IdGenerator, Logger, LogFields } from './ports.ts';

export class FakeClock implements Clock {
  private value: number;

  constructor(startIso = '2026-01-01T00:00:00Z') {
    this.value = Date.parse(startIso);
  }

  now(): Date {
    return new Date(this.value);
  }

  nowIso(): string {
    return new Date(this.value).toISOString();
  }

  advance(milliseconds: number): void {
    this.value += milliseconds;
  }

  set(iso: string): void {
    this.value = Date.parse(iso);
  }

  /** A timestamp `seconds` after the clock's start, for building fixtures. */
  isoAfter(seconds: number): string {
    return new Date(this.value + seconds * 1000).toISOString();
  }
}

export class SequenceIds implements IdGenerator {
  private counter = 0;
  private readonly prefix: string;

  constructor(prefix = 'id') {
    this.prefix = prefix;
  }

  newId(): string {
    this.counter += 1;
    return `${this.prefix}_${this.counter}`;
  }
}

const noop = (): void => undefined;

export function createSilentLogger(): Logger {
  const logger: Logger = {
    level: 'silent' as Logger['level'],
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
  };
  return logger;
}

const unstubbed = (method: string) => (): Promise<never> =>
  Promise.reject(new Error(`fake Discord REST: "${method}" was not stubbed`));

/**
 * Every method of the REST port, in port declaration order. `satisfies` rejects names that are not
 * on the port; the guard below rejects the opposite case (a new port method left out of this list).
 */
const REST_METHOD_NAMES = [
  'getBotIdentity',
  'getUser',
  'listDmChannels',
  'createDm',
  'leaveGuild',
  'pruneMembers',
  'bulkDeleteMessages',
  'deleteRole',
  'crosspostMessage',
  'followChannel',
  'addReaction',
  'removeReaction',
  'listBotGuilds',
  'getGuild',
  'getAuditLog',
  'getGuildMemberPermissions',
  'getChannelMemberPermissions',
  'listGuildChannels',
  'getChannel',
  'createGuildChannel',
  'editChannel',
  'deleteChannel',
  'listMessages',
  'getMessage',
  'sendMessage',
  'editMessage',
  'deleteMessage',
  'createThread',
  'pinMessage',
  'unpinMessage',
  'listPinnedMessages',
  'listActiveGuildThreads',
  'listMessageReactions',
  'listScheduledEventUsers',
  'listGuildBans',
  'getGuildBan',
  'countGuildPrune',
  'getRateLimitHealth',
  'getGuildMember',
  'listGuildMembers',
  'listGuildRoles',
  'createGuildRole',
  'editGuildRole',
  'addMemberRole',
  'removeMemberRole',
  'timeoutMember',
  'kickMember',
  'banMember',
  'unbanMember',
  'listScheduledEvents',
  'getScheduledEvent',
  'createScheduledEvent',
  'editScheduledEvent',
  'deleteScheduledEvent',
  'listAutomodRules',
  'getAutomodRule',
  'createAutomodRule',
  'editAutomodRule',
  'deleteAutomodRule',
  'putChannelPermission',
  'deleteChannelPermission',
  'patchGuildMember',
  'listArchivedThreads',
  'updateThread',
  'createForumPost',
  'createPollMessage',
  'endPoll',
  'getPollVoters',
  'listChannelInvites',
  'listGuildInvites',
  'createInvite',
  'deleteInvite',
  'listChannelWebhooks',
  'listGuildWebhooks',
  'createChannelWebhook',
  'deleteWebhook',
  'listGuildEmojis',
  'listGuildStickers',
  'getGatewayBot',
] as const satisfies readonly (keyof DiscordRestPort)[];

type MissingRestMethods = Exclude<keyof DiscordRestPort, (typeof REST_METHOD_NAMES)[number]>;
// Compile-time exhaustiveness guard: adding a method to DiscordRestPort breaks this assignment
// unless it is also added to REST_METHOD_NAMES.
const assertAllRestMethodsStubbed: Record<MissingRestMethods, never> = {};

/** Every method rejects until a test overrides it, so an unexpected Discord call fails loudly. */
export function createFakeRest(overrides: Partial<DiscordRestPort> = {}): DiscordRestPort {
  const rest: Record<string, unknown> = {};
  for (const name of REST_METHOD_NAMES) rest[name] = unstubbed(name);
  // The guard is an empty object today; spreading it keeps the exhaustiveness check in use.
  return Object.assign(rest, assertAllRestMethodsStubbed, overrides) as unknown as DiscordRestPort;
}

export type { LogFields };
