// OPTIONAL: runs a project-local PostgreSQL server (no system install needed). The project
// normally uses a standard PostgreSQL installation; this is a fallback for machines
// without one, and the way to look at the pre-migration development data again.
// Data lives in backend/.pgdata. Credentials/port come from backend/.env.embedded when
// that file exists (the configuration preserved when the project moved to a standard
// server), otherwise from backend/.env. Stop with Ctrl+C.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopCluster } from './pg-control.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = existsSync(join(root, '.env.embedded')) ? join(root, '.env.embedded') : join(root, '.env');
if (!existsSync(envFile)) {
  console.error('backend/.env not found. Run `npm run setup:env` first.');
  process.exit(1);
}
console.log(`Using connection settings from ${envFile}`);
const env = Object.fromEntries(
  readFileSync(envFile, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
);

const dataDir = join(root, '.pgdata');
const port = Number(env.DB_PORT || 5433);

// Never try to start on a port another PostgreSQL (e.g. the standard service) already uses.
const portFree = await new Promise((resolvePort) => {
  const probe = createServer();
  probe.once('error', () => resolvePort(false));
  probe.once('listening', () => probe.close(() => resolvePort(true)));
  probe.listen(port, '127.0.0.1');
});
if (!portFree) {
  console.error(`Port ${port} is already in use — another PostgreSQL server is running there. Nothing was started.`);
  process.exit(1);
}

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: env.DB_USERNAME || 'afps',
  password: env.DB_PASSWORD,
  port,
  persistent: true,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {},
  onError: (e) => console.error(String(e)),
});

if (!existsSync(join(dataDir, 'PG_VERSION'))) {
  console.log('Initialising PostgreSQL data directory…');
  await pg.initialise();
}
await pg.start();

const dbName = env.DB_NAME || 'afps_dev';
const client = pg.getPgClient();
await client.connect();
const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
if (exists.rowCount === 0) {
  await client.query(`CREATE DATABASE "${dbName.replace(/"/g, '')}"`);
  console.log(`Created database ${dbName}`);
}
const version = await client.query('SHOW server_version');
await client.end();

console.log(`PostgreSQL ${version.rows[0].server_version} running on 127.0.0.1:${port} (database ${dbName}).`);
console.log('Press Ctrl+C to stop.');

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping PostgreSQL…');
  // Clean "fast" shutdown through pg_ctl so no data is left unflushed and no worker is orphaned.
  if (!(await stopCluster(dataDir))) await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('SIGBREAK', stop);
setInterval(() => {}, 1 << 30);
