// Applies pending SQLite migrations and exits. Usage: npm run storage:migrate [-- path/to/db.sqlite]
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const storagePath = process.argv[2] ?? process.env.STORAGE_PATH;
if (!storagePath || storagePath === ':memory:') {
  console.error(
    'Pass a SQLite file path (argument or STORAGE_PATH); in-memory storage needs no migration.',
  );
  process.exit(1);
}
const { migrateSqlite } = await import(
  pathToFileURL(path.resolve('packages/storage/src/index.ts')).href
);
const applied = await migrateSqlite(path.resolve(storagePath));
console.log(applied.length ? `applied migrations: ${applied.join(', ')}` : 'schema is up to date');
