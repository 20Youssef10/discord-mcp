#!/usr/bin/env node
/**
 * Discord OpenAPI v10 contract check.
 *
 * Extracts every HTTP method + path used by `packages/discord-rest` and verifies it exists in
 * Discord's official OpenAPI spec (pinned snapshot in `docs/discord-openapi-routes.json`, or a
 * live spec URL passed with `--url`). This catches v10 drift such as removed endpoints or wrong
 * HTTP verbs without making any authenticated Discord API calls.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const source = readFileSync(path.join(root, 'packages/discord-rest/src/index.ts'), 'utf8');

function normalise(raw) {
  return raw
    .replace(/`|\/\*.*?\*\//g, '')
    .replace(/\$\{[^}]+\}/g, '{id}')
    .replace(/\{[^}]+\}/g, '{id}')
    .replace(/\/{2,}/g, '/')
    .replace(/\/$/, '');
}

/** Finds `this.request<...>('METHOD', '/path...')` calls, including multi-line generic types. */
function extractRoutes() {
  const routes = new Set();
  const callPattern =
    /this\.request<[\s\S]*?>\(\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*(['`][^'`,]+['`]|[a-zA-Z_$][\w$]*)\s*,?/g;
  for (const match of source.matchAll(callPattern)) {
    const method = match[1];
    const raw = match[2];
    if (raw.startsWith("'") || raw.startsWith('`')) {
      routes.add(`${method} ${normalise(raw.slice(1, -1))}`);
    } else {
      // Dynamic `path` variable: collect template literals assigned earlier in the method.
      const before = source.slice(0, match.index);
      const start = before.lastIndexOf('const path =');
      if (start !== -1) {
        const snippet = before.slice(start, start + 400);
        for (const literal of snippet.matchAll(/`([^`]+)`/g)) {
          routes.add(`${method} ${normalise(literal[1])}`);
        }
      }
    }
  }
  return [...routes].sort();
}

function officialRoutes() {
  const urlArg = process.argv.indexOf('--url');
  if (urlArg === -1) {
    const pinned = JSON.parse(
      readFileSync(path.join(root, 'docs/discord-openapi-routes.json'), 'utf8'),
    );
    return {
      routes: new Set(pinned.routes),
      exceptions: new Set(pinned.exceptions ?? []),
      source: pinned.source,
    };
  }
  const url = process.argv[urlArg + 1];
  if (!url) throw new Error('--url requires the spec URL');
  return fetch(url).then(async (response) => {
    if (!response.ok) throw new Error(`Could not fetch OpenAPI spec: HTTP ${response.status}`);
    const spec = await response.json();
    const routes = new Set();
    for (const [p, ops] of Object.entries(spec.paths ?? {})) {
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        if (ops && method in ops) routes.add(`${method.toUpperCase()} ${normalise(p)}`);
      }
    }
    const pinned = JSON.parse(
      readFileSync(path.join(root, 'docs/discord-openapi-routes.json'), 'utf8'),
    );
    return { routes, exceptions: new Set(pinned.exceptions ?? []), source: url };
  });
}

const used = extractRoutes();
const official = await officialRoutes();
const unknown = used.filter(
  (route) => !official.routes.has(route) && !official.exceptions.has(route),
);
console.log(`Checked ${used.length} Discord REST routes against ${official.source}`);
if (unknown.length > 0) {
  console.error('Routes not present in the official Discord OpenAPI spec:');
  for (const route of unknown) console.error(`  - ${route}`);
  process.exit(1);
}
console.log('✅ all REST routes match the official Discord v10 OpenAPI spec');
