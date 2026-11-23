import { describe, expect, it } from 'vitest';
import { buildMcpServer, createHttpApp } from '@discord-mcp/mcp';
import type { HttpApp } from '@discord-mcp/mcp';
import { PROMPT_DEFINITIONS } from '@discord-mcp/core';
import { createMetrics, createSilentLogger } from '@discord-mcp/observability';
import { harness } from './harness.ts';

const VERSION = '2026-07-28';

function makeRequest(origin?: string): Request {
  const headers: Record<string, string> = {
    host: '127.0.0.1',
    'content-type': 'application/json',
    'Mcp-Method': 'server/discover',
    'MCP-Protocol-Version': VERSION,
  };
  if (origin !== undefined) headers.origin = origin;
  return new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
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

describe('Origin validation', () => {
  const h = harness({ profile: 'read_only' });
  let app: HttpApp;

  const build = () =>
    createHttpApp({
      path: '/mcp',
      allowedHosts: ['127.0.0.1'],
      allowedOrigins: ['127.0.0.1'],
      publicUrl: 'http://127.0.0.1/mcp',
      authMode: 'none',
      buildServer: (principal) =>
        buildMcpServer({
          executor: h.executor,
          resources: h.resources,
          prompts: PROMPT_DEFINITIONS,
          principal,
          profile: 'read_only',
          logger: createSilentLogger(),
        }),
      localPrincipal: h.principal,
      logger: createSilentLogger(),
      metrics: createMetrics(),
      serviceName: 'origin-validation-test',
    });

  it('rejects a request from a non-allow-listed Origin with 403', async () => {
    app = build();
    try {
      const response = await app.fetch(makeRequest('https://evil.example'));
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error?: { message?: string } };
      expect(body.error?.message).toMatch(/Origin/);
    } finally {
      await app.close();
    }
  });

  it('allows a request with no Origin header', async () => {
    app = build();
    try {
      const response = await app.fetch(makeRequest());
      expect(response.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('allows an allow-listed Origin regardless of port', async () => {
    app = build();
    try {
      const response = await app.fetch(makeRequest('http://127.0.0.1:34567'));
      expect(response.status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
