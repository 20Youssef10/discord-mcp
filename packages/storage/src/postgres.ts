/**
 * PostgreSQL storage adapter behind `StoragePort` (multi-replica HTTP deployments).
 *
 * `pg` is loaded dynamically so SQLite-only deployments never open a socket or load the driver.
 * All tables are created with `CREATE TABLE IF NOT EXISTS` on first use; timestamps stay ISO 8601
 * strings to match the SQLite adapter and the port contracts exactly.
 */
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
  JobStatus,
  PrincipalPolicy,
  PrincipalPolicyStore,
  StoragePort,
} from '@discord-mcp/contracts';

export interface PgQueryable {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

export interface PostgresStorageOptions {
  /** Connection string or an already-created pg Pool (for tests and custom pool settings). */
  readonly connectionString?: string;
  readonly pool?: PgQueryable;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guild_config (
  guild_id TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL,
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
  metadata TEXT NOT NULL,
  prev_hash TEXT,
  row_hash TEXT
);
CREATE TABLE IF NOT EXISTS analytics_point (
  guild_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  source TEXT NOT NULL,
  value DOUBLE PRECISION NOT NULL,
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
  recurrence TEXT,
  event_binding TEXT,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (guild_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS approval_request (
  approval_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  resource_fingerprint TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS quota_window (
  principal_id TEXT NOT NULL,
  action_group TEXT NOT NULL,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (principal_id, action_group)
);
`;

const str = (value: unknown): string => String(value ?? '');
const strOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const jsonArray = (value: unknown): string[] => JSON.parse(str(value)) as string[];

function guildConfigFromRow(row: Record<string, unknown>): GuildConfig {
  return {
    guildId: str(row.guild_id),
    enabled: row.enabled === true || row.enabled === 'true',
    profile: str(row.profile) as GuildConfig['profile'],
    allowedChannelIds: jsonArray(row.allowed_channel_ids),
    settings: JSON.parse(str(row.settings)) as Record<string, unknown>,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}
function policyFromRow(row: Record<string, unknown>): PrincipalPolicy {
  return {
    principalId: str(row.principal_id),
    guildId: str(row.guild_id),
    scopes: jsonArray(row.scopes),
    deniedTools: jsonArray(row.denied_tools),
    createdAt: str(row.created_at),
    expiresAt: strOrNull(row.expires_at),
  };
}
function auditFromRow(row: Record<string, unknown>): AuditEvent {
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
    discordStatus: row.discord_status === null ? null : Number(row.discord_status),
    correlationId: str(row.correlation_id),
    metadata: JSON.parse(str(row.metadata)) as Record<string, unknown>,
    ...(row.prev_hash !== null && row.prev_hash !== undefined
      ? { prevHash: String(row.prev_hash) }
      : {}),
    ...(row.row_hash !== null && row.row_hash !== undefined
      ? { rowHash: String(row.row_hash) }
      : {}),
  };
}
function pointFromRow(row: Record<string, unknown>): AnalyticsPoint {
  return {
    guildId: str(row.guild_id),
    dayUtc: str(row.day_utc),
    metricName: str(row.metric_name),
    source: str(row.source) as AnalyticsPoint['source'],
    value: Number(row.value),
    updatedAt: str(row.updated_at),
  };
}
function jobFromRow(row: Record<string, unknown>): AutomationJob {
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
function approvalFromRow(row: Record<string, unknown>): ApprovalRequest {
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

export class PostgresStorage implements StoragePort {
  readonly kind = 'postgres' as const;
  private readonly db: PgQueryable;

  constructor(db: PgQueryable) {
    this.db = db;
  }

  static async connect(connectionString: string): Promise<PostgresStorage> {
    // `pg` is a dependency, but loading it lazily keeps SQLite-only deployments from pulling a
    // driver (and esbuild's CJS shim) into every bundle at startup.
    // eslint-disable-next-line no-restricted-syntax -- deliberate lazy load, see comment above
    const { Pool } = await import('pg');
    const storage = new PostgresStorage(new Pool({ connectionString }) as unknown as PgQueryable);
    await storage.migrate();
    return storage;
  }

  async migrate(): Promise<void> {
    await this.db.query(SCHEMA);
  }

  readonly guildConfig: GuildConfigStore = {
    get: async (guildId) => {
      const result = await this.db.query('SELECT * FROM guild_config WHERE guild_id = $1', [
        guildId,
      ]);
      const row = result.rows[0];
      return row ? guildConfigFromRow(row) : null;
    },
    list: async () =>
      (await this.db.query('SELECT * FROM guild_config ORDER BY guild_id')).rows.map(
        guildConfigFromRow,
      ),
    upsert: async (config) => {
      await this.db.query(
        `INSERT INTO guild_config (guild_id, enabled, profile, allowed_channel_ids, settings, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (guild_id) DO UPDATE SET enabled = EXCLUDED.enabled, profile = EXCLUDED.profile,
           allowed_channel_ids = EXCLUDED.allowed_channel_ids, settings = EXCLUDED.settings,
           updated_at = EXCLUDED.updated_at`,
        [
          config.guildId,
          config.enabled,
          config.profile,
          JSON.stringify(config.allowedChannelIds),
          JSON.stringify(config.settings),
          config.createdAt,
          config.updatedAt,
        ],
      );
    },
  };

  readonly principalPolicy: PrincipalPolicyStore = {
    listForPrincipal: async (principalId) =>
      (
        await this.db.query(
          'SELECT * FROM principal_policy WHERE principal_id = $1 ORDER BY guild_id',
          [principalId],
        )
      ).rows.map(policyFromRow),
    upsert: async (policy) => {
      await this.db.query(
        `INSERT INTO principal_policy (principal_id, guild_id, scopes, denied_tools, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (principal_id, guild_id) DO UPDATE SET scopes = EXCLUDED.scopes,
           denied_tools = EXCLUDED.denied_tools, expires_at = EXCLUDED.expires_at`,
        [
          policy.principalId,
          policy.guildId,
          JSON.stringify(policy.scopes),
          JSON.stringify(policy.deniedTools),
          policy.createdAt,
          policy.expiresAt,
        ],
      );
    },
    delete: async (principalId, guildId) => {
      await this.db.query(
        'DELETE FROM principal_policy WHERE principal_id = $1 AND guild_id = $2',
        [principalId, guildId],
      );
    },
  };

  readonly audit: AuditStore = {
    append: async (event) => {
      await this.db.query(
        `INSERT INTO audit_event (event_id, occurred_at, principal_id, tool_name, guild_id, resource_id,
           risk_level, decision, result, discord_status, correlation_id, metadata, prev_hash, row_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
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
        ],
      );
    },
    query: async (filter: AuditQueryFilter) => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      const add = (clause: string, value: unknown) => {
        params.push(value);
        clauses.push(clause.replace('?', `$${params.length}`));
      };
      if (filter.guildId) add('guild_id = ?', filter.guildId);
      if (filter.principalId) add('principal_id = ?', filter.principalId);
      if (filter.toolName) add('tool_name = ?', filter.toolName);
      if (filter.fromIso) add('occurred_at >= ?', filter.fromIso);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(filter.limit ?? 100);
      return (
        await this.db.query(
          `SELECT * FROM audit_event ${where} ORDER BY occurred_at DESC, event_id DESC LIMIT $${params.length}`,
          params,
        )
      ).rows.map(auditFromRow);
    },
    lastHash: async () => {
      const result = await this.db.query(
        'SELECT row_hash FROM audit_event WHERE row_hash IS NOT NULL ORDER BY occurred_at DESC, event_id DESC LIMIT 1',
      );
      const row = result.rows[0];
      return row ? String(row.row_hash) : null;
    },
    all: async () =>
      (
        await this.db.query('SELECT * FROM audit_event ORDER BY occurred_at ASC, event_id ASC')
      ).rows.map(auditFromRow),
    purgeBefore: async (cutoffIso) => {
      const result = await this.db.query('DELETE FROM audit_event WHERE occurred_at < $1', [
        cutoffIso,
      ]);
      return result.rowCount ?? 0;
    },
  };

  readonly analytics: AnalyticsStore = {
    add: async (point: AnalyticsPointInput) => {
      await this.db.query(
        `INSERT INTO analytics_point (guild_id, day_utc, metric_name, source, value, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (guild_id, day_utc, metric_name, source)
         DO UPDATE SET value = analytics_point.value + EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [point.guildId, point.dayUtc, point.metricName, point.source, point.value, point.updatedAt],
      );
    },
    set: async (point) => {
      await this.db.query(
        `INSERT INTO analytics_point (guild_id, day_utc, metric_name, source, value, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (guild_id, day_utc, metric_name, source)
         DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [point.guildId, point.dayUtc, point.metricName, point.source, point.value, point.updatedAt],
      );
    },
    setMany: async (points) => {
      for (const point of points) {
        await this.db.query(
          `INSERT INTO analytics_point (guild_id, day_utc, metric_name, source, value, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (guild_id, day_utc, metric_name, source)
           DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
          [
            point.guildId,
            point.dayUtc,
            point.metricName,
            point.source,
            point.value,
            point.updatedAt,
          ],
        );
      }
    },
    query: async (params) => {
      const sources = params.sources ?? ['app_interaction', 'gateway_event', 'discord_api'];
      if (sources.length === 0) return [];
      const placeholders = sources.map((_, index) => `$${index + 4}`).join(',');
      return (
        await this.db.query(
          `SELECT * FROM analytics_point
           WHERE guild_id = $1 AND day_utc >= $2 AND day_utc <= $3 AND source IN (${placeholders})
           ORDER BY day_utc, metric_name`,
          [params.guildId, params.fromDay, params.toDay, ...sources],
        )
      ).rows.map(pointFromRow);
    },
    purgeBefore: async (cutoffDay) => {
      const result = await this.db.query('DELETE FROM analytics_point WHERE day_utc < $1', [
        cutoffDay,
      ]);
      return result.rowCount ?? 0;
    },
  };

  readonly automationJobs: AutomationJobStore = {
    insert: async (job) => {
      await this.db.query(
        `INSERT INTO automation_job (job_id, guild_id, channel_id, created_by, created_by_kind,
           created_by_scopes, run_at, status, payload, idempotency_key, attempt_count, last_error_code,
           recurrence, event_binding, run_count, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (guild_id, idempotency_key) DO NOTHING`,
        [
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
        ],
      );
      const stored = await this.db.query(
        'SELECT * FROM automation_job WHERE guild_id = $1 AND idempotency_key = $2',
        [job.guildId, job.idempotencyKey],
      );
      const row = stored.rows[0];
      return {
        inserted: row ? String(row.job_id) === job.jobId : true,
        job: row ? jobFromRow(row) : structuredClone(job),
      };
    },
    get: async (jobId) => {
      const result = await this.db.query('SELECT * FROM automation_job WHERE job_id = $1', [jobId]);
      return result.rows[0] ? jobFromRow(result.rows[0]) : null;
    },
    list: async (filter) => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.guildId) {
        params.push(filter.guildId);
        clauses.push(`guild_id = $${params.length}`);
      }
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      params.push(filter.limit ?? 100);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      return (
        await this.db.query(
          `SELECT * FROM automation_job ${where} ORDER BY run_at ASC LIMIT $${params.length}`,
          params,
        )
      ).rows.map(jobFromRow);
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
      let sql = `UPDATE automation_job SET status=$1, run_at=$2, attempt_count=$3, last_error_code=$4,
        recurrence=$5, event_binding=$6, run_count=$7, updated_at=$8 WHERE job_id=$9`;
      if (options?.ifStatus) {
        params.push(options.ifStatus);
        sql += ` AND status=$${params.length}`;
      }
      const result = await this.db.query(sql, params);
      return (result.rowCount ?? 0) > 0;
    },
    claimDue: async (nowIso, limit) => {
      const result = await this.db.query(
        `UPDATE automation_job SET status = 'running', attempt_count = attempt_count + 1, updated_at = $1
         WHERE job_id IN (
           SELECT job_id FROM automation_job WHERE status = 'pending' AND run_at <= $1
           ORDER BY run_at ASC LIMIT $2 FOR UPDATE SKIP LOCKED
         ) RETURNING *`,
        [nowIso, limit],
      );
      return result.rows.map(jobFromRow).sort((a, b) => a.runAt.localeCompare(b.runAt));
    },
    cancelPending: async (jobId, updatedAt) => {
      const result = await this.db.query(
        "UPDATE automation_job SET status = 'cancelled', updated_at = $1 WHERE job_id = $2 AND status = 'pending' RETURNING *",
        [updatedAt, jobId],
      );
      return result.rows[0] ? jobFromRow(result.rows[0]) : null;
    },
    purgeTerminalBefore: async (cutoffIso) => {
      const result = await this.db.query(
        "DELETE FROM automation_job WHERE status NOT IN ('pending', 'running') AND updated_at < $1",
        [cutoffIso],
      );
      return result.rowCount ?? 0;
    },
  };

  readonly approvals: StoragePort['approvals'] = {
    insert: async (approval) => {
      await this.db.query(
        `INSERT INTO approval_request (approval_id, principal_id, tool_name, resource_fingerprint, expires_at, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          approval.approvalId,
          approval.principalId,
          approval.toolName,
          approval.resourceFingerprint,
          approval.expiresAt,
          approval.status,
          approval.createdAt,
        ],
      );
    },
    get: async (approvalId) => {
      const result = await this.db.query('SELECT * FROM approval_request WHERE approval_id = $1', [
        approvalId,
      ]);
      return result.rows[0] ? approvalFromRow(result.rows[0]) : null;
    },
    list: async (status) => {
      const result = status
        ? await this.db.query(
            'SELECT * FROM approval_request WHERE status = $1 ORDER BY created_at DESC',
            [status],
          )
        : await this.db.query('SELECT * FROM approval_request ORDER BY created_at DESC');
      return result.rows.map(approvalFromRow);
    },
    setStatus: async (approvalId, status) => {
      const result = await this.db.query(
        "UPDATE approval_request SET status = $1 WHERE approval_id = $2 AND status = 'pending'",
        [status, approvalId],
      );
      return (result.rowCount ?? 0) > 0;
    },
    consume: async (approvalId, nowIso) => {
      const result = await this.db.query(
        "UPDATE approval_request SET status = 'consumed' WHERE approval_id = $1 AND status IN ('pending','approved') AND expires_at > $2",
        [approvalId, nowIso],
      );
      return (result.rowCount ?? 0) > 0;
    },
    purgeExpired: async (nowIso) => {
      const result = await this.db.query('DELETE FROM approval_request WHERE expires_at < $1', [
        nowIso,
      ]);
      return result.rowCount ?? 0;
    },
  };

  readonly quotas: ActionQuotaStore = {
    consume: async (check) => {
      const nowMs = Date.parse(check.nowIso);
      const threshold = new Date(nowMs - check.windowSeconds * 1000).toISOString();
      const result = await this.db.query(
        `INSERT INTO quota_window (principal_id, action_group, window_start, count)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (principal_id, action_group) DO UPDATE SET
           count = CASE WHEN quota_window.window_start <= $4 THEN 1 ELSE quota_window.count + 1 END,
           window_start = CASE WHEN quota_window.window_start <= $4 THEN $3 ELSE quota_window.window_start END
         RETURNING window_start, count`,
        [check.principalId, check.actionGroup, check.nowIso, threshold],
      );
      const row = result.rows[0] ?? {};
      const startMs = Date.parse(String(row.window_start ?? check.nowIso));
      const count = Number(row.count ?? 1);
      return {
        allowed: count <= check.limit,
        remaining: Math.max(0, check.limit - count),
        resetAt: new Date(startMs + check.windowSeconds * 1000).toISOString(),
      };
    },
  };

  async close(): Promise<void> {
    const closable = this.db as unknown as { end?: () => Promise<void> };
    await closable.end?.();
  }
}

export async function createPostgresStorage(connectionString: string): Promise<StoragePort> {
  return PostgresStorage.connect(connectionString);
}

export type { JobStatus };
