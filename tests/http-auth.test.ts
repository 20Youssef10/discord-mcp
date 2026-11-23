import { describe, expect, it } from 'vitest';
import { OAuthError } from '@modelcontextprotocol/server';
import {
  authenticateOr401,
  buildMcpServer,
  createHttpApp,
  StaticTokenVerifier,
} from '@discord-mcp/mcp';
import type { HttpAppDeps } from '@discord-mcp/mcp';
import type { TokenVerifier } from '@discord-mcp/mcp';
import { PROMPT_DEFINITIONS } from '@discord-mcp/core';
import { createMetrics, createSilentLogger } from '@discord-mcp/observability';
import { harness } from './harness.ts';

const TOKEN = 'test-token-0123456789abcdef0123456789';
const VERSION = '2026-07-28';

function makeRequest(method: string, token?: string): Request {
  const headers: Record<string, string> = {
    host: '127.0.0.1',
    'content-type': 'application/json',
    'Mcp-Method': method,
    'MCP-Protocol-Version': VERSION,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'probe', version: '1' },
        },
      },
    }),
  });
}

function setup(overrides: Partial<HttpAppDeps> = {}) {
  const h = harness({ profile: 'read_only' });
  const seen: { id: string; kind: string; scopes: readonly string[] }[] = [];
  const deps: HttpAppDeps = {
    path: '/mcp',
    allowedHosts: ['127.0.0.1'],
    allowedOrigins: ['127.0.0.1'],
    publicUrl: 'http://127.0.0.1/mcp',
    authMode: 'static',
    verifier: new StaticTokenVerifier([{ token: TOKEN, principal: 'tester', scopes: ['*'] }]),
    buildServer: (principal) => {
      seen.push({ id: principal.id, kind: principal.kind, scopes: principal.scopes });
      return buildMcpServer({
        executor: h.executor,
        resources: h.resources,
        prompts: PROMPT_DEFINITIONS,
        principal,
        profile: 'read_only',
        logger: createSilentLogger(),
      });
    },
    localPrincipal: h.principal,
    logger: createSilentLogger(),
    metrics: createMetrics(),
    serviceName: 'http-auth-test',
    ...overrides,
  };
  return { deps, seen, h };
}

describe('HTTP auth configuration', () => {
  it('fails fast when an authenticated mode has no verifier', () => {
    const { deps } = setup();
    for (const authMode of ['static', 'oidc'] as const) {
      expect(() => createHttpApp({ ...deps, authMode, verifier: undefined })).toThrow(/verifier/);
    }
  });

  it('authenticateOr401 returns a 401 challenge when an authenticated mode has no exchange', async () => {
    const { deps } = setup();
    const outcome = await authenticateOr401(
      makeRequest('server/discover', TOKEN),
      'static',
      undefined,
      deps.localPrincipal,
    );
    expect(outcome).toBeInstanceOf(Response);
    const response = outcome as Response;
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(/Bearer/);
  });

  it('authenticateOr401 yields local auth info in none mode', async () => {
    const { deps } = setup();
    const outcome = await authenticateOr401(
      makeRequest('server/discover'),
      'none',
      undefined,
      deps.localPrincipal,
    );
    expect(outcome).not.toBeInstanceOf(Response);
    expect(outcome).toMatchObject({ token: 'local', clientId: 'local' });
  });

  it('returns 401, not 500, when the verifier rejects the token', async () => {
    const rejecting: TokenVerifier = {
      async verifyAccessToken() {
        throw new OAuthError('invalid_token', 'Token rejected.');
      },
    };
    const { deps, seen } = setup({ verifier: rejecting });
    const app = createHttpApp(deps);
    try {
      const response = await app.fetch(makeRequest('server/discover', TOKEN));
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toMatch(/Bearer/);
      expect(seen).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('rejects a missing bearer token with 401 and never builds a local server', async () => {
    const { deps, seen } = setup();
    const app = createHttpApp(deps);
    try {
      const response = await app.fetch(makeRequest('server/discover'));
      expect(response.status).toBe(401);
      expect(seen).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('maps a valid static token to its verified principal, not the local operator', async () => {
    const { deps, seen } = setup();
    const app = createHttpApp(deps);
    try {
      const response = await app.fetch(makeRequest('server/discover', TOKEN));
      expect(response.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ id: 'static:tester', kind: 'static' });
      expect(seen[0].id).not.toBe('local');
    } finally {
      await app.close();
    }
  });

  it('serves authMode none with the local principal', async () => {
    const { deps, seen } = setup({ authMode: 'none', verifier: undefined });
    const app = createHttpApp(deps);
    try {
      const response = await app.fetch(makeRequest('server/discover'));
      expect(response.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ id: 'local', kind: 'local' });
    } finally {
      await app.close();
    }
  });
});
