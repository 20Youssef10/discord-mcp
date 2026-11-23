import { describe, expect, it } from 'vitest';
import { harness, toolName } from './harness.ts';

const DELETE = toolName('delete_message');
const ARGS = { channel_id: '2', message_id: '50' };

describe('confirmation tokens', () => {
  it('expires after the configured TTL', async () => {
    const h = harness();
    const { token } = await h.confirmations.issue(h.principal.id, DELETE, ARGS);

    // The harness TTL is 120 seconds; its clock is a contracts FakeClock.
    h.clock.advance(121 * 1000);
    const verdict = await h.confirmations.verify(h.principal.id, DELETE, ARGS, token);

    expect(verdict).toEqual({
      ok: false,
      code: 'CONFIRMATION_EXPIRED',
      message: 'The confirmation expired. Request a new one.',
    });
  });

  it('is single-use', async () => {
    const h = harness();
    const { token } = await h.confirmations.issue(h.principal.id, DELETE, ARGS);

    expect(await h.confirmations.verify(h.principal.id, DELETE, ARGS, token)).toEqual({ ok: true });
    const replay = await h.confirmations.verify(h.principal.id, DELETE, ARGS, token);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.message).toMatch(/already used/);
  });

  it('invalidates when an argument changes', async () => {
    const h = harness();
    const { token } = await h.confirmations.issue(h.principal.id, DELETE, ARGS);

    const verdict = await h.confirmations.verify(
      h.principal.id,
      DELETE,
      {
        ...ARGS,
        message_id: '51',
      },
      token,
    );

    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe('CONFIRMATION_INVALID');
      expect(verdict.message).toMatch(/arguments changed/);
    }
  });

  it('invalidates when the principal changes', async () => {
    const h = harness();
    const { token } = await h.confirmations.issue('caller-a', DELETE, ARGS);
    const verdict = await h.confirmations.verify('caller-b', DELETE, ARGS, token);

    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe('CONFIRMATION_INVALID');
      expect(verdict.message).toMatch(/different caller/);
    }
  });
});
