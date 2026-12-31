/** GatewayClient reconnect/heartbeat decisions with an injected fake socket and fake timers. */
import type { AnalyticsService } from '@discord-mcp/analytics';
import { createFakeRest, createSilentLogger } from '@discord-mcp/contracts/testing';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayClient, GATEWAY_CLOSE_CODES, type GatewaySocket } from './index.ts';

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

class FakeSocket implements GatewaySocket {
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.emit('close', { code, reason });
  }

  emit(type: string, event: { data?: unknown; code?: number; reason?: string }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function makeClient(): { client: GatewayClient; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  const rest = createFakeRest({
    getGatewayBot: async () => ({
      url: 'wss://gateway.test',
      shards: 1,
      session_start_limit: { total: 1, remaining: 1, reset_after: 0, max_concurrency: 1 },
    }),
  });
  const analytics = {
    recordGatewayEvent: vi.fn(async () => undefined),
  } as unknown as AnalyticsService;
  const client = new GatewayClient({
    rest,
    token: 'test-token',
    intents: 1,
    analytics,
    logger: createSilentLogger(),
    socketFactory: (url: string) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  });
  return { client, sockets };
}

const ops = (socket: FakeSocket, op: number): string[] =>
  socket.sent.filter((raw) => (JSON.parse(raw) as { op: number }).op === op);

async function settle(client: GatewayClient, run: Promise<void>): Promise<void> {
  client.stop();
  await vi.advanceTimersByTimeAsync(0);
  await run;
}

describe('GatewayClient close-code handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('documents the fatal range in the shared close-code table', () => {
    expect(GATEWAY_CLOSE_CODES[4000]).toBe('Unknown error');
    expect(GATEWAY_CLOSE_CODES[4006]).toBe('Invalid seq');
    expect(GATEWAY_CLOSE_CODES[4014]).toBe('Disallowed intent(s)');
    for (const code of [4010, 4011, 4012, 4013, 4014])
      expect(GATEWAY_CLOSE_CODES[code]).toBeDefined();
  });

  it('reconnects after a transient 4000 close', async () => {
    const { client, sockets } = makeClient();
    const run = client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toContain('wss://gateway.test?v=10&encoding=json');

    sockets[0]?.emit('close', { code: 4000, reason: 'restart' });
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    await settle(client, run);
  });

  it('never reconnects after a fatal 4010 close', async () => {
    const { client, sockets } = makeClient();
    let finished = false;
    const run = client.start().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);

    sockets[0]?.emit('close', { code: 4010, reason: 'invalid shard' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(finished).toBe(true);
    await run;
  });

  it('never reconnects after a fatal 4014 close', async () => {
    const { client, sockets } = makeClient();
    let finished = false;
    const run = client.start().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);

    sockets[0]?.emit('close', { code: 4014, reason: 'disconnected' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(finished).toBe(true);
    await run;
  });

  it('schedules the first heartbeat after a jittered delay, then on the interval', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.25);
    const { client, sockets } = makeClient();
    const run = client.start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0]!;

    socket.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 }, s: 7 }),
    });
    expect(ops(socket, 2)).toHaveLength(1); // identify is sent immediately
    expect(ops(socket, 1)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(249);
    expect(ops(socket, 1)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ops(socket, 1)).toHaveLength(1);
    expect(JSON.parse(ops(socket, 1)[0]!)).toEqual({ op: 1, d: 7 });

    socket.emit('message', { data: JSON.stringify({ op: 11 }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(ops(socket, 1)).toHaveLength(2);
    await settle(client, run);
  });

  it('reconnects to resume_gateway_url and handles RESUMED', async () => {
    const { client, sockets } = makeClient();
    const run = client.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = sockets[0]!;
    first.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }),
    });
    first.emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: 'READY',
        d: {
          session_id: 'sess-1',
          resume_gateway_url: 'wss://resume.test',
          user: { id: '99' },
        },
      }),
    });
    first.emit('close', { code: 4000, reason: 'drop' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.url).toContain('wss://resume.test?v=10&encoding=json');
    sockets[1]?.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }),
    });
    const resume = JSON.parse(ops(sockets[1]!, 6)[0]!) as {
      op: number;
      d: { session_id: string; seq: number };
    };
    expect(resume.d).toMatchObject({ session_id: 'sess-1', seq: 1 });

    sockets[1]?.emit('message', {
      data: JSON.stringify({ op: 0, s: 2, t: 'RESUMED', d: {} }),
    });
    await settle(client, run);
  });

  it('reconnects when a heartbeat is not acknowledged', async () => {
    const { client, sockets } = makeClient();
    const run = client.start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0]!;
    socket.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 }, s: 1 }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ops(socket, 1)).toHaveLength(1);
    // No op 11 ACK arrives: the next tick closes the socket and reconnects.
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    await settle(client, run);
  });

  it('answers an op 1 heartbeat request immediately', async () => {
    const { client, sockets } = makeClient();
    const run = client.start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0]!;
    socket.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 }, s: 4 }),
    });
    socket.emit('message', { data: JSON.stringify({ op: 1 }) });
    expect(ops(socket, 1)).toHaveLength(1);
    expect(JSON.parse(ops(socket, 1)[0]!)).toEqual({ op: 1, d: 4 });
    await settle(client, run);
  });
});
