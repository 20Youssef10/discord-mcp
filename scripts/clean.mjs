// Removes build output and coverage from every workspace package.
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await rm(path.join(root, 'coverage'), { recursive: true, force: true });
for (const group of ['apps', 'packages']) {
  const groupDir = path.join(root, group);
  let entries;
  try {
    entries = await readdir(groupDir, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    await rm(path.join(groupDir, entry.name, 'dist'), { recursive: true, force: true });
  }
}
console.log('clean done');
