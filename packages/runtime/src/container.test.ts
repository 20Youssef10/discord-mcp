import { describe, expect, it, vi } from 'vitest';
import type { DiscordRestClient } from '@discord-mcp/discord-rest';
import { createFakeRest, createSilentLogger, FakeClock } from '@discord-mcp/contracts/testing';
import { createMemoryStorage } from '@discord-mcp/storage';
import { createContainer, loadConfig } from './index.ts';

const config = () =>
  loadConfig({ DISCORD_BOT_TOKEN: 'test-token-0123456789abcdef', STORAGE_PATH: ':memory:' });

describe('createContainer', () => {
  it('uses injected storage, clock and rest', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-11-23T12:00:00.000Z');
    const getBotIdentity = vi.fn(async () => ({ id: 'bot' }) as never);
    const rest = createFakeRest({ getBotIdentity }) as unknown as DiscordRestClient;

    const container = await createContainer(config(), createSilentLogger(), {
      storage,
      clock,
      rest,
    });

    expect(container.storage).toBe(storage);
    expect(container.clock).toBe(clock);
    expect(container.rest).toBe(rest);
    await container.rest.getBotIdentity();
    expect(getBotIdentity).toHaveBeenCalledOnce();
  });

  it('closes the injected storage', async () => {
    const storage = createMemoryStorage();
    const close = vi.spyOn(storage, 'close');
    const rest = createFakeRest() as unknown as DiscordRestClient;
    const container = await createContainer(config(), createSilentLogger(), { storage, rest });

    await container.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it('runRetention calls every purge with the configured windows', async () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock('2026-11-23T12:00:00.000Z');
    const cfg = config();
    const rest = createFakeRest() as unknown as DiscordRestClient;
    const container = await createContainer(cfg, createSilentLogger(), { storage, clock, rest });

    const audit = vi.spyOn(container.audit, 'purgeExpired').mockResolvedValue(1);
    const analytics = vi.spyOn(container.analytics, 'purgeExpired').mockResolvedValue(2);
    const automation = vi.spyOn(container.automation, 'purgeExpired').mockResolvedValue(3);
    const approvals = vi.spyOn(storage.approvals, 'purgeExpired').mockResolvedValue(4);

    await expect(container.runRetention()).resolves.toEqual({
      audit: 1,
      analytics: 2,
      automation: 3,
      approvals: 4,
    });
    expect(audit).toHaveBeenCalledWith();
    expect(analytics).toHaveBeenCalledWith(cfg.analyticsRetentionDays);
    expect(automation).toHaveBeenCalledWith(cfg.auditRetentionDays);
    expect(approvals).toHaveBeenCalledWith(clock.nowIso());
  });
});
