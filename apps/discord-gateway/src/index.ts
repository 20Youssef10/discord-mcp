/** Gateway worker: structural events for analytics, due announcements, daily snapshots. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLogger } from '@discord-mcp/observability';
import { GatewayClient, GATEWAY_INTENTS } from '@discord-mcp/discord-gateway';
import { createContainer, loadConfig } from '@discord-mcp/runtime';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (!config.gateway) {
    process.stderr.write('Set ENABLE_GATEWAY=true to run the gateway worker.\n');
    process.exit(1);
  }
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const container = await createContainer(config, logger);
  // ENABLE_INTENT_MESSAGE_CONTENT is intentionally not requested here: the gateway worker only
  // subscribes to structural intents; message content is handled by the REST tools.
  const intents =
    GATEWAY_INTENTS.guilds |
    GATEWAY_INTENTS.guildScheduledEvents |
    (config.guildMembers ? GATEWAY_INTENTS.guildMembers : 0);

  const gateway = new GatewayClient({
    rest: container.rest,
    token: config.botToken,
    intents,
    analytics: container.analytics,
    logger,
    ...(config.gatewayShard ? { shard: config.gatewayShard } : {}),
  });
  const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
  let inFlight = false;
  let lastRetentionAt: number | null = null;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    const tasks: Promise<unknown>[] = [];
    tasks.push(
      container.runner
        .runDueJobs()
        .catch((error: unknown) => logger.warn('job run failed', { error })),
    );
    if (config.analyticsDailySnapshot) {
      tasks.push(
        container.snapshots
          .runIfDue([...config.allowedGuildIds])
          .catch((error: unknown) => logger.warn('snapshot run failed', { error })),
      );
    }
    // Single-scheduler ownership: retention belongs to this tick, which is owned
    // by the gateway worker OR the HTTP service (never both) against one database.
    const now = Date.now();
    if (lastRetentionAt === null || now - lastRetentionAt >= RETENTION_INTERVAL_MS) {
      lastRetentionAt = now;
      tasks.push(
        container
          .runRetention()
          .then((counts) => logger.info('retention purge complete', { ...counts }))
          .catch((error: unknown) => logger.warn('retention purge failed', { error })),
      );
    }
    void Promise.allSettled(tasks).finally(() => {
      inFlight = false;
    });
  }, config.automation.pollIntervalMs);
  timer.unref();

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    gateway.stop();
    clearInterval(timer);
    void container.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  logger.info('discord-mcp gateway worker starting', { intents });
  // Optional loopback-visible health endpoint: GET /healthz reports connection state, shard,
  // reconnect count, heartbeat ping and the last dispatch timestamp. No secrets, no payloads.
  let healthServer: Server | null = null;
  if (config.gatewayHealthPort !== undefined) {
    healthServer = createServer((request, response) => {
      if (request.url !== '/healthz') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { code: -32601, message: 'Not found' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ ok: true, service: 'discord-gateway', ...gateway.healthSnapshot() }),
      );
    });
    healthServer.listen(config.gatewayHealthPort, '0.0.0.0', () => {
      const address = healthServer?.address() as AddressInfo | null;
      logger.info('gateway health endpoint listening', {
        port: address?.port ?? config.gatewayHealthPort,
      });
    });
    healthServer.unref();
  }
  await gateway.start();
  clearInterval(timer);
  healthServer?.close();
  await container.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
