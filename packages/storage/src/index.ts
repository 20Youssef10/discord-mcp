/**
 * Storage adapters behind `StoragePort`: in-memory (tests, ephemeral runs) and SQLite
 * (`node:sqlite`, built into Node 22.13+). Both run the same contract test suite.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  ActionQuotaStore,
  AnalyticsPoint,
  AnalyticsPointInput,
  AnalyticsStore,
  ApprovalRequest,
  AuditEvent,
  AuditQueryFilter,
  AuditStore,
  AutomationJob,
  AutomationJobStore,
  GuildConfig,
  GuildConfigStore,
  PrincipalPolicy,
  PrincipalPolicyStore,
  StoragePort,
} from '@discord-mcp/contracts';

const MIGRATIONS: readonly { readonly id: number; readonly name: string; readonly sql: string }[] =
  [
    {
      id: 1,
      name: 'initial schema',
      sql: `
CREATE TABLE IF NOT EXISTS guild_config (
  guild_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL,
  profile TEXT NOT NULL,
  allowed_channel_ids TEXT NOT NULL,
  settings TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS principal_policy (
  principal_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  scopes TEXT NOT NULL,
  denied_tools TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  PRIMARY KEY (principal_id, guild_id)
);
CREATE TABLE IF NOT EXISTS audit_event (
  event_id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  guild_id TEXT,
  resource_id TEXT,
  risk_level TEXT NOT NULL,
  decision TEXT NOT NULL,
  result TEXT NOT NULL,
  discord_status INTEGER,
  correlation_id TEXT NOT NULL,
  metadata TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_event_time ON audit_event (occurred_at);
CREATE TABLE IF NOT EXISTS analytics_point (
  guild_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  source TEXT NOT NULL,
  value REAL NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, day_utc, metric_name, source)
);
CREATE TABLE IF NOT EXISTS automation_job (
  job_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_by_kind TEXT NOT NULL,
  created_by_scopes TEXT NOT NULL,
  run_at TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  attempt_count INTEGER NOT NULL,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (guild_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS automation_job_due ON automation_job (status, run_at);
CREATE TABLE IF NOT EXISTS approval_request (
  approval_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  resource_fingerprint TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
    },
    {
      id: 2,
      name: 'recurring and event-linked announcements',
      sql: `
ALTER TABLE automation_job ADD COLUMN recurrence TEXT;
ALTER TABLE automation_job ADD COLUMN event_binding TEXT;
ALTER TABLE automation_job ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0;
`,
    },
    {
      id: 3,
      name: 'per-principal action quotas and audit hash chain',
      sql: `
CREATE TABLE IF NOT EXISTS quota_window (
  principal_id TEXT NOT NULL,
  action_group TEXT NOT NULL,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (principal_id, action_group)
);
ALTER TABLE audit_event ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_event ADD COLUMN row_hash TEXT;
CREATE INDEX IF NOT EXISTS audit_event_chain ON audit_event (occurred_at, event_id);
`,
    },
  ];

// ---------------------------------------------------------------------------
// Shared row helpers
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const str = (value: unknown): string => String(value ?? '');
const strOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const bool = (value: unknown): boolean => value === 1 || value === true;
const jsonArray = (value: unknown): string[] => JSON.parse(str(value)) as string[];

function guildConfigFromRow(row: Row): GuildConfig {
  return {
    guildId: str(row.guild_id),
    enabled: bool(row.enabled),
    profile: str(row.profile) as GuildConfig['profile'],
    allowedChannelIds: jsonArray(row.allowed_channel_ids),
    settings: JSON.parse(str(row.settings)) as Record<string, unknown>,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function policyFromRow(row: Row): PrincipalPolicy {
  return {
    principalId: str(row.principal_id),
    guildId: str(row.guild_id),
    scopes: jsonArray(row.scopes),
    deniedTools: jsonArray(row.denied_tools),
    createdAt: str(row.created_at),
    expiresAt: strOrNull(row.expires_at),
  };
}

function auditFromRow(row: Row): AuditEvent {
  return {
    eventId: str(row.event_id),
    occurredAt: str(row.occurred_at),
    principalId: str(row.principal_id),
    toolName: str(row.tool_name),
    guildId: strOrNull(row.guild_id),
    resourceId: strOrNull(row.resource_id),
    riskLevel: str(row.risk_level) as AuditEvent['riskLevel'],
    decision: str(row.decision) as AuditEvent['decision'],
    result: str(row.result) as AuditEvent['result'],
    discordStatus: (row.discord_status as number | null) ?? null,
    correlationId: str(row.correlation_id),
    metadata: JSON.parse(str(row.metadata)) as Record<string, unknown>,
    ...(row.prev_hash !== undefined && row.prev_hash !== null
      ? { prevHash: String(row.prev_hash) }
      : {}),
    ...(row.row_hash !== undefined && row.row_hash !== null
      ? { rowHash: String(row.row_hash) }
      : {}),
  };
}

function jobFromRow(row: Row): AutomationJob {
  return {
    jobId: str(row.job_id),
    guildId: str(row.guild_id),
    channelId: str(row.channel_id),
    createdBy: str(row.created_by),
    createdByKind: str(row.created_by_kind) as AutomationJob['createdByKind'],
    createdByScopes: jsonArray(row.created_by_scopes),
    runAt: str(row.run_at),
    status: str(row.status) as AutomationJob['status'],
    payload: JSON.parse(str(row.payload)) as AutomationJob['payload'],
    idempotencyKey: str(row.idempotency_key),
    attemptCount: Number(row.attempt_count ?? 0),
    runCount: Number(row.run_count ?? 0),
    lastErrorCode: strOrNull(row.last_error_code),
    ...(row.recurrence
      ? { recurrence: JSON.parse(str(row.recurrence)) as AutomationJob['recurrence'] }
      : {}),
    ...(row.event_binding
      ? { eventBinding: JSON.parse(str(row.event_binding)) as AutomationJob['eventBinding'] }
      : {}),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function approvalFromRow(row: Row): ApprovalRequest {
  return {
    approvalId: str(row.approval_id),
    principalId: str(row.principal_id),
    toolName: str(row.tool_name),
    resourceFingerprint: str(row.resource_fingerprint),
    expiresAt: str(row.expires_at),
    status: str(row.status) as ApprovalRequest['status'],
    createdAt: str(row.created_at),
  };
}

function pointFromRow(row: Row): AnalyticsPoint {
  return {
    guildId: str(row.guild_id),
    dayUtc: str(row.day_utc),
    metricName: str(row.metric_name),
    source: str(row.source) as AnalyticsPoint['source'],
    value: Number(row.value ?? 0),
    updatedAt: str(row.updated_at),
  };
}

const isTerminal = (status: string): boolean => status !== 'pending' && status !== 'running';
/** Soft caps keep long-lived in-memory adapters bounded when retention never runs. */
const MAX_MEMORY_POINTS = 100_000;
const MAX_MEMORY_JOBS = 10_000;
const MAX_MEMORY_APPROVALS = 10_000;
const jobKey = (job: { guildId: string; idempotencyKey: string }): string =>
  `${job.guildId}\u0000${job.idempotencyKey}`;
const policyKey = (principalId: string, guildId: string): string =>
  `${principalId}\u0000${guildId}`;
const pointKey = (p: {
  guildId: string;
  dayUtc: string;
  metricName: string;
  source: string;
}): string => `${p.guildId}|${p.dayUtc}|${p.metricName}|${p.source}`;

// ---------------------------------------------------------------------------
// In-memory adapter
// ---------------------------------------------------------------------------

class MemoryStorage implements StoragePort {
  readonly kind = 'memory' as const;
  private guilds = new Map<string, GuildConfig>();
  private policies = new Map<string, PrincipalPolicy>();
  private auditEvents: AuditEvent[] = [];
  private points = new Map<string, AnalyticsPoint>();
  private jobs = new Map<string, AutomationJob>();
  private jobsByKey = new Map<string, string>();
  private approvalRows = new Map<string, ApprovalRequest>();
  private quotaWindows = new Map<string, { startMs: number; count: number }>();

  readonly quotas: ActionQuotaStore = {
    consume: async (check) => {
      const nowMs = Date.parse(check.nowIso);
      const key = `${check.principalId}|${check.actionGroup}`;
      const existing = this.quotaWindows.get(key);
      const startMs =
        existing && nowMs - existing.startMs < check.windowSeconds * 1000
          ? existing.startMs
          : nowMs;
      const count = startMs === existing?.startMs ? existing.count : 0;
      const resetAt = new Date(startMs + check.windowSeconds * 1000).toISOString();
      if (count >= check.limit) {
        return { allowed: false, remaining: 0, resetAt };
      }
      this.quotaWindows.set(key, { startMs, count: count + 1 });
      return { allowed: true, remaining: check.limit - count - 1, resetAt };
    },
  };

  readonly guildConfig: GuildConfigStore = {
    get: async (guildId) => structuredClone(this.guilds.get(guildId) ?? null),
    list: async () => structuredClone([...this.guilds.values()]),
    upsert: async (config) => {
      this.guilds.set(config.guildId, structuredClone(config));
    },
  };

  readonly principalPolicy: PrincipalPolicyStore = {
    listForPrincipal: async (principalId) =>
      structuredClone(
        [...this.policies.values()].filter((policy) => policy.principalId === principalId),
      ),
    upsert: async (policy) => {
      this.policies.set(policyKey(policy.principalId, policy.guildId), structuredClone(policy));
    },
    delete: async (principalId, guildId) => {
      this.policies.delete(policyKey(principalId, guildId));
    },
  };

  readonly audit: AuditStore = {
    append: async (event) => {
      this.auditEvents.push(structuredClone(event));
      if (this.auditEvents.length > 100_000)
        this.auditEvents.splice(0, this.auditEvents.length - 100_000);
    },
    query: async (filter: AuditQueryFilter) =>
      structuredClone(
        this.auditEvents
          .filter(
            (event) =>
              (!filter.guildId || event.guildId === filter.guildId) &&
              (!filter.principalId || event.principalId === filter.principalId) &&
              (!filter.toolName || event.toolName === filter.toolName) &&
              (!filter.fromIso || event.occurredAt >= filter.fromIso),
          )
          .sort(
            (a, b) =>
              b.occurredAt.localeCompare(a.occurredAt) || b.eventId.localeCompare(a.eventId),
          )
          .slice(0, filter.limit),
      ),
    lastHash: async () => this.auditEvents[this.auditEvents.length - 1]?.rowHash ?? null,
    all: async () => structuredClone(this.auditEvents),
    purgeBefore: async (cutoffIso) => {
      const before = this.auditEvents.length;
      this.auditEvents = this.auditEvents.filter((event) => event.occurredAt >= cutoffIso);
      return before - this.auditEvents.length;
    },
  };

  readonly analytics: AnalyticsStore = {
    add: async (point: AnalyticsPointInput) => {
      const key = pointKey(point);
      const previous = this.points.get(key);
      this.points.set(key, { ...point, value: (previous?.value ?? 0) + point.value });
      this.trimPoints();
    },
    set: async (point: AnalyticsPointInput) => {
      this.points.set(pointKey(point), { ...point });
      this.trimPoints();
    },
    setMany: async (points) => {
      for (const point of points) this.points.set(pointKey(point), { ...point });
      this.trimPoints();
    },
    query: async (params) =>
      structuredClone(
        [...this.points.values()].filter(
          (point) =>
            point.guildId === params.guildId &&
            point.dayUtc >= params.fromDay &&
            point.dayUtc <= params.toDay &&
            (!params.sources || params.sources.includes(point.source)),
        ),
      ),
    purgeBefore: async (cutoffDay) => {
      let removed = 0;
      for (const [key, point] of this.points) {
        if (point.dayUtc < cutoffDay) {
          this.points.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
  };

  private trimPoints(): void {
    while (this.points.size > MAX_MEMORY_POINTS) {
      let oldestKey: string | null = null;
      let oldestAt = '';
      for (const [key, point] of this.points) {
        if (oldestKey === null || point.updatedAt < oldestAt) {
          oldestKey = key;
          oldestAt = point.updatedAt;
        }
      }
      if (oldestKey === null) break;
      this.points.delete(oldestKey);
    }
  }

  readonly automationJobs: AutomationJobStore = {
    insert: async (job) => {
      const key = jobKey(job);
      const existingId = this.jobsByKey.get(key);
      if (existingId) {
        const existing = this.jobs.get(existingId);
        if (existing) return { inserted: false, job: structuredClone(existing) };
      }
      this.jobs.set(job.jobId, structuredClone(job));
      this.jobsByKey.set(key, job.jobId);
      this.trimJobs();
      return { inserted: true, job: structuredClone(job) };
    },
    get: async (jobId) => structuredClone(this.jobs.get(jobId) ?? null),
    list: async (filter) =>
      structuredClone(
        [...this.jobs.values()]
          .filter(
            (job) =>
              (!filter.guildId || job.guildId === filter.guildId) &&
              (!filter.status || job.status === filter.status),
          )
          .sort((a, b) => a.runAt.localeCompare(b.runAt))
          .slice(0, filter.limit),
      ),
    update: async (job, options) => {
      const existing = this.jobs.get(job.jobId);
      if (options?.ifStatus && existing?.status !== options.ifStatus) return false;
      this.jobs.set(job.jobId, structuredClone(job));
      return true;
    },
    claimDue: async (nowIso, limit) => {
      const due = [...this.jobs.values()]
        .filter((job) => job.status === 'pending' && job.runAt <= nowIso)
        .sort((a, b) => a.runAt.localeCompare(b.runAt))
        .slice(0, limit);
      const claimed: AutomationJob[] = [];
      for (const job of due) {
        const updated: AutomationJob = {
          ...job,
          status: 'running',
          attemptCount: job.attemptCount + 1,
          updatedAt: nowIso,
        };
        this.jobs.set(job.jobId, updated);
        claimed.push(structuredClone(updated));
      }
      return claimed;
    },
    cancelPending: async (jobId, updatedAt) => {
      const job = this.jobs.get(jobId);
      if (!job || job.status !== 'pending') return null;
      const updated: AutomationJob = { ...job, status: 'cancelled', updatedAt };
      this.jobs.set(jobId, updated);
      return structuredClone(updated);
    },
    purgeTerminalBefore: async (cutoffIso) => {
      let removed = 0;
      for (const [key, job] of this.jobs) {
        if (isTerminal(job.status) && job.updatedAt < cutoffIso) {
          this.jobs.delete(key);
          this.jobsByKey.delete(jobKey(job));
          removed += 1;
        }
      }
      return removed;
    },
  };

  private trimJobs(): void {
    while (this.jobs.size > MAX_MEMORY_JOBS) {
      let oldestKey: string | null = null;
      let oldestAt = '';
      for (const [key, job] of this.jobs) {
        if (oldestKey === null || job.updatedAt < oldestAt) {
          oldestKey = key;
          oldestAt = job.updatedAt;
        }
      }
      if (oldestKey === null) break;
      const removed = this.jobs.get(oldestKey);
      this.jobs.delete(oldestKey);
      if (removed) this.jobsByKey.delete(jobKey(removed));
    }
  }

  readonly approvals: StoragePort['approvals'] = {
    insert: async (approval) => {
      this.approvalRows.set(approval.approvalId, structuredClone(approval));
      while (this.approvalRows.size > MAX_MEMORY_APPROVALS) {
        const oldest = [...this.approvalRows.values()].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        )[0];
        if (!oldest) break;
        this.approvalRows.delete(oldest.approvalId);
      }
    },
    get: async (approvalId) => structuredClone(this.approvalRows.get(approvalId) ?? null),
    list: async (status) =>
      structuredClone(
        [...this.approvalRows.values()]
          .filter((approval) => !status || approval.status === status)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      ),
    setStatus: async (approvalId, status) => {
      const approval = this.approvalRows.get(approvalId);
      if (!approval || approval.status !== 'pending') return false;
      this.approvalRows.set(approvalId, { ...approval, status });
      return true;
    },
    consume: async (approvalId, nowIso) => {
      const approval = this.approvalRows.get(approvalId);
      if (
        !approval ||
        (approval.status !== 'pending' && approval.status !== 'approved') ||
        approval.expiresAt <= nowIso
      ) {
        return false;
      }
      this.approvalRows.set(approvalId, { ...approval, status: 'consumed' });
      return true;
    },
    purgeExpired: async (nowIso) => {
      let removed = 0;
      for (const [key, approval] of this.approvalRows) {
        if (approval.expiresAt < nowIso) {
          this.approvalRows.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
  };

  async close(): Promise<void> {
    // nothing to release
  }
}

// ---------------------------------------------------------------------------
// SQLite adapter
// ---------------------------------------------------------------------------

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

async function openDatabase(path: string): Promise<SqliteDatabase> {
  mkdirSync(dirname(path), { recursive: true });
  const module = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (file: string) => SqliteDatabase;
  };
  const db = new module.DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  return db;
}

function applyMigrations(db: SqliteDatabase): string[] {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
  );
  const applied: string[] = [];
  const done = new Set(
    (db.prepare('SELECT id FROM schema_migration').all() as Row[]).map((row) => Number(row.id)),
  );
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migration (id, name, applied_at) VALUES (?, ?, ?)').run(
        migration.id,
        migration.name,
        new Date().toISOString(),
      );
      db.exec('COMMIT');
      applied.push(migration.name);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // SQLite may have rolled the transaction back already; keep the original error.
      }
      throw error;
    }
  }
  return applied;
}

class SqliteStorage implements StoragePort {
  readonly kind = 'sqlite' as const;
  private readonly db: SqliteDatabase;
  private readonly statements = new Map<string, SqliteStatement>();

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  private stmt(sql: string): SqliteStatement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private rows(sql: string, ...params: unknown[]): Row[] {
    return this.stmt(sql).all(...params) as Row[];
  }

  private row(sql: string, ...params: unknown[]): Row | undefined {
    return this.stmt(sql).get(...params) as Row | undefined;
  }

  private run(sql: string, ...params: unknown[]): number {
    const result = this.stmt(sql).run(...params) as { changes?: number | bigint } | undefined;
    return Number(result?.changes ?? 0);
  }

  readonly guildConfig: GuildConfigStore = {
    get: async (guildId) => {
      const row = this.row('SELECT * FROM guild_config WHERE guild_id = ?', guildId);
      return row ? guildConfigFromRow(row) : null;
    },
    list: async () =>
      this.rows('SELECT * FROM guild_config ORDER BY guild_id').map(guildConfigFromRow),
    upsert: async (config) => {
      this.run(
        `INSERT INTO guild_config (guild_id, enabled, profile, allowed_channel_ids, settings, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET enabled = excluded.enabled, profile = excluded.profile,
           allowed_channel_ids = excluded.allowed_channel_ids, settings = excluded.settings, updated_at = excluded.updated_at`,
        config.guildId,
        config.enabled ? 1 : 0,
        config.profile,
        JSON.stringify(config.allowedChannelIds ?? []),
        JSON.stringify(config.settings ?? {}),
        config.createdAt ?? new Date().toISOString(),
        config.updatedAt ?? new Date().toISOString(),
      );
    },
  };

  readonly principalPolicy: PrincipalPolicyStore = {
    listForPrincipal: async (principalId) =>
      this.rows(
        'SELECT * FROM principal_policy WHERE principal_id = ? ORDER BY guild_id',
        principalId,
      ).map(policyFromRow),
    upsert: async (policy) => {
      this.run(
        `INSERT INTO principal_policy (principal_id, guild_id, scopes, denied_tools, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(principal_id, guild_id) DO UPDATE SET scopes = excluded.scopes,
           denied_tools = excluded.denied_tools, expires_at = excluded.expires_at`,
        policy.principalId,
        policy.guildId,
        JSON.stringify(policy.scopes),
        JSON.stringify(policy.deniedTools),
        policy.createdAt,
        policy.expiresAt,
      );
    },
    delete: async (principalId, guildId) => {
      this.run(
        'DELETE FROM principal_policy WHERE principal_id = ? AND guild_id = ?',
        principalId,
        guildId,
      );
    },
  };

  readonly audit: AuditStore = {
    append: async (event) => {
      this.run(
        `INSERT INTO audit_event (event_id, occurred_at, principal_id, tool_name, guild_id, resource_id, risk_level,
           decision, result, discord_status, correlation_id, metadata, prev_hash, row_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        event.eventId,
        event.occurredAt,
        event.principalId,
        event.toolName,
        event.guildId,
        event.resourceId,
        event.riskLevel,
        event.decision,
        event.result,
        event.discordStatus,
        event.correlationId,
        JSON.stringify(event.metadata),
        event.prevHash ?? null,
        event.rowHash ?? null,
      );
    },
    query: async (filter: AuditQueryFilter) => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.guildId) {
        clauses.push('guild_id = ?');
        params.push(filter.guildId);
      }
      if (filter.principalId) {
        clauses.push('principal_id = ?');
        params.push(filter.principalId);
      }
      if (filter.toolName) {
        clauses.push('tool_name = ?');
        params.push(filter.toolName);
      }
      if (filter.fromIso) {
        clauses.push('occurred_at >= ?');
        params.push(filter.fromIso);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(filter.limit ?? 100);
      return this.rows(
        `SELECT * FROM audit_event ${where} ORDER BY occurred_at DESC, event_id DESC LIMIT ?`,
        ...params,
      ).map(auditFromRow);
    },
    lastHash: async () => {
      const row = this.row(
        'SELECT row_hash FROM audit_event WHERE row_hash IS NOT NULL ORDER BY rowid DESC LIMIT 1',
      );
      return row ? String(row.row_hash) : null;
    },
    all: async () => this.rows('SELECT * FROM audit_event ORDER BY rowid ASC').map(auditFromRow),
    purgeBefore: async (cutoffIso) =>
      this.run('DELETE FROM audit_event WHERE occurred_at < ?', cutoffIso),
  };

  readonly analytics: AnalyticsStore = {
    add: async (point) => {
      this.run(
        `INSERT INTO analytics_point (guild_id, day_utc, metric_name, source, value, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id, day_utc, metric_name, source)
         DO UPDATE SET value = value + excluded.value, updated_at = excluded.updated_at`,
        point.guildId,
        point.dayUtc,
        point.metricName,
        point.source,
        point.value,
        point.updatedAt,
      );
    },
    set: async (point) => {
      this.run(
        `INSERT INTO analytics_point (guild_id, day_utc, metric_name, source, value, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id, day_utc, metric_name, source)
         DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        point.guildId,
        point.dayUtc,
        point.metricName,
        point.source,
        point.value,
        point.updatedAt,
      );
    },
    setMany: async (points) => {
      if (points.length === 0) return;
      this.db.exec('BEGIN');
      try {
        for (const point of points) {
          this.run(
            `INSERT INTO analytics_point (guild_id, day_utc, metric_name, source, value, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(guild_id, day_utc, metric_name, source)
             DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            point.guildId,
            point.dayUtc,
            point.metricName,
            point.source,
            point.value,
            point.updatedAt,
          );
        }
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Transaction may already be closed; surface the original error.
        }
        throw error;
      }
    },
    query: async (params) => {
      const sources =
        params.sources ?? (['app_interaction', 'gateway_event', 'discord_api'] as const);
      if (sources.length === 0) return [];
      return this.rows(
        `SELECT * FROM analytics_point
         WHERE guild_id = ? AND day_utc >= ? AND day_utc <= ?
           AND source IN (${sources.map(() => '?').join(',')})
         ORDER BY day_utc, metric_name`,
        params.guildId,
        params.fromDay,
        params.toDay,
        ...sources,
      ).map(pointFromRow);
    },
    purgeBefore: async (cutoffDay) =>
      this.run('DELETE FROM analytics_point WHERE day_utc < ?', cutoffDay),
  };

  readonly automationJobs: AutomationJobStore = {
    insert: async (job) => {
      const changes = this.run(
        `INSERT INTO automation_job (job_id, guild_id, channel_id, created_by, created_by_kind, created_by_scopes, run_at,
           status, payload, idempotency_key, attempt_count, last_error_code, recurrence, event_binding, run_count,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id, idempotency_key) DO NOTHING`,
        job.jobId,
        job.guildId,
        job.channelId,
        job.createdBy,
        job.createdByKind,
        JSON.stringify(job.createdByScopes),
        job.runAt,
        job.status,
        JSON.stringify(job.payload),
        job.idempotencyKey,
        job.attemptCount,
        job.lastErrorCode,
        job.recurrence ? JSON.stringify(job.recurrence) : null,
        job.eventBinding ? JSON.stringify(job.eventBinding) : null,
        job.runCount,
        job.createdAt,
        job.updatedAt,
      );
      const stored = this.row(
        'SELECT * FROM automation_job WHERE guild_id = ? AND idempotency_key = ?',
        job.guildId,
        job.idempotencyKey,
      );
      return { inserted: changes > 0, job: stored ? jobFromRow(stored) : structuredClone(job) };
    },
    get: async (jobId) => {
      const row = this.row('SELECT * FROM automation_job WHERE job_id = ?', jobId);
      return row ? jobFromRow(row) : null;
    },
    list: async (filter) => {
      const clauses = ['1 = 1'];
      const params: unknown[] = [];
      if (filter.guildId) {
        clauses.push('guild_id = ?');
        params.push(filter.guildId);
      }
      if (filter.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      params.push(filter.limit ?? 100);
      return this.rows(
        `SELECT * FROM automation_job WHERE ${clauses.join(' AND ')} ORDER BY run_at ASC LIMIT ?`,
        ...params,
      ).map(jobFromRow);
    },
    update: async (job, options) => {
      const params = [
        job.status,
        job.runAt,
        job.attemptCount,
        job.lastErrorCode,
        job.recurrence ? JSON.stringify(job.recurrence) : null,
        job.eventBinding ? JSON.stringify(job.eventBinding) : null,
        job.runCount,
        job.updatedAt,
        job.jobId,
      ];
      const changes = options?.ifStatus
        ? this.run(
            `UPDATE automation_job SET status = ?, run_at = ?, attempt_count = ?, last_error_code = ?,
               recurrence = ?, event_binding = ?, run_count = ?, updated_at = ?
             WHERE job_id = ? AND status = ?`,
            ...params,
            options.ifStatus,
          )
        : this.run(
            `UPDATE automation_job SET status = ?, run_at = ?, attempt_count = ?, last_error_code = ?,
               recurrence = ?, event_binding = ?, run_count = ?, updated_at = ?
             WHERE job_id = ?`,
            ...params,
          );
      return changes > 0;
    },
    claimDue: async (nowIso, limit) => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const rows = this.rows(
          `UPDATE automation_job SET status = 'running', attempt_count = attempt_count + 1, updated_at = ?
           WHERE job_id IN (
             SELECT job_id FROM automation_job WHERE status = 'pending' AND run_at <= ?
             ORDER BY run_at ASC LIMIT ?
           )
           RETURNING *`,
          nowIso,
          nowIso,
          limit,
        );
        this.db.exec('COMMIT');
        return rows.map(jobFromRow).sort((a, b) => a.runAt.localeCompare(b.runAt));
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Transaction may already be closed; surface the original error.
        }
        throw error;
      }
    },
    cancelPending: async (jobId, updatedAt) => {
      const changes = this.run(
        "UPDATE automation_job SET status = 'cancelled', updated_at = ? WHERE job_id = ? AND status = 'pending'",
        updatedAt,
        jobId,
      );
      if (changes === 0) return null;
      const row = this.row('SELECT * FROM automation_job WHERE job_id = ?', jobId);
      return row ? jobFromRow(row) : null;
    },
    purgeTerminalBefore: async (cutoffIso) =>
      this.run(
        "DELETE FROM automation_job WHERE status NOT IN ('pending', 'running') AND updated_at < ?",
        cutoffIso,
      ),
  };

  readonly approvals: StoragePort['approvals'] = {
    insert: async (approval) => {
      this.run(
        `INSERT INTO approval_request (approval_id, principal_id, tool_name, resource_fingerprint, expires_at, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        approval.approvalId,
        approval.principalId,
        approval.toolName,
        approval.resourceFingerprint,
        approval.expiresAt,
        approval.status,
        approval.createdAt,
      );
    },
    get: async (approvalId) => {
      const row = this.row('SELECT * FROM approval_request WHERE approval_id = ?', approvalId);
      return row ? approvalFromRow(row) : null;
    },
    list: async (status) => {
      const rows = status
        ? this.rows(
            'SELECT * FROM approval_request WHERE status = ? ORDER BY created_at DESC',
            status,
          )
        : this.rows('SELECT * FROM approval_request ORDER BY created_at DESC');
      return rows.map(approvalFromRow);
    },
    setStatus: async (approvalId, status) =>
      this.run(
        "UPDATE approval_request SET status = ? WHERE approval_id = ? AND status = 'pending'",
        status,
        approvalId,
      ) > 0,
    consume: async (approvalId, nowIso) =>
      this.run(
        "UPDATE approval_request SET status = 'consumed' WHERE approval_id = ? AND status IN ('pending', 'approved') AND expires_at > ?",
        approvalId,
        nowIso,
      ) > 0,
    purgeExpired: async (nowIso) =>
      this.run('DELETE FROM approval_request WHERE expires_at < ?', nowIso),
  };

  readonly quotas: ActionQuotaStore = {
    consume: async (check) => {
      const nowMs = Date.parse(check.nowIso);
      const resetAtOf = (startMs: number) =>
        new Date(startMs + check.windowSeconds * 1000).toISOString();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const row = this.row(
          'SELECT window_start, count FROM quota_window WHERE principal_id = ? AND action_group = ?',
          check.principalId,
          check.actionGroup,
        );
        let startMs = row ? Date.parse(String(row.window_start)) : nowMs;
        let count = row ? Number(row.count) : 0;
        if (!row || nowMs - startMs >= check.windowSeconds * 1000) {
          startMs = nowMs;
          count = 0;
        }
        const resetAt = resetAtOf(startMs);
        if (count >= check.limit) {
          this.db.exec('COMMIT');
          return { allowed: false, remaining: 0, resetAt };
        }
        this.run(
          `INSERT INTO quota_window (principal_id, action_group, window_start, count)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(principal_id, action_group)
           DO UPDATE SET window_start = excluded.window_start, count = excluded.count`,
          check.principalId,
          check.actionGroup,
          new Date(startMs).toISOString(),
          count + 1,
        );
        this.db.exec('COMMIT');
        return { allowed: true, remaining: check.limit - count - 1, resetAt };
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Transaction may already be closed; surface the original error.
        }
        throw error;
      }
    },
  };

  async close(): Promise<void> {
    this.db.close();
  }
}

export function createMemoryStorage(): StoragePort {
  return new MemoryStorage();
}

/** Opens (creating when needed) a SQLite file and applies pending migrations. */
export async function createSqliteStorage(path: string): Promise<StoragePort> {
  const db = await openDatabase(path);
  applyMigrations(db);
  return new SqliteStorage(db);
}

export { PostgresStorage, createPostgresStorage } from './postgres.ts';

/** Applies pending migrations only; used by `npm run storage:migrate`. */
export async function migrateSqlite(path: string): Promise<string[]> {
  const db = await openDatabase(path);
  try {
    return applyMigrations(db);
  } finally {
    db.close();
  }
}
