import type * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeServer } from '@discord-mcp/mcp';
import type { HttpApp } from '@discord-mcp/mcp';
import { createSilentLogger } from '@discord-mcp/observability';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(
  app: HttpApp,
  options: { requestTimeoutMs?: number; maxBodyBytes?: number } = {},
): Promise<{ url: string; port: number }> {
  const server = createNodeServer(app, {
    logger: createSilentLogger(),
    requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
    maxBodyBytes: options.maxBodyBytes ?? 1_048_576,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP address');
  return { url: `http://127.0.0.1:${address.port}/mcp`, port: address.port };
}

const appWith = (fetchImpl: HttpApp['fetch']): HttpApp => ({
  path: '/mcp',
  fetch: fetchImpl,
  close: async () => undefined,
});

describe('node HTTP bridge', () => {
  it('returns 413 for an oversized body', async () => {
    const { url } = await listen(
      appWith(async () => new Response('ok')),
      { maxBodyBytes: 8 },
    );
    const response = await fetch(url, { method: 'POST', body: 'this body is too large' });
    expect(response.status).toBe(413);
  });

  it('returns 500 for an internal app error', async () => {
    const { url } = await listen(
      appWith(async () => {
        throw new Error('boom');
      }),
    );
    const response = await fetch(url);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: -32603 } });
  });

  it('returns 408 when the request signal times out', async () => {
    const { url } = await listen(
      appWith(
        (request) =>
          new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason));
          }),
      ),
      { requestTimeoutMs: 25 },
    );
    const response = await fetch(url);
    expect(response.status).toBe(408);
  });

  it('streams response bodies and preserves multiple Set-Cookie headers', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('chunk-one'));
        controller.enqueue(encoder.encode('chunk-two'));
        controller.close();
      },
    });
    const headers = new Headers({ 'content-type': 'text/plain' });
    headers.append('set-cookie', 'a=1; Path=/');
    headers.append('set-cookie', 'b=2; Path=/');
    const { url } = await listen(appWith(async () => new Response(body, { headers })));
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('chunk-onechunk-two');
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });
});
