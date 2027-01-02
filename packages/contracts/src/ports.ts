/**
 * Ports: the interfaces the core depends on. Nothing in `core` knows how these are implemented
 * (HTTP to Discord, SQLite, in-memory maps); tests swap them for fakes.
 */
import type {
  DiscordAuditLog,
  DiscordBan,
  DiscordChannel,
  DiscordGuild,
  DiscordMember,
  DiscordMessage,
  DiscordPartialGuild,
  DiscordPinnedMessage,
  DiscordRole,
  DiscordScheduledEvent,
  DiscordThreadMember,
  DiscordUser,
  GatewayBotInfo,
} from './discord-types.ts';
import type { Profile, RiskLevel, ToolDecision, ToolResult } from './types.ts';

// ---------------------------------------------------------------------------
// Small infrastructure ports
// ---------------------------------------------------------------------------

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface Logger {
  readonly level: LogLevel;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(bindings: LogFields): Logger;
}

export interface Clock {
  now(): Date;
  /** Current time as an ISO 8601 string in UTC. */
  nowIso(): string;
}

export interface IdGenerator {
  newId(): string;
}

// ---------------------------------------------------------------------------
// Discord REST port (the only way the core talks to Discord)
// ---------------------------------------------------------------------------

export interface EmbedInput {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  author?: { name: string; url?: string };
  footer?: { text: string };
  thumbnail?: { url: string };
  image?: { url: string };
}

/**
 * Mirrors Discord's `allowed_mentions`. The policy layer decides what may be non-empty.
 * `parse` and explicit `users`/`roles` targets are mutually exclusive: the policy may omit
 * `parse` entirely when an explicit allow-list is present, so it is optional here.
 */
export interface AllowedMentions {
  parse?: ('users' | 'everyone' | 'roles')[];
  users?: string[];
  roles?: string[];
  repliedUser?: boolean;
}

export interface SendMessageParams {
  channelId: string;
  content?: string;
  embeds?: EmbedInput[];
  allowedMentions: AllowedMentions;
  replyToMessageId?: string;
}

export type ChannelKind = 'text' | 'announcement' | 'voice' | 'stage' | 'forum' | 'category';

export interface CreateChannelBody {
  name: string;
  type: ChannelKind;
  topic?: string;
  parentId?: string;
  position?: number;
  rateLimitPerUser?: number;
  nsfw?: boolean;
  userLimit?: number;
  bitrate?: number;
}

export interface EditChannelBody {
  name?: string;
  topic?: string | null;
  parentId?: string | null;
  position?: number;
  rateLimitPerUser?: number;
  nsfw?: boolean;
  userLimit?: number;
  bitrate?: number;
  /** Threads only. */
  archived?: boolean;
  /** Threads only. */
  locked?: boolean;
}

export interface CreateRoleBody {
  name: string;
  /** Decimal bitfield string built from permission names by the core. */
  permissions?: string;
  color?: number;
  hoist?: boolean;
  mentionable?: boolean;
}

export interface EditRoleBody {
  name?: string;
  permissions?: string;
  color?: number | null;
  hoist?: boolean;
  mentionable?: boolean;
}

export interface CreateScheduledEventBody {
  name: string;
  description?: string;
  entityType: 1 | 2 | 3;
  channelId?: string;
  location?: string;
  scheduledStartTime: string;
  scheduledEndTime?: string;
  privacyLevel?: 2;
}

export interface EditScheduledEventBody {
  name?: string;
  /** null clears the description. */
  description?: string | null;
  channelId?: string;
  /** null clears an external location. */
  location?: string | null;
  scheduledStartTime?: string;
  /** null removes the end time. */
  scheduledEndTime?: string | null;
  status?: 1 | 2 | 3 | 4;
  entityType?: 1 | 2 | 3;
}

/** REST client self-report for `discord://server/status`; never contains tokens. */
export interface RateLimitHealth {
  /** Distinct rate-limit buckets the client has seen. */
  readonly bucketCount: number;
  /** Buckets whose budget is exhausted until their reset time. */
  readonly exhaustedBuckets: number;
  readonly globallyLimited: boolean;
  /** When the earliest exhausted bucket or the global lock frees up; null when nothing is waiting. */
  readonly nextResetAt: string | null;
}

export interface DiscordRestPort {
  getBotIdentity(): Promise<DiscordUser>;
  getUser(userId: string): Promise<DiscordUser>;
  listDmChannels(): Promise<DiscordChannel[]>;
  createDm(recipientId: string): Promise<DiscordChannel>;
  leaveGuild(guildId: string): Promise<void>;
  pruneMembers(
    guildId: string,
    body: { days: number; includeRoles?: readonly string[]; reason?: string },
  ): Promise<{ pruned: number }>;
  bulkDeleteMessages(
    channelId: string,
    messageIds: readonly string[],
    reason?: string,
  ): Promise<void>;
  deleteRole(guildId: string, roleId: string, reason?: string): Promise<void>;
  crosspostMessage(channelId: string, messageId: string): Promise<DiscordMessage>;
  followChannel(
    sourceChannelId: string,
    targetChannelId: string,
    reason?: string,
  ): Promise<{ webhook_id: string }>;
  addReaction(channelId: string, messageId: string, emoji: string): Promise<void>;
  removeReaction(channelId: string, messageId: string, emoji: string): Promise<void>;
  listBotGuilds(params?: {
    limit?: number;
    before?: string;
    after?: string;
    withCounts?: boolean;
  }): Promise<DiscordPartialGuild[]>;
  getGuild(guildId: string, params?: { withCounts?: boolean }): Promise<DiscordGuild>;
  getAuditLog(
    guildId: string,
    params: {
      limit?: number;
      userId?: string;
      actionType?: number;
      before?: string;
      after?: string;
    },
  ): Promise<DiscordAuditLog>;
  /** Computed guild-level permissions of a member, as a bitfield. */
  getGuildMemberPermissions(guildId: string, userId: string): Promise<bigint>;
  /** Computed permissions of a member in a channel (overwrites applied). */
  getChannelMemberPermissions(channelId: string, userId: string): Promise<bigint>;

  listGuildChannels(guildId: string): Promise<DiscordChannel[]>;
  getChannel(channelId: string): Promise<DiscordChannel>;
  createGuildChannel(
    guildId: string,
    body: CreateChannelBody,
    reason?: string,
  ): Promise<DiscordChannel>;
  editChannel(channelId: string, body: EditChannelBody, reason?: string): Promise<DiscordChannel>;
  deleteChannel(channelId: string, reason?: string): Promise<void>;

  listMessages(
    channelId: string,
    params: { limit?: number; before?: string; after?: string; around?: string },
  ): Promise<DiscordMessage[]>;
  getMessage(channelId: string, messageId: string): Promise<DiscordMessage>;
  sendMessage(params: SendMessageParams): Promise<DiscordMessage>;
  editMessage(
    channelId: string,
    messageId: string,
    body: { content?: string; embeds?: EmbedInput[]; allowedMentions?: AllowedMentions },
  ): Promise<DiscordMessage>;
  deleteMessage(channelId: string, messageId: string, reason?: string): Promise<void>;
  createThread(params: {
    channelId: string;
    name: string;
    messageId?: string;
    type?: 10 | 11 | 12;
    autoArchiveDuration?: 60 | 1440 | 4320 | 10080;
    rateLimitPerUser?: number;
  }): Promise<DiscordChannel>;
  pinMessage(channelId: string, messageId: string): Promise<void>;
  unpinMessage(channelId: string, messageId: string): Promise<void>;
  /** Paginated pin list; `before` is a pinned-at ISO timestamp. */
  listPinnedMessages(
    channelId: string,
    params?: { limit?: number; before?: string },
  ): Promise<{ items: DiscordPinnedMessage[]; hasMore: boolean }>;
  /** All currently active (public, private and forum) threads of a guild. */
  listActiveGuildThreads(guildId: string): Promise<{
    threads: DiscordChannel[];
    members: DiscordThreadMember[];
  }>;
  /** Users who reacted with one emoji; `after` is a user-ID cursor. */
  listMessageReactions(
    channelId: string,
    messageId: string,
    emoji: string,
    params?: { limit?: number; after?: string },
  ): Promise<DiscordUser[]>;
  /** Users interested in a scheduled event; `after` is a user-ID cursor. */
  listScheduledEventUsers(
    guildId: string,
    eventId: string,
    params?: { limit?: number; after?: string; withMember?: boolean },
  ): Promise<
    {
      user: DiscordUser;
      member?: { nick?: string | null; roles?: string[]; joined_at?: string | null };
    }[]
  >;

  listGuildBans(
    guildId: string,
    params?: { limit?: number; before?: string; after?: string },
  ): Promise<DiscordBan[]>;
  getGuildBan(guildId: string, userId: string): Promise<DiscordBan>;
  /** Count of members Discord would remove; the read counterpart of `pruneMembers`. */
  countGuildPrune(
    guildId: string,
    params: { days: number; includeRoles?: readonly string[] },
  ): Promise<{ pruned: number }>;

  /** Local rate-limiter snapshot for the status resource; makes no Discord call. */
  getRateLimitHealth(): Promise<RateLimitHealth>;

  getGuildMember(guildId: string, userId: string): Promise<DiscordMember>;
  listGuildMembers(
    guildId: string,
    params?: { limit?: number; after?: string },
  ): Promise<DiscordMember[]>;
  listGuildRoles(guildId: string): Promise<DiscordRole[]>;
  createGuildRole(guildId: string, body: CreateRoleBody, reason?: string): Promise<DiscordRole>;
  editGuildRole(
    guildId: string,
    roleId: string,
    body: EditRoleBody,
    reason?: string,
  ): Promise<DiscordRole>;
  addMemberRole(guildId: string, userId: string, roleId: string, reason?: string): Promise<void>;
  removeMemberRole(guildId: string, userId: string, roleId: string, reason?: string): Promise<void>;
  timeoutMember(
    guildId: string,
    userId: string,
    untilIso: string | null,
    reason?: string,
  ): Promise<void>;
  kickMember(guildId: string, userId: string, reason?: string): Promise<void>;
  banMember(
    guildId: string,
    userId: string,
    params?: { deleteMessageSeconds?: number; reason?: string },
  ): Promise<void>;
  unbanMember(guildId: string, userId: string): Promise<void>;

  listScheduledEvents(
    guildId: string,
    params?: { withUserCount?: boolean },
  ): Promise<DiscordScheduledEvent[]>;
  getScheduledEvent(guildId: string, eventId: string): Promise<DiscordScheduledEvent>;
  createScheduledEvent(
    guildId: string,
    body: CreateScheduledEventBody,
  ): Promise<DiscordScheduledEvent>;
  editScheduledEvent(
    guildId: string,
    eventId: string,
    body: EditScheduledEventBody,
  ): Promise<DiscordScheduledEvent>;
  deleteScheduledEvent(guildId: string, eventId: string): Promise<void>;

  /** AutoMod rules: raw Discord v10 objects with snake_case fields. */
  listAutomodRules(guildId: string): Promise<Record<string, unknown>[]>;
  getAutomodRule(guildId: string, ruleId: string): Promise<Record<string, unknown>>;
  createAutomodRule(
    guildId: string,
    body: Record<string, unknown>,
    reason?: string,
  ): Promise<Record<string, unknown>>;
  editAutomodRule(
    guildId: string,
    ruleId: string,
    body: Record<string, unknown>,
    reason?: string,
  ): Promise<Record<string, unknown>>;
  deleteAutomodRule(guildId: string, ruleId: string, reason?: string): Promise<void>;

  // ---- Phase 3 community & safety ---------------------------------------------------------

  putChannelPermission(
    channelId: string,
    targetId: string,
    body: { type: 0 | 1; allow?: string; deny?: string },
    reason?: string,
  ): Promise<void>;
  deleteChannelPermission(channelId: string, targetId: string, reason?: string): Promise<void>;
  patchGuildMember(
    guildId: string,
    userId: string,
    body: { nick?: string | null; mute?: boolean; deaf?: boolean; channel_id?: string | null },
    reason?: string,
  ): Promise<void>;
  listArchivedThreads(
    channelId: string,
    kind: 'public' | 'private',
    params?: { limit?: number; before?: string },
  ): Promise<{ threads: DiscordChannel[]; has_more: boolean }>;
  updateThread(
    channelId: string,
    body: {
      name?: string;
      archived?: boolean;
      locked?: boolean;
      auto_archive_duration?: 60 | 1440 | 4320 | 10080;
      rate_limit_per_user?: number | null;
    },
  ): Promise<DiscordChannel>;
  createForumPost(
    channelId: string,
    body: {
      thread_name: string;
      content?: string;
      embeds?: EmbedInput[];
      applied_tags?: string[];
      auto_archive_duration?: 60 | 1440 | 4320 | 10080;
    },
  ): Promise<DiscordChannel>;
  createPollMessage(
    channelId: string,
    body: {
      question: string;
      answers: string[];
      duration_hours: number;
      allow_multiselect?: boolean;
    },
  ): Promise<DiscordMessage>;
  endPoll(channelId: string, messageId: string): Promise<void>;
  getPollVoters(
    channelId: string,
    messageId: string,
    answerId: number,
    params?: { limit?: number; after?: string },
  ): Promise<{ users: DiscordUser[]; has_more: boolean }>;
  listChannelInvites(channelId: string): Promise<Record<string, unknown>[]>;
  listGuildInvites(guildId: string): Promise<Record<string, unknown>[]>;
  createInvite(
    channelId: string,
    body: { max_age_seconds?: number; max_uses?: number; temporary?: boolean; unique?: boolean },
    reason?: string,
  ): Promise<Record<string, unknown>>;
  deleteInvite(code: string, reason?: string): Promise<void>;
  listChannelWebhooks(channelId: string): Promise<Record<string, unknown>[]>;
  listGuildWebhooks(guildId: string): Promise<Record<string, unknown>[]>;
  createChannelWebhook(
    channelId: string,
    body: { name: string; avatar?: string },
    reason?: string,
  ): Promise<Record<string, unknown>>;
  deleteWebhook(webhookId: string, reason?: string): Promise<void>;
  listGuildEmojis(guildId: string): Promise<Record<string, unknown>[]>;
  listGuildStickers(guildId: string): Promise<Record<string, unknown>[]>;

  getGatewayBot(): Promise<GatewayBotInfo>;
}

// ---------------------------------------------------------------------------
// Storage port
// ---------------------------------------------------------------------------

export type AnalyticsSource = 'app_interaction' | 'gateway_event' | 'discord_api';

export interface GuildConfig {
  guildId: string;
  enabled: boolean;
  profile: Profile;
  allowedChannelIds: string[];
  settings: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PrincipalPolicy {
  principalId: string;
  /** A guild id, or `*` for every guild. */
  guildId: string | '*';
  scopes: string[];
  deniedTools: string[];
  createdAt: string;
  expiresAt: string | null;
}

export interface AuditEvent {
  eventId: string;
  occurredAt: string;
  principalId: string;
  toolName: string;
  guildId: string | null;
  resourceId: string | null;
  riskLevel: RiskLevel;
  decision: ToolDecision;
  result: ToolResult;
  discordStatus: number | null;
  correlationId: string;
  metadata: Record<string, unknown>;
  /** Hash of the previous audit row; null for the first row of the chain. */
  prevHash?: string | null;
  /** SHA-256 over the row content and prevHash; tamper evidence for the audit trail. */
  rowHash?: string;
}

export interface AuditQueryFilter {
  guildId?: string;
  principalId?: string;
  toolName?: string;
  /** Only events at or after this ISO time. */
  fromIso?: string;
  limit: number;
}

export interface AnalyticsPointInput {
  guildId: string;
  /** UTC day as `YYYY-MM-DD`. */
  dayUtc: string;
  metricName: string;
  source: AnalyticsSource;
  value: number;
  updatedAt: string;
}

export type AnalyticsPoint = AnalyticsPointInput;

export type JobStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** The validated announcement stored with a job. Same rules as `discord_send_message`. */
export interface AnnouncementPayload {
  content: string;
  embeds: EmbedInput[];
  allowedMentions: AllowedMentions;
}

/** Bounded recurrence for a scheduled announcement; `cron` uses local wall-clock time. */
export interface RecurrenceSpec {
  readonly kind: 'cron' | 'interval_hours';
  /** 5-field cron: `minute hour day-of-month month day-of-week`. */
  readonly expression?: string;
  readonly intervalHours?: number;
  /** IANA timezone name, e.g. `Europe/London`. */
  readonly timezone: string;
  readonly maxRuns?: number;
  readonly endsAt?: string;
}

/** Link to a Discord Scheduled Event with a relative offset (negative = before the event). */
export interface EventBinding {
  readonly eventId: string;
  readonly offsetMinutes: number;
  /** Event start time when the job was created; used to detect reschedules. */
  readonly originalStartTime: string;
}

export interface AutomationJob {
  jobId: string;
  guildId: string;
  channelId: string;
  createdBy: string;
  /** Credential kind and scopes of the creator, re-checked when the job runs. */
  createdByKind: 'local' | 'static' | 'oidc';
  createdByScopes: string[];
  runAt: string;
  status: JobStatus;
  payload: AnnouncementPayload;
  idempotencyKey: string;
  attemptCount: number;
  /** Number of occurrences delivered for a recurring job (0 for one-shot jobs). */
  runCount: number;
  lastErrorCode: string | null;
  recurrence?: RecurrenceSpec;
  eventBinding?: EventBinding;
  createdAt: string;
  updatedAt: string;
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';

export interface ApprovalRequest {
  approvalId: string;
  principalId: string;
  toolName: string;
  resourceFingerprint: string;
  expiresAt: string;
  status: ApprovalStatus;
  createdAt: string;
}

export interface GuildConfigStore {
  get(guildId: string): Promise<GuildConfig | null>;
  list(): Promise<GuildConfig[]>;
  upsert(config: GuildConfig): Promise<void>;
}

export interface PrincipalPolicyStore {
  listForPrincipal(principalId: string): Promise<PrincipalPolicy[]>;
  upsert(policy: PrincipalPolicy): Promise<void>;
  delete(principalId: string, guildId: string | '*'): Promise<void>;
}

export interface AuditStore {
  append(event: AuditEvent): Promise<void>;
  query(filter: AuditQueryFilter): Promise<AuditEvent[]>;
  /** Hash of the most recently appended row, or null when the audit trail is empty. */
  lastHash(): Promise<string | null>;
  /** All rows in insertion order, for hash-chain verification and export. */
  all(): Promise<AuditEvent[]>;
  /** Deletes events older than the cutoff; returns how many were removed. */
  purgeBefore(cutoffIso: string): Promise<number>;
}

export interface AnalyticsStore {
  /** Adds `value` to the (guild, day, metric, source) cell, creating it when missing. */
  add(point: AnalyticsPointInput): Promise<void>;
  /** Overwrites the cell (used for snapshots). */
  set(point: AnalyticsPointInput): Promise<void>;
  query(params: {
    guildId: string;
    fromDay: string;
    toDay: string;
    sources?: AnalyticsSource[];
  }): Promise<AnalyticsPoint[]>;
  /** Writes several cells together, atomically where the adapter supports transactions. */
  setMany(points: readonly AnalyticsPointInput[]): Promise<void>;
  purgeBefore(cutoffDay: string): Promise<number>;
}

export interface AutomationJobStore {
  /** Inserts the job; a duplicate idempotency key is not an error and returns the existing job. */
  insert(job: AutomationJob): Promise<{ inserted: boolean; job: AutomationJob }>;
  get(jobId: string): Promise<AutomationJob | null>;
  list(filter: { guildId?: string; status?: JobStatus; limit: number }): Promise<AutomationJob[]>;
  /** Updates the job; when `options.ifStatus` is given, only updates a row currently in that status. */
  update(job: AutomationJob, options?: { ifStatus?: JobStatus }): Promise<boolean>;
  /** Atomically moves due `pending` jobs to `running` and returns them. */
  claimDue(nowIso: string, limit: number): Promise<AutomationJob[]>;
  /** Atomically moves a `pending` job to `cancelled`; returns null when it was not pending. */
  cancelPending(jobId: string, updatedAt: string): Promise<AutomationJob | null>;
  purgeTerminalBefore(cutoffIso: string): Promise<number>;
}

export interface ApprovalStore {
  insert(approval: ApprovalRequest): Promise<void>;
  get(approvalId: string): Promise<ApprovalRequest | null>;
  /** Lists approvals, optionally filtered by status, newest first. */
  list(status?: ApprovalStatus): Promise<ApprovalRequest[]>;
  /** Transitions a `pending` approval; returns false when it was no longer pending. */
  setStatus(approvalId: string, status: Exclude<ApprovalStatus, 'pending'>): Promise<boolean>;
  /** Atomically approves a pending, unexpired approval; false when used, expired or missing. */
  consume(approvalId: string, nowIso: string): Promise<boolean>;
  purgeExpired(nowIso: string): Promise<number>;
}

export interface QuotaCheck {
  readonly principalId: string;
  readonly actionGroup: string;
  readonly windowSeconds: number;
  readonly limit: number;
  readonly nowIso: string;
}

export interface QuotaDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly resetAt: string;
}

export interface ActionQuotaStore {
  /** Atomically consumes one unit of a principal's sliding-window quota. */
  consume(check: QuotaCheck): Promise<QuotaDecision>;
}

export interface StoragePort {
  readonly kind: 'memory' | 'sqlite' | 'postgres';
  readonly quotas: ActionQuotaStore;
  readonly guildConfig: GuildConfigStore;
  readonly principalPolicy: PrincipalPolicyStore;
  readonly audit: AuditStore;
  readonly analytics: AnalyticsStore;
  readonly automationJobs: AutomationJobStore;
  readonly approvals: ApprovalStore;
  close(): Promise<void>;
}
