// Removes build output and coverage from every workspace package.
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = [
  'coverage',
  ...['apps', 'packages'].flatMap((group) => [path.join(group, '*', 'dist')]),
];
await rm(path.join(root, 'coverage'), { recursive: true, force: true });
for (const target of targets.slice(1)) {
  const [group, , name] = target.split(path.sep);
  await rm(path.join(root, group, name, 'dist'), { recursive: true, force: true });
}
console.log('clean done');
