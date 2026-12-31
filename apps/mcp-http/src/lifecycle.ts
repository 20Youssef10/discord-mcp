/**
 * Testable lifecycle helpers for the HTTP app: periodic work, the one-shot job
 * runner, and graceful shutdown. Kept out of `index.ts` so importing them never
 * binds a port or starts a scheduler.
 */
import type * as http from 'node:http';
import type { Logger } from '@discord-mcp/contracts';
import type { Config, Container } from '@discord-mcp/runtime';

/** Hard ceiling for draining connections during shutdown. */
export const SHUTDOWN_TIMEOUT_MS = 5_000;

/** Retention is expensive: run it hourly rather than on every scheduler tick. */
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Resolves once every in-flight response has finished, or after `timeoutMs`.
 * `server.close()` alone only stops accepting new connections; awaiting its
 * callback is what lets slow requests complete before the process exits.
 */
export function closeServerWithin(
  server: http.Server,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, timeoutMs);
    timer.unref();
    server.close(finish);
  });
}

export interface ShutdownDeps {
  readonly server: http.Server;
  readonly closeApp: () => Promise<void>;
  readonly closeContainer: () => Promise<void>;
  /** Injected so tests can assert exit order without killing the runner. */
  readonly exit: (code: number) => void;
  readonly timeoutMs?: number;
  /** Called once at shutdown start, before draining (for example to clear timers). */
  readonly onShutdown?: () => void;
}

/** Drain HTTP, close the MCP app and storage, then exit. Never hangs past the deadline. */
export function createShutdown(deps: ShutdownDeps): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  return () => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        try {
          deps.onShutdown?.();
        } catch {
          // Timer cleanup must never prevent draining the server.
        }
        await closeServerWithin(deps.server, deps.timeoutMs);
        await deps.closeApp();
        await deps.closeContainer();
      } finally {
        deps.exit(0);
      }
    })();
    return inFlight;
  };
}

/** `--run-due-jobs`: sweep retention once, process due jobs, then close. */
export async function runOneShot(
  config: Config,
  container: Container,
  logger: Logger,
): Promise<void> {
  const counts = await container.runRetention();
  logger.info('retention purge complete', {
    ...counts,
    audit_retention_days: config.auditRetentionDays,
    analytics_retention_days: config.analyticsRetentionDays,
  });
  const summary = await container.runner.runDueJobs(100);
  logger.info('due announcement jobs processed', { ...summary });
  await container.close();
}

/**
 * One periodic tick: due jobs, optional daily snapshot and retention.
 * Every async task owns its own `.catch`, so a failed purge can never abort
 * job processing.
 */
export function createSchedulerTick(
  container: Container,
  logger: Logger,
  config: Config,
): () => void {
  let inFlight = false;
  let lastRetentionAt: number | null = null;
  return () => {
    if (inFlight) return;
    inFlight = true;
    const tasks: Promise<unknown>[] = [];
    tasks.push(
      container.runner
        .runDueJobs()
        .catch((error: unknown) => logger.warn('job run failed', { error })),
    );
    if (config.analyticsDailySnapshot) {
      tasks.push(
        container.snapshots
          .runIfDue([...config.allowedGuildIds])
          .catch((error: unknown) => logger.warn('snapshot run failed', { error })),
      );
    }
    // Single-scheduler ownership: periodic retention belongs to this one tick,
    // which is owned by the HTTP service OR the gateway worker, never both.
    // Running both against one storage file would double-purge and race.
    const now = Date.now();
    if (lastRetentionAt === null || now - lastRetentionAt >= RETENTION_INTERVAL_MS) {
      lastRetentionAt = now;
      tasks.push(
        container
          .runRetention()
          .then((counts) => logger.info('retention purge complete', { ...counts }))
          .catch((error: unknown) => logger.warn('retention purge failed', { error })),
      );
    }
    void Promise.allSettled(tasks).finally(() => {
      inFlight = false;
    });
  };
}
