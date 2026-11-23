/** stdio entry point: logs go to stderr only, stdout carries the MCP protocol. */
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createLogger } from '@discord-mcp/observability';
import { buildMcpServer } from '@discord-mcp/mcp';
import { createContainer, loadConfig } from '@discord-mcp/runtime';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const container = await createContainer(config, logger);
  const handle = await serveStdio(
    () =>
      buildMcpServer({
        executor: container.executor,
        resources: container.resources,
        prompts: container.prompts,
        principal: container.localPrincipal,
        profile: config.defaultProfile,
        logger,
      }),
    { legacy: 'serve' },
  );
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
      await container.close();
    } catch (error) {
      logger.warn('shutdown error', { error });
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.stdin.on('end', () => void shutdown());
  logger.info('discord-mcp stdio server started', { profile: config.defaultProfile });
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
