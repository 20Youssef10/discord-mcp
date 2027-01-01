/** Streamable HTTP entry point. `--run-due-jobs` processes due announcements once and exits. */
import { pathToFileURL } from 'node:url';
import { createLogger } from '@discord-mcp/observability';
import {
  buildMcpServer,
  createHttpApp,
  createNodeServer,
  oidcTokenVerifier,
  StaticTokenVerifier,
} from '@discord-mcp/mcp';
import { createContainer, loadConfig } from '@discord-mcp/runtime';
import type { TokenVerifier } from '@discord-mcp/mcp';
import { createSchedulerTick, createShutdown, runOneShot } from './lifecycle.ts';

export {
  closeServerWithin,
  createSchedulerTick,
  createShutdown,
  runOneShot,
  SHUTDOWN_TIMEOUT_MS,
} from './lifecycle.ts';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const container = await createContainer(config, logger);

  if (process.argv.includes('--run-due-jobs')) {
    await runOneShot(config, container, logger);
    return;
  }

  let verifier: TokenVerifier | undefined;
  if (config.auth.mode === 'static')
    verifier = new StaticTokenVerifier(config.auth.staticTokens ?? []);
  if (config.auth.mode === 'oidc' && config.auth.oidc)
    verifier = await oidcTokenVerifier(config.auth.oidc);

  const app = createHttpApp({
    path: config.http.path,
    allowedHosts: config.http.allowedHosts,
    allowedOrigins: config.http.allowedOrigins,
    publicUrl:
      config.http.publicUrl ?? `http://${config.http.host}:${config.http.port}${config.http.path}`,
    authMode: config.auth.mode,
    verifier,
    buildServer: (principal) =>
      buildMcpServer({
        executor: container.executor,
        resources: container.resources,
        prompts: container.prompts,
        principal,
        profile: config.defaultProfile,
        logger,
      }),
    localPrincipal: container.localPrincipal,
    logger,
    metrics: container.metrics,
    serviceName: 'discord-mcp',
    oidcIssuer: config.auth.oidc?.issuer,
    approvals: container.storage.approvals,
    clock: container.clock,
  });
  const server = createNodeServer(app, {
    logger,
    requestTimeoutMs: config.http.requestTimeoutMs,
    maxBodyBytes: config.http.maxBodyBytes,
  });
  await new Promise<void>((resolve) => server.listen(config.http.port, config.http.host, resolve));
  logger.info('discord-mcp http server listening', {
    host: config.http.host,
    port: config.http.port,
    path: config.http.path,
    auth: config.auth.mode,
    profile: config.defaultProfile,
  });

  let schedulerTimer: ReturnType<typeof setInterval> | undefined;
  if (config.http.runJobs) {
    const tick = createSchedulerTick(container, logger, config);
    schedulerTimer = setInterval(tick, config.automation.pollIntervalMs);
    schedulerTimer.unref();
  }

  const shutdown = createShutdown({
    server,
    closeApp: () => app.close(),
    closeContainer: () => container.close(),
    exit: (code) => process.exit(code),
    onShutdown: () => {
      if (schedulerTimer) clearInterval(schedulerTimer);
    },
  });
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

// Only auto-run when executed as a script. Importing this module (e.g. from a
// test that uses the exported helpers) must not bind a port or start a scheduler.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
