#!/usr/bin/env node
/**
 * `discord-mcp` launcher for `npx -y @shinzero/discord-mcp`.
 *
 * Runs the fully bundled stdio transport. Configuration is read from the environment (at minimum
 * DISCORD_BOT_TOKEN); run `discord-mcp` with no arguments to see the exact error for what is
 * missing. The HTTP transport is available as `node apps/mcp-http/dist/index.js` after a build.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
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
