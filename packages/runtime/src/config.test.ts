import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseStaticTokens } from './config.ts';

const baseEnv = (overrides: Record<string, string> = {}): Record<string, string | undefined> => ({
  DISCORD_BOT_TOKEN: 'test-token-0123456789abcdef',
  ...overrides,
});

describe('loadConfig', () => {
  it('rejects an out-of-range AUTOMATION_POLL_INTERVAL_MS', () => {
    for (const value of ['0', '249', '3600001', 'abc']) {
      expect(() => loadConfig(baseEnv({ AUTOMATION_POLL_INTERVAL_MS: value }))).toThrow(
        ConfigError,
      );
    }
    expect(
      loadConfig(baseEnv({ AUTOMATION_POLL_INTERVAL_MS: '250' })).automation.pollIntervalMs,
    ).toBe(250);
    expect(
      loadConfig(baseEnv({ AUTOMATION_POLL_INTERVAL_MS: '3600000' })).automation.pollIntervalMs,
    ).toBe(3_600_000);
  });

  it('parses GATEWAY_HEALTH_PORT when valid and rejects junk', () => {
    expect(loadConfig(baseEnv()).gatewayHealthPort).toBeUndefined();
    expect(loadConfig(baseEnv({ GATEWAY_HEALTH_PORT: '9100' })).gatewayHealthPort).toBe(9100);
    for (const value of ['0', '65536', 'abc', '8080.5']) {
      expect(() => loadConfig(baseEnv({ GATEWAY_HEALTH_PORT: value }))).toThrow(ConfigError);
    }
  });

  it('parses retention days with the documented 90/365 defaults', () => {
    const defaults = loadConfig(baseEnv());
    expect(defaults.auditRetentionDays).toBe(90);
    expect(defaults.analyticsRetentionDays).toBe(365);

    const custom = loadConfig(
      baseEnv({ AUDIT_RETENTION_DAYS: '30', ANALYTICS_RETENTION_DAYS: '400' }),
    );
    expect(custom.auditRetentionDays).toBe(30);
    expect(custom.analyticsRetentionDays).toBe(400);
    expect(() => loadConfig(baseEnv({ AUDIT_RETENTION_DAYS: '0' }))).toThrow(ConfigError);
  });

  it('refuses authMode none on a non-loopback host', () => {
    expect(() => loadConfig(baseEnv({ MCP_HTTP_HOST: '0.0.0.0' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ MCP_HTTP_HOST: 'mcp.example.test' }))).toThrow(ConfigError);
    expect(loadConfig(baseEnv({ MCP_HTTP_HOST: 'localhost' })).auth.mode).toBe('none');
  });

  it('rejects malformed allowlist snowflakes instead of failing open', () => {
    expect(() => loadConfig(baseEnv({ DISCORD_ALLOWED_CHANNEL_IDS: '123,not-an-id' }))).toThrow(
      ConfigError,
    );
    expect(() => loadConfig(baseEnv({ DISCORD_ALLOWED_GUILD_IDS: 'abc' }))).toThrow(ConfigError);
    expect(loadConfig(baseEnv({ DISCORD_ALLOWED_GUILD_IDS: '123, 456' })).allowedGuildIds).toEqual(
      new Set(['123', '456']),
    );
  });

  it('reports malformed public URLs, paths and OIDC issuers as ConfigError problems', () => {
    expect(() => loadConfig(baseEnv({ MCP_HTTP_PUBLIC_URL: 'not a url' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ MCP_HTTP_PATH: 'mcp' }))).toThrow(ConfigError);
    expect(() =>
      loadConfig(baseEnv({ MCP_AUTH_MODE: 'oidc', MCP_OIDC_ISSUER: 'HTTP://issuer.example' })),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(baseEnv({ MCP_AUTH_MODE: 'oidc', MCP_OIDC_ISSUER: 'ftp://issuer.example' })),
    ).toThrow(ConfigError);
  });

  it('only marks http loopback OIDC issuers as insecure', () => {
    const secureLocal = loadConfig(
      baseEnv({ MCP_AUTH_MODE: 'oidc', MCP_OIDC_ISSUER: 'https://localhost:8443' }),
    );
    expect(secureLocal.auth.oidc?.insecureIssuer).toBe(false);

    const insecureLocal = loadConfig(
      baseEnv({ MCP_AUTH_MODE: 'oidc', MCP_OIDC_ISSUER: 'http://127.0.0.1:40123' }),
    );
    expect(insecureLocal.auth.oidc?.insecureIssuer).toBe(true);
  });

  it('requires and parses static tokens when authMode is static', () => {
    expect(() => loadConfig(baseEnv({ MCP_AUTH_MODE: 'static' }))).toThrow(ConfigError);
    const raw = JSON.stringify({
      tokens: [
        {
          token: 'a-very-long-static-token',
          principal: 'alice',
          scopes: ['*'],
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    });
    const config = loadConfig(
      baseEnv({ MCP_HTTP_HOST: '0.0.0.0', MCP_AUTH_MODE: 'static', MCP_STATIC_TOKENS: raw }),
    );
    expect(config.auth.mode).toBe('static');
    expect(config.auth.staticTokens).toEqual([
      {
        token: 'a-very-long-static-token',
        principal: 'alice',
        scopes: ['*'],
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    ]);
  });
});

describe('parseStaticTokens', () => {
  it('accepts a bare array and fills in defaults', () => {
    expect(parseStaticTokens('[{"token":"0123456789abcdef"}]')).toEqual([
      { token: '0123456789abcdef', principal: 'token-1', scopes: [] },
    ]);
  });

  it('rejects short tokens and non-string scopes', () => {
    expect(() => parseStaticTokens('[{"token":"short"}]')).toThrow(/at least 16 characters/);
    const [token] = parseStaticTokens('[{"token":"0123456789abcdef","scopes":["*",7]}]');
    expect(token?.scopes).toEqual(['*']);
  });
});
