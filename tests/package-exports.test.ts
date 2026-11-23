import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const packagesDir = path.join(root, 'packages');

interface PackageJson {
  readonly name: string;
  readonly exports?: Record<string, string>;
}

const packageDirs = readdirSync(packagesDir).filter((dir) =>
  existsSync(path.join(packagesDir, dir, 'package.json')),
);

const readPackage = (dir: string): PackageJson =>
  JSON.parse(readFileSync(path.join(packagesDir, dir, 'package.json'), 'utf8')) as PackageJson;

describe('workspace package exports', () => {
  it('points every exported subpath at an existing file', () => {
    for (const dir of packageDirs) {
      const pkg = readPackage(dir);
      for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
        const exists = existsSync(path.join(packagesDir, dir, target));
        expect(exists, `${pkg.name}${subpath} -> ${target} must exist`).toBe(true);
      }
    }
  });

  it('exports ./testing only from contracts, which owns the file', () => {
    for (const dir of packageDirs) {
      const pkg = readPackage(dir);
      if (pkg.name === '@discord-mcp/contracts') {
        expect(pkg.exports?.['./testing']).toBe('./src/testing.ts');
      } else {
        expect(pkg.exports?.['./testing'], `${pkg.name} has no src/testing.ts`).toBeUndefined();
      }
    }
  });
});
