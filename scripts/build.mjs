// Bundles each app entry point with esbuild into apps/<app>/dist/index.js.
// Workspace packages are resolved from their TypeScript sources; third-party packages stay external.
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apps = ['mcp-stdio', 'mcp-http', 'discord-gateway'];

for (const app of apps) {
  const outdir = path.join(root, 'apps', app, 'dist');
  await mkdir(outdir, { recursive: true });
  await build({
    entryPoints: [path.join(root, 'apps', app, 'src', 'index.ts')],
    outfile: path.join(outdir, 'index.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    // third-party dependencies stay external (installed in node_modules); the workspace
    // packages are resolved from their TypeScript sources and bundled in.
    external: ['@modelcontextprotocol/*', 'zod', 'zod/v4', 'jose'],
    logLevel: 'info',
  });
  console.log(`built apps/${app}/dist/index.js`);
}
