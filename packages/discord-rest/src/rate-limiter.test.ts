import { describe, expect, it, vi } from 'vitest';
import { DiscordMcpError } from '@discord-mcp/contracts';
import { RateLimiter } from './index.ts';

describe('RateLimiter', () => {
  it('does not sleep when no bucket or global limit is active', async () => {
    const sleep = vi.fn(async () => undefined);
    const limiter = new RateLimiter(sleep, () => 1_000);
    await limiter.waitFor('bucket', 5_000);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('waits for the bucket reset when it fits inside maxWaitMs', async () => {
    let now = 1_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });
    const limiter = new RateLimiter(sleep, () => now);
    limiter.update(
      'bucket',
      new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.5' }),
    );

    await limiter.waitFor('bucket', 5_000);
    // 500ms reset + the 25ms safety margin the limiter adds.
    expect(sleep).toHaveBeenCalledWith(525);
    expect(now).toBe(1_525);
  });

  it('throws DISCORD_RATE_LIMITED instead of sleeping when the wait exceeds maxWaitMs', async () => {
    const sleep = vi.fn(async () => undefined);
    const limiter = new RateLimiter(sleep, () => 1_000);
    limiter.update(
      'bucket',
      new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '10' }),
    );

    await expect(limiter.waitFor('bucket', 5_000)).rejects.toMatchObject({
      name: 'DiscordMcpError',
      code: 'DISCORD_RATE_LIMITED',
      retryable: true,
      details: { retry_after_ms: 10_000 },
    });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('honours a global retry-after lock', async () => {
    const sleep = vi.fn(async () => undefined);
    const limiter = new RateLimiter(sleep, () => 1_000);
    limiter.update('global', new Headers(), 2_000, true);

    await limiter.waitFor('any-bucket', 5_000);
    expect(sleep).toHaveBeenCalledWith(2_025);

    await expect(limiter.waitFor('any-bucket', 500)).rejects.toBeInstanceOf(DiscordMcpError);
  });
});
