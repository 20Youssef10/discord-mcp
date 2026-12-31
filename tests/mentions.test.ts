import { describe, expect, it } from 'vitest';
import { checkMentions } from '@discord-mcp/policy';
import type { AllowedMentions } from '@discord-mcp/contracts';

const has = (mentions: AllowedMentions, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(mentions, key);

describe('checkMentions — deny mode', () => {
  it('preserves an explicit user allow-list instead of widening it to every user', () => {
    const verdict = checkMentions(
      {
        content: 'hello <@123456789012345678>',
        allowedMentions: { parse: ['users'], users: ['123456789012345678'] },
      },
      'deny',
    );

    expect(verdict).toEqual({
      ok: true,
      allowedMentions: { users: ['123456789012345678'], repliedUser: false },
    });
    expect(verdict.ok && has(verdict.allowedMentions, 'parse')).toBe(false);
    expect(verdict.ok && has(verdict.allowedMentions, 'roles')).toBe(false);
  });

  it('emits exactly parse:[users] when no explicit user list is supplied', () => {
    expect(checkMentions({}, 'deny')).toEqual({
      ok: true,
      allowedMentions: { parse: ['users'], repliedUser: false },
    });
  });

  it('denies mass mention tokens in content', () => {
    for (const content of ['@everyone meeting now', '@here now', 'ping <@&123456789012345678>']) {
      const verdict = checkMentions({ content }, 'deny');
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.message).toMatch(/Mass mentions/);
    }
  });

  it('denies mass mention tokens inside embeds', () => {
    const verdict = checkMentions({ embeds: [{ title: '@everyone heads up' }] }, 'deny');
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.message).toMatch(/embeds/);
  });

  it('still rejects caller-supplied roles and non-user parse classes', () => {
    expect(checkMentions({ allowedMentions: { roles: ['123'] } }, 'deny').ok).toBe(false);
    expect(checkMentions({ allowedMentions: { parse: ['everyone'] } }, 'deny').ok).toBe(false);
    expect(checkMentions({ allowedMentions: { parse: ['roles'] } }, 'deny').ok).toBe(false);
  });
});

describe('checkMentions — allow mode', () => {
  it('omits parse when the caller supplies explicit user targets', () => {
    const verdict = checkMentions({ allowedMentions: { users: ['123'] } }, 'allow');
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(has(verdict.allowedMentions, 'parse')).toBe(false);
    expect(verdict.allowedMentions.users).toEqual(['123']);
  });

  it('omits parse when the caller supplies explicit role targets', () => {
    const verdict = checkMentions(
      { allowedMentions: { roles: ['123'], repliedUser: true } },
      'allow',
    );
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(has(verdict.allowedMentions, 'parse')).toBe(false);
    expect(verdict.allowedMentions.roles).toEqual(['123']);
    expect(verdict.allowedMentions.repliedUser).toBe(true);
  });

  it('defaults to parse:[users] when no explicit targets are supplied', () => {
    const verdict = checkMentions({}, 'allow');
    expect(verdict).toEqual({
      ok: true,
      allowedMentions: { parse: ['users'], repliedUser: false },
    });
  });

  it('preserves a caller-supplied parse list when there are no explicit targets', () => {
    const verdict = checkMentions({ allowedMentions: { parse: ['users'] } }, 'allow');
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.allowedMentions.parse).toEqual(['users']);
  });
});
