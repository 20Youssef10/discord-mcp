#!/usr/bin/env node
/**
 * Operator CLI for queued confirmation approvals (CONFIRMATION_MODE=queue).
 *
 * Usage: node scripts/approval-cli.mjs <path/to/db.sqlite> <command> [args]
 *   list [--status pending|approved|rejected|expired|consumed]
 *   show <approvalId>
 *   approve <approvalId>
 *   reject <approvalId>
 *
 * Approving marks the request approved; the original caller then repeats the same tool call with
 * `confirmation_token` set to the approval_id, which consumes it exactly once.
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createSqliteStorage } = await import(
  pathToFileURL(path.join(root, 'packages', 'storage', 'src', 'index.ts')).href
);

const help = () => {
  console.log(`Usage: node scripts/approval-cli.mjs <path/to/db.sqlite> <command> [args]

Commands:
  list [--status pending|approved|rejected|expired|consumed]
  show <approvalId>
  approve <approvalId>
  reject <approvalId>`);
};

const [dbPath, command, ...rest] = process.argv.slice(2);
if (!dbPath || !command || command === '--help' || command === '-h') {
  help();
  process.exit(dbPath && command ? 0 : 2);
}

const fail = (message, code = 1) => {
  console.error(`error: ${message}`);
  process.exit(code);
};

let storage;
try {
  storage = await createSqliteStorage(dbPath);
} catch (error) {
  fail(`could not open ${dbPath}: ${error instanceof Error ? error.message : String(error)}`, 2);
}

try {
  const approvals = storage.approvals;
  if (command === 'list') {
    let status;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--status') status = rest[++i];
    }
    const valid = ['pending', 'approved', 'rejected', 'expired', 'consumed'];
    if (status && !valid.includes(status)) fail(`invalid status: ${status}`, 2);
    const rows = await approvals.list(status);
    console.log(JSON.stringify(rows, null, 2));
  } else if (command === 'show' || command === 'approve' || command === 'reject') {
    const id = rest[0];
    if (!id) fail(`${command} requires an approvalId`, 2);
    const approval = await approvals.get(id);
    if (!approval) fail(`no approval with id ${id}`);
    if (command === 'show') {
      console.log(JSON.stringify(approval, null, 2));
    } else {
      const status = command === 'approve' ? 'approved' : 'rejected';
      const changed = await approvals.setStatus(id, status);
      if (!changed) fail(`approval ${id} is ${approval.status}, not pending`);
      console.log(JSON.stringify({ ...approval, status }, null, 2));
    }
  } else {
    fail(`unknown command: ${command}`, 2);
  }
} finally {
  await storage.close();
}
