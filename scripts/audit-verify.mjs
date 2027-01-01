#!/usr/bin/env node
/**
 * Verifies the audit hash chain in a SQLite database.
 *
 * Usage: node scripts/audit-verify.mjs <path/to/db.sqlite>
 * Exit code 0 when the chain is intact, 1 when a row was altered or removed.
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createSqliteStorage } = await import(
  pathToFileURL(path.join(root, 'packages', 'storage', 'src', 'index.ts')).href
);
const { verifyAuditChain } = await import(
  pathToFileURL(path.join(root, 'packages', 'audit', 'src', 'index.ts')).href
);

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('Usage: node scripts/audit-verify.mjs <path/to/db.sqlite>');
  process.exit(2);
}
const storage = await createSqliteStorage(dbPath);
try {
  const rows = await storage.audit.all();
  const broken = verifyAuditChain(rows);
  if (broken !== null) {
    console.error(
      `Audit chain broken at row ${broken + 1} of ${rows.length} (event ${rows[broken]?.eventId ?? '?'})`,
    );
    process.exit(1);
  }
  console.log(`✅ audit chain intact: ${rows.length} row(s) verified`);
} finally {
  await storage.close();
}
