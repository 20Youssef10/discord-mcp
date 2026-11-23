import * as http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createShutdown } from '../apps/mcp-http/src/lifecycle.ts';

describe('graceful HTTP shutdown', () => {
  it('lets an in-flight request finish before closing app/storage and exiting', async () => {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const server = http.createServer((_req, res) => {
      markStarted();
      void gate.then(() => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('done');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected a TCP address');

    const exit = vi.fn();
    const closeApp = vi.fn(async () => undefined);
    const closeContainer = vi.fn(async () => undefined);
    const shutdown = createShutdown({ server, closeApp, closeContainer, exit, timeoutMs: 2_000 });

    const responsePromise = fetch(`http://127.0.0.1:${address.port}/slow`);
    await started;

    const shutdownPromise = shutdown();
    await new Promise((resolve) => setImmediate(resolve));

    expect(exit).not.toHaveBeenCalled();
    expect(closeApp).not.toHaveBeenCalled();
    expect(closeContainer).not.toHaveBeenCalled();

    release();
    const response = await responsePromise;
    expect(await response.text()).toBe('done');
    await shutdownPromise;

    expect(closeApp).toHaveBeenCalledOnce();
    expect(closeContainer).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });
});
