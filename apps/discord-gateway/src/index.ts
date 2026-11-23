/** Gateway worker: structural events for analytics, due announcements, daily snapshots. */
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
  });
  const timer = setInterval(() => {
    void container.runner
      .runDueJobs()
      .catch((error: unknown) => logger.warn('job run failed', { error }));
    if (config.analyticsDailySnapshot) {
      void container.snapshots
        .runIfDue([...config.allowedGuildIds])
        .catch((error: unknown) => logger.warn('snapshot run failed', { error }));
    }
    // Single-scheduler ownership: retention belongs to this tick, which is owned
    // by the gateway worker OR the HTTP service (never both) against one database.
    void container
      .runRetention()
      .then((counts) => logger.info('retention purge complete', { ...counts }))
      .catch((error: unknown) => logger.warn('retention purge failed', { error }));
  }, config.automation.pollIntervalMs);
  timer.unref();

  process.on('SIGINT', () => {
    gateway.stop();
    timer.close();
    void container.close().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    gateway.stop();
    timer.close();
    void container.close().finally(() => process.exit(0));
  });
  logger.info('discord-mcp gateway worker starting', { intents });
  await gateway.start();
  timer.close();
  await container.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
