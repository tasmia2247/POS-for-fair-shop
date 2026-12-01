// Database backup (SRS §52): dump → verify → apply retention.
//
//   npm run db:backup                              back up the database in backend/.env
//   npm run db:backup -- --env-file .env.embedded  back up the database described by another env file
//   npm run db:backup -- --label before-upgrade    add a label to the file name
//
// Writes a compressed custom-format archive (schema + data) to BACKUP_DIR, then verifies it
// by reading it back with pg_restore. Uses the owner role when DB_MIGRATION_USERNAME is set.
// Restore with `npm run db:restore -- <file>` (see scripts/restore-db.mjs).
//
// Schedule this (Windows Task Scheduler / cron) and copy BACKUP_DIR to encrypted off-host storage.
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backendRoot, connArgs, explainMissingTool, ownerConnection, pg, readEnv } from './pg-tools.mjs';

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const envFile = option('--env-file');
const label = (option('--label') ?? '').replace(/[^A-Za-z0-9_-]/g, '');
const env = readEnv(envFile ? resolve(backendRoot, envFile) : undefined);
const settings = readEnv(); // backup location/retention always come from the active .env
const conn = ownerConnection(env);

if (!conn.database || !conn.user) {
  console.error(`DB_NAME / DB_USERNAME are not configured in ${envFile ?? 'backend/.env'}.`);
  process.exit(1);
}
const dir = resolve(backendRoot, process.env.BACKUP_DIR ?? settings.BACKUP_DIR ?? '../backups');
const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS ?? settings.BACKUP_RETENTION_DAYS ?? 30);
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const file = join(dir, `afps_${conn.database}_${stamp}${label ? `_${label}` : ''}.dump`);

try {
  await pg('pg_dump', [...connArgs(conn), '-d', conn.database, '--format=custom', '--no-owner', '--no-acl', '--file', file], { password: conn.password });
} catch (err) {
  console.error(`Backup failed: ${explainMissingTool(err, 'pg_dump')}`);
  process.exit(1);
}

// Verification: the archive must be readable and contain the core ledgers.
try {
  const { stdout } = await pg('pg_restore', ['--list', file]);
  for (const table of ['journal_entries', 'sales_invoices', 'stock_movements', 'employee_due_transactions', 'schema_migrations']) {
    if (!stdout.includes(`TABLE DATA public ${table} `)) throw new Error(`archive does not contain ${table}`);
  }
} catch (err) {
  console.error(`Backup verification FAILED for ${file}: ${explainMissingTool(err, 'pg_restore')}`);
  process.exit(1);
}
console.log(`Backup verified: ${file} (${(statSync(file).size / 1024).toFixed(0)} KB) from ${conn.host}:${conn.port}/${conn.database}`);

// Retention applies to routine (unlabelled) backups only; labelled ones are kept until removed by hand.
const cutoff = Date.now() - retentionDays * 86_400_000;
for (const name of readdirSync(dir)) {
  if (!/^afps_.+_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.dump$/.test(name)) continue;
  const path = join(dir, name);
  if (statSync(path).mtimeMs < cutoff) {
    rmSync(path);
    console.log(`Removed expired backup ${name}`);
  }
}
