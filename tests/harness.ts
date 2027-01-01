import type {
  DiscordChannel,
  DiscordGuild,
  DiscordMessage,
  DiscordRestPort,
  DiscordUser,
  Principal,
  Profile,
  ToolName,
} from '@discord-mcp/contracts';
import { CATALOG_TOOL_NAMES } from '@discord-mcp/contracts';
import {
  createFakeRest,
  createSilentLogger,
  FakeClock,
  SequenceIds,
} from '@discord-mcp/contracts/testing';
import { createMemoryStorage } from '@discord-mcp/storage';
import { ConfirmationService, PolicyEngine } from '@discord-mcp/policy';
import { AuditService } from '@discord-mcp/audit';
import { AnalyticsService } from '@discord-mcp/analytics';
import { AutomationService } from '@discord-mcp/automation';
import { ALL_HANDLERS, PROMPT_DEFINITIONS, ResourceReader, ToolExecutor } from '@discord-mcp/core';

export const GUILD = '1';
export const CHANNEL = '2';

export const toolName = (suffix: string): string => {
  const name = `discord_${suffix}` as ToolName;
  if (!(CATALOG_TOOL_NAMES as readonly string[]).includes(name))
    throw new Error(`No tool named ${name}`);
  return name;
};

const message: DiscordMessage = {
  id: '50',
  channel_id: CHANNEL,
  guild_id: GUILD,
  author: {
    id: '99',
    username: 'test-bot',
    discriminator: '0',
    global_name: null,
    avatar: null,
    bot: true,
  },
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

export const fakeRest = (overrides: Partial<DiscordRestPort> = {}): DiscordRestPort =>
  createFakeRest({
    getBotIdentity: async () =>
      ({
        id: '99',
        username: 'test-bot',
        discriminator: '0',
        global_name: null,
        avatar: null,
        bot: true,
      }) as DiscordUser,
    getGuild: async () =>
      ({
        id: GUILD,
        name: 'Test Guild',
        icon: null,
        description: null,
        owner_id: '10',
        features: [],
        roles: [],
        mfa_level: 0,
        verification_level: 0,
        approximate_member_count: 42,
        approximate_presence_count: 7,
        joined_at: '2026-01-01T00:00:00.000Z',
      }) as unknown as DiscordGuild,
    getChannel: async () =>
      ({
        id: CHANNEL,
        name: 'general',
        type: 0,
        guild_id: GUILD,
        position: 0,
        nsfw: false,
        rate_limit_per_user: 0,
        topic: null,
      }) as unknown as DiscordChannel,
    getChannelMemberPermissions: async () => 8n,
    getGuildMemberPermissions: async () => 8n,
    listGuildChannels: async () =>
      [
        { id: CHANNEL, name: 'general', type: 0, guild_id: GUILD, position: 0 },
      ] as unknown as Awaited<ReturnType<DiscordRestPort['listGuildChannels']>>,
    getMessage: async () => message,
    sendMessage: async () => message,
    getUser: async (userId: string) =>
      ({ id: userId, username: 'somebody', global_name: 'Somebody' }) as unknown as DiscordUser,
    listDmChannels: async () =>
      [
        { id: '500', type: 1, recipients: [{ id: '7', username: 'dm-user' }] },
      ] as unknown as Awaited<ReturnType<DiscordRestPort['listDmChannels']>>,
    createDm: async (recipientId: string) =>
      ({
        id: '500',
        type: 1,
        recipients: [{ id: recipientId, username: 'dm-user' }],
      }) as unknown as Awaited<ReturnType<DiscordRestPort['createDm']>>,
    leaveGuild: async () => undefined,
    pruneMembers: async () => ({ pruned: 0 }) as never,
    bulkDeleteMessages: async () => undefined,
    deleteRole: async () => undefined,
    crosspostMessage: async () => message,
    followChannel: async () => ({ webhook_id: '900' }) as never,
    addReaction: async () => undefined,
    removeReaction: async () => undefined,
    getRateLimitHealth: async () => ({
      bucketCount: 0,
      exhaustedBuckets: 0,
      globallyLimited: false,
      nextResetAt: null,
    }),
    ...overrides,
  });

export interface HarnessOptions {
  readonly profile?: Profile;
  readonly rest?: Partial<DiscordRestPort>;
  readonly allowedGuilds?: readonly string[];
  readonly allowedChannels?: readonly string[];
  readonly moderation?: boolean;
  readonly flags?: {
    readonly messageContent?: boolean;
    readonly guildMembers?: boolean;
    readonly moderation?: boolean;
    readonly directMessages?: boolean;
    readonly webhooks?: boolean;
  };
}

export function harness(options: HarnessOptions = {}) {
  const storage = createMemoryStorage();
  const clock = new FakeClock('2026-11-23T12:00:00.000Z');
  const logger = createSilentLogger();
  const ids = new SequenceIds('confirmation-seq');
  const flags = {
    messageContent: options.flags?.messageContent ?? false,
    guildMembers: options.flags?.guildMembers ?? false,
    moderation: options.moderation ?? options.flags?.moderation ?? false,
    directMessages: options.flags?.directMessages ?? false,
    webhooks: options.flags?.webhooks ?? false,
  };
  const policy = new PolicyEngine({
    config: {
      defaultProfile: options.profile ?? 'community_ops',
      enforceGuildAllowlist: true,
      allowedGuildIds: new Set(options.allowedGuilds ?? [GUILD]),
      allowedChannelIds: new Set(options.allowedChannels ?? [CHANNEL]),
      featureFlags: flags,
      massMentionMode: 'deny',
    },
    guildConfig: storage.guildConfig,
    principalPolicy: storage.principalPolicy,
    logger,
  });
  const audit = new AuditService({ store: storage.audit, clock, ids, logger, retentionDays: 90 });
  const analytics = new AnalyticsService({ store: storage.analytics, clock, logger });
  const automation = new AutomationService({
    store: storage.automationJobs,
    clock,
    ids,
    logger,
    maxScheduleAheadHours: 720,
  });
  const confirmations = new ConfirmationService({
    approvals: storage.approvals,
    clock,
    ids,
    ttlSeconds: 120,
  });
  const rest = fakeRest(options.rest);
  const executor = new ToolExecutor({
    handlers: ALL_HANDLERS,
    policy,
    confirmations,
    audit,
    analytics,
    automation,
    rest,
    ids,
    clock,
    logger,
    flags,
    storage,
  });
  const principal: Principal = { id: 'local', kind: 'local', scopes: ['*'] };
  const resources = new ResourceReader({
    rest,
    policy,
    audit,
    analytics,
    automation,
    clock,
    profile: options.profile ?? 'community_ops',
    flags,
  });
  return {
    storage,
    clock,
    logger,
    ids,
    audit,
    analytics,
    automation,
    executor,
    principal,
    resources,
    rest,
    confirmations,
    policy,
  };
}

export interface Envelope {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
  confirmation?: {
    token: string;
    changes?: { field: string; after: string }[];
    warnings?: string[];
  };
}

export const tokenOf = (envelope: Envelope): string => {
  if (!envelope.confirmation) throw new Error('expected a confirmation challenge');
  return envelope.confirmation.token;
};

export const PROMPTS = PROMPT_DEFINITIONS;
