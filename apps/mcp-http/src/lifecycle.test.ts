import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, Container } from '@discord-mcp/runtime';
import type { Logger } from '@discord-mcp/contracts';
import { createSchedulerTick, RETENTION_INTERVAL_MS } from './lifecycle.ts';

const config = {
  analyticsDailySnapshot: true,
  allowedGuildIds: new Set(['1']),
} as unknown as Config;

const logger = {
  level: 'debug',
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
} as unknown as Logger;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('HTTP scheduler tick', () => {
  it('skips a tick while the previous one is still running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runDueJobs = vi.fn(async () => {
      await gate;
      return { claimed: 0, succeeded: 0, failed: 0, retried: 0 };
    });
    const container = {
      runner: { runDueJobs },
      snapshots: { runIfDue: vi.fn(async () => 0) },
      runRetention: vi.fn(async () => ({ audit: 0, analytics: 0, automation: 0, approvals: 0 })),
    } as unknown as Container;
    const tick = createSchedulerTick(container, logger, config);
    tick();
    tick();
    expect(runDueJobs).toHaveBeenCalledTimes(1);
    release();
    await flush();
    tick();
    expect(runDueJobs).toHaveBeenCalledTimes(2);
    await flush();
  });

  it('runs retention on the first tick and then at most hourly', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-23T12:00:00Z'));
    const runDueJobs = vi.fn(async () => ({
      claimed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    }));
    const runRetention = vi.fn(async () => ({
      audit: 0,
      analytics: 0,
      automation: 0,
      approvals: 0,
    }));
    const container = {
      runner: { runDueJobs },
      snapshots: { runIfDue: vi.fn(async () => 0) },
      runRetention,
    } as unknown as Container;
    const tick = createSchedulerTick(container, logger, config);
    tick();
    await flush();
    expect(runRetention).toHaveBeenCalledTimes(1);

    tick();
    await flush();
    expect(runDueJobs).toHaveBeenCalledTimes(2);
    expect(runRetention).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(RETENTION_INTERVAL_MS);
    tick();
    await flush();
    expect(runRetention).toHaveBeenCalledTimes(2);
  });
});
