/** Composition root: wires storage, Discord client, policy, audit, analytics, automation and the executor. */
import { RandomIds, SystemClock, createMetrics } from '@discord-mcp/observability';
import type { Clock, IdGenerator, Logger, Principal, StoragePort } from '@discord-mcp/contracts';
import {
  createMemoryStorage,
  createPostgresStorage,
  createSqliteStorage,
} from '@discord-mcp/storage';
import { DiscordRestClient } from '@discord-mcp/discord-rest';
import { AuditService } from '@discord-mcp/audit';
import { AnalyticsService } from '@discord-mcp/analytics';
import { AlertWebhook, AutomationService } from '@discord-mcp/automation';
import { ConfirmationService, PolicyEngine } from '@discord-mcp/policy';
import {
  ALL_HANDLERS,
  AutomationRunner,
  DailySnapshots,
  ResourceReader,
  ToolExecutor,
  PROMPT_DEFINITIONS,
  configureTextSanitizer,
} from '@discord-mcp/core';
import type { Config } from './config.ts';

/** Per-service counts from one retention sweep; used for structured logging. */
export interface RetentionSummary {
  readonly audit: number;
  readonly analytics: number;
  readonly automation: number;
  readonly approvals: number;
}

export interface Container {
  readonly config: Config;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly metrics: ReturnType<typeof createMetrics>;
  readonly storage: StoragePort;
  readonly rest: DiscordRestClient;
  readonly policy: PolicyEngine;
  readonly audit: AuditService;
  readonly analytics: AnalyticsService;
  readonly automation: AutomationService;
  readonly executor: ToolExecutor;
  readonly runner: AutomationRunner;
  readonly snapshots: DailySnapshots;
  readonly resources: ResourceReader;
  readonly localPrincipal: Principal;
  readonly prompts: typeof PROMPT_DEFINITIONS;
  readonly runRetention: () => Promise<RetentionSummary>;
  readonly close: () => Promise<void>;
}

export async function createContainer(
  config: Config,
  logger: Logger,
  overrides: { storage?: StoragePort; clock?: Clock; rest?: DiscordRestClient } = {},
): Promise<Container> {
  const clock = overrides.clock ?? new SystemClock();
  const ids = new RandomIds();
  const metrics = createMetrics();
  const storage =
    overrides.storage ??
    (config.postgresUrl
      ? await createPostgresStorage(config.postgresUrl)
      : config.storagePath && config.storagePath !== ':memory:'
        ? await createSqliteStorage(config.storagePath)
        : createMemoryStorage());
  const rest =
    overrides.rest ??
    new DiscordRestClient({
      token: config.botToken,
      clock,
      logger,
      cacheTtlMs: config.permissionCacheSeconds * 1000,
    });
  const flags = {
    messageContent: config.messageContent,
    guildMembers: config.guildMembers,
    moderation: config.enableModeration,
    directMessages: config.enableDirectMessages,
    webhooks: config.enableWebhooks,
  };
  const policy = new PolicyEngine({
    config: {
      defaultProfile: config.defaultProfile,
      enforceGuildAllowlist: config.enforceGuildAllowlist,
      allowedGuildIds: config.allowedGuildIds,
      allowedChannelIds: config.allowedChannelIds,
      featureFlags: flags,
      massMentionMode: config.massMentionMode,
    },
    guildConfig: storage.guildConfig,
    principalPolicy: storage.principalPolicy,
    logger,
    clock,
  });
  const audit = new AuditService({
    store: storage.audit,
    clock,
    ids,
    logger,
    retentionDays: config.auditRetentionDays,
    metrics,
  });
  const analytics = new AnalyticsService({ store: storage.analytics, clock, logger });
  const automation = new AutomationService({
    store: storage.automationJobs,
    clock,
    ids,
    logger,
    maxScheduleAheadHours: config.automation.maxScheduleAheadHours,
  });
  const alerts = config.alertWebhook
    ? new AlertWebhook({ ...config.alertWebhook, clock, logger })
    : undefined;
  configureTextSanitizer(config.sanitizeUntrustedText);
  const confirmations = new ConfirmationService({
    approvals: storage.approvals,
    clock,
    ids,
    ttlSeconds: config.confirmationTtlSeconds,
  });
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
    alerts,
    quotas: config.quotas,
    confirmationMode: config.confirmationMode,
    approvalTtlSeconds: config.approvalTtlSeconds,
  });
  const runner = new AutomationRunner({
    automation,
    policy,
    rest,
    analytics,
    audit,
    logger,
    clock,
    alerts,
  });
  const snapshots = new DailySnapshots({ rest, analytics, logger, clock });
  const resources = new ResourceReader({
    rest,
    policy,
    audit,
    analytics,
    automation,
    clock,
    profile: config.defaultProfile,
    flags,
  });
  const localPrincipal: Principal = {
    id: config.localPrincipalId,
    kind: 'local',
    scopes: config.localScopes,
    displayName: 'local operator',
  };
  return {
    config,
    logger,
    clock,
    ids,
    metrics,
    storage,
    rest,
    policy,
    audit,
    analytics,
    automation,
    executor,
    runner,
    snapshots,
    resources,
    localPrincipal,
    prompts: PROMPT_DEFINITIONS,
    runRetention: async (): Promise<RetentionSummary> => {
      // Purge every store that accumulates rows. Automation reuses the audit
      // retention window (both default to 90 days); approvals expire on their own
      // timestamps. A failure here is surfaced to the single scheduler tick, which
      // logs it without aborting due-job processing.
      const [auditCount, analyticsCount, automationCount, approvalsCount] = await Promise.all([
        audit.purgeExpired(),
        analytics.purgeExpired(config.analyticsRetentionDays),
        automation.purgeExpired(config.auditRetentionDays),
        storage.approvals.purgeExpired(clock.nowIso()),
      ]);
      return {
        audit: auditCount,
        analytics: analyticsCount,
        automation: automationCount,
        approvals: approvalsCount,
      };
    },
    close: async () => {
      await storage.close();
    },
  };
}
