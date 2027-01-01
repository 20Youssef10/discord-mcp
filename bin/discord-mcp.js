#!/usr/bin/env node
/**
 * `discord-mcp` launcher for `npx -y @shinzero/discord-mcp`.
 *
 * - `discord-mcp init` runs the interactive onboarding wizard.
 * - No arguments / MCP arguments start the fully bundled stdio transport. Configuration is read
 *   from the environment (at minimum DISCORD_BOT_TOKEN). The HTTP transport is available as
 *   `node apps/mcp-http/dist/index.js` after a build.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

if (process.argv[2] === 'init') {
  await import(pathToFileURL(path.join(here, 'init.mjs')).href);
} else {
  const bundle = path.join(here, '..', 'apps', 'mcp-stdio', 'dist', 'index.js');
  if (!existsSync(bundle)) {
    // The launcher prints to stderr and exits before any MCP transport starts; this is the
    // one place a direct console write is the intended interface.
    process.stderr.write(
      'The stdio bundle is missing. Install the published package (bin and dist ship together) ' +
        'or run `npm run build` in a repository checkout first.\n',
    );
    process.exit(1);
  }
  await import(pathToFileURL(bundle).href);
}
