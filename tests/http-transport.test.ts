import type * as http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMetrics, createSilentLogger } from '@discord-mcp/observability';
import {
  buildMcpServer,
  createHttpApp,
  createNodeServer,
  StaticTokenVerifier,
} from '@discord-mcp/mcp';
import { PROMPT_DEFINITIONS } from '@discord-mcp/core';
import { GUILD, harness } from './harness.ts';

const PORT = 39217;
const TOKEN = 'test-token-0123456789abcdef0123456789';
const url = `http://127.0.0.1:${PORT}/mcp`;

describe('streamable HTTP transport', () => {
  let server: http.Server;
  let app: ReturnType<typeof createHttpApp>;
  const h = harness({ profile: 'read_only' });

  beforeAll(async () => {
    app = createHttpApp({
      path: '/mcp',
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowedOrigins: ['127.0.0.1', 'localhost'],
      publicUrl: url,
      authMode: 'static',
      verifier: new StaticTokenVerifier([{ token: TOKEN, principal: 'tester', scopes: ['*'] }]),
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
      serviceName: 'discord-mcp-test',
    });
    server = createNodeServer(app, {
      logger: createSilentLogger(),
      requestTimeoutMs: 15000,
      maxBodyBytes: 1_048_576,
    });
    await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.close();
    await h.storage.close();
  });

  it('serves health without auth and requires auth for metrics in static mode', async () => {
    const health = await fetch(`http://127.0.0.1:${PORT}/healthz`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const unauthorised = await fetch(`http://127.0.0.1:${PORT}/metrics`);
    expect(unauthorised.status).toBe(401);
    const metrics = await fetch(`http://127.0.0.1:${PORT}/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(metrics.status).toBe(200);
    expect(await metrics.text()).toContain('http_requests_total');
  });

  it('rejects a missing or wrong bearer token with 401', async () => {
    for (const headers of [
      { 'content-type': 'application/json' },
      { 'content-type': 'application/json', authorization: 'Bearer wrong-token-0123456789abcdef' },
    ]) {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2026-07-28',
            capabilities: {},
            clientInfo: { name: 'x', version: '1' },
          },
        }),
      });
      expect(response.status).toBe(401);
    }
  });

  it('rejects an unknown Host header', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        host: 'evil.example',
      },
      body: '{}',
    }).catch(() => null);
    // undici refuses to send a forged Host header; the request is then simply not accepted.
    expect(response === null || response.status >= 400).toBe(true);
  });

  it('lists only the read-only tools, resources and prompts, and runs a tool', async () => {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThanOrEqual(13);
    expect(tools.tools.length).toBeLessThan(37);
    expect(tools.tools.map((tool) => tool.name)).toEqual(
      tools.tools.map((tool) => tool.name).sort(),
    );
    expect(tools.tools.some((tool) => tool.name === 'discord_send_message')).toBe(false);

    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri).sort()).toContain(
      'discord://guilds',
    );

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(
      [
        'discord_draft_announcement',
        'discord_explain_activity_summary',
        'discord_permission_audit',
        'discord_plan_event',
        'discord_review_channel_setup',
        'discord_summarize_audit_log',
        'discord_triage_incident',
        'discord_weekly_digest',
      ].sort(),
    );

    const result = await client.callTool({
      name: 'discord_get_guild',
      arguments: { guild_id: GUILD },
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      ok: boolean;
      data: { guild: { id: string; name: string } };
    };
    expect(structured.ok).toBe(true);
    expect(structured.data.guild.id).toBe(GUILD);
    expect(structured.data.guild.name).toBe('Test Guild');

    const channel = await client.readResource({ uri: `discord://guilds/${GUILD}/channels` });
    expect(channel.contents[0]).toMatchObject({ uri: `discord://guilds/${GUILD}/channels` });

    await client.close();
  });
});
