import { describe, expect, it } from 'vitest';
import { buildMcpServer, createHttpApp } from '@discord-mcp/mcp';
import type { HttpApp } from '@discord-mcp/mcp';
import { PROMPT_DEFINITIONS } from '@discord-mcp/core';
import { createMetrics, createSilentLogger } from '@discord-mcp/observability';
import { harness } from './harness.ts';

const VERSION = '2026-07-28';

interface WireResponse {
  jsonrpc?: string;
  id?: number;
  result?: Record<string, unknown> & { tools?: { name: string }[] };
  error?: { code?: number; message?: string };
}

function envelope(method: string): Record<string, unknown> {
  return {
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
  };
}

function post(app: HttpApp, method: string): Promise<Response> {
  return app.fetch(
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'Mcp-Method': method,
        'MCP-Protocol-Version': VERSION,
      },
      body: JSON.stringify(envelope(method)),
    }),
  );
}

describe('MCP protocol 2026-07-28', () => {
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
      serviceName: 'protocol-test',
    });

  it('serves server/discover with version metadata and instructions', async () => {
    app = build();
    try {
      const response = await post(app, 'server/discover');
      expect(response.status).toBe(200);
      const body = (await response.json()) as WireResponse;
      expect(body.error).toBeUndefined();
      const result = body.result ?? {};
      expect(result.resultType).toBe('complete');
      expect(result.ttlMs).toBeTypeOf('number');
      expect(result.cacheScope).toBeTypeOf('string');
      expect(result.supportedVersions).toContain(VERSION);
      expect(result.instructions).toBeTypeOf('string');
    } finally {
      await app.close();
    }
  });

  it('serves tools/list with cached metadata and 22 read-only tools', async () => {
    app = build();
    try {
      const response = await post(app, 'tools/list');
      expect(response.status).toBe(200);
      const body = (await response.json()) as WireResponse;
      expect(body.error).toBeUndefined();
      const result = body.result ?? {};
      expect(result.ttlMs).toBeTypeOf('number');
      expect(result.cacheScope).toBeTypeOf('string');
      expect(result.tools).toHaveLength(22);
    } finally {
      await app.close();
    }
  });

  it('serves protected-resource metadata but not authorization-server metadata', async () => {
    app = build();
    try {
      const protectedResource = await app.fetch(
        new Request('http://127.0.0.1/.well-known/oauth-protected-resource', {
          headers: { host: '127.0.0.1' },
        }),
      );
      expect(protectedResource.status).toBe(200);

      const authServer = await app.fetch(
        new Request('http://127.0.0.1/.well-known/oauth-authorization-server', {
          headers: { host: '127.0.0.1' },
        }),
      );
      expect(authServer.status).toBe(404);
    } finally {
      await app.close();
    }
  });
});
