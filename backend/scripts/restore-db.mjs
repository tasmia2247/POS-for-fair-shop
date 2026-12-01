// Restores a backup made by `npm run db:backup` into the database in backend/.env.
//
//   npm run db:restore -- ../backups/<file>.dump            into an EMPTY database
//   npm run db:restore -- ../backups/<file>.dump --replace  replace the current contents
//
// Safety: refuses to touch a database that already has tables unless --replace is given,
// and in that case first takes a verified backup of what is there. The restore runs in
// one transaction (all or nothing) as the owner role; extensions in the archive are
// skipped because the application needs none. Stop the API before restoring.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { backendRoot, connArgs, explainMissingTool, ownerConnection, pg, readEnv } from './pg-tools.mjs';

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const envFileArg = option('--env-file');
const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--env-file');
const replace = args.includes('--replace');
if (!file || !existsSync(resolve(file))) {
  console.error('Usage: npm run db:restore -- <backup.dump> [--replace]');
  process.exit(1);
}
const env = readEnv(envFileArg ? resolve(backendRoot, envFileArg) : undefined);
const conn = ownerConnection(env);
const runtimeRole = env.DB_USERNAME;
const sql = (query) => pg('psql', [...connArgs(conn), '-d', conn.database, '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-Atc', query], { password: conn.password });

try {
  const tables = Number((await sql(`SELECT COUNT(*) FROM pg_tables WHERE schemaname = 'public'`)).stdout.trim());
  if (tables > 0 && !replace) {
    console.error(`${conn.database} on ${conn.host}:${conn.port} already contains ${tables} tables. Nothing was changed.`);
    console.error('Re-run with --replace to overwrite it (a backup of the current contents is taken first).');
    process.exit(1);
  }
  if (tables > 0) {
    console.log('Backing up the current contents before replacing them…');
    // A failed backup rejects here and aborts the restore before anything is changed.
    const backup = await promisify(execFile)(process.execPath, [join(backendRoot, 'scripts', 'backup-db.mjs'), '--label', 'before-restore', ...(envFileArg ? ['--env-file', envFileArg] : [])]);
    process.stdout.write(backup.stdout);
  }

  // Restore everything except extensions (none are needed; a non-superuser could not create them anyway).
  const { stdout: toc } = await pg('pg_restore', ['--list', resolve(file)]);
  const wanted = toc.split(/\r?\n/).filter((line) => !/^\d+; \d+ \d+ (EXTENSION|COMMENT - EXTENSION) /.test(line));
  const work = mkdtempSync(join(tmpdir(), 'afps-restore-'));
  const list = join(work, 'restore.list');
  writeFileSync(list, wanted.join('\n'));
  try {
    await pg(
      'pg_restore',
      [...connArgs(conn), '-d', conn.database, '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error',
        ...(tables > 0 ? ['--clean', '--if-exists'] : []), '--use-list', list, resolve(file)],
      { password: conn.password },
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // The runtime role gets row access only; the migration history stays read-only for it.
  if (runtimeRole && runtimeRole !== conn.user && /^[a-z_][a-z0-9_]*$/.test(runtimeRole)) {
    await sql(`GRANT USAGE ON SCHEMA public TO ${runtimeRole};
               GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${runtimeRole};
               REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM ${runtimeRole};`);
  }
  await sql('ANALYZE');
  const summary = (await sql(
    `SELECT (SELECT COUNT(*) FROM pg_tables WHERE schemaname = 'public') || ' tables, ' ||
            (SELECT COUNT(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND NOT t.tgisinternal) || ' triggers, migrations: ' ||
            (SELECT string_agg(name, ', ' ORDER BY id) FROM schema_migrations)`)).stdout.trim();
  console.log(`Restored ${resolve(file)} into ${conn.host}:${conn.port}/${conn.database}`);
  console.log(`  ${summary}`);
  console.log('Run `npm run db:migrate` next to apply any migrations newer than the backup.');
} catch (err) {
  console.error(`Restore failed: ${explainMissingTool(err, 'pg_restore')}`);
  console.error('The restore runs in a single transaction, so the database was left as it was.');
  process.exit(1);
}
