import 'reflect-metadata';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { stopCluster } from '../../scripts/pg-control.mjs';
import { TEST_DB, TEST_DB_EXTERNAL, TEST_ENV } from '../../vitest.config.js';

/**
 * Prepares a migrated, reference-seeded template database for the run. Each test file
 * clones the template, so tests exercise real constraints, triggers, locks and
 * transactions in isolation. See vitest.config.ts for the two modes.
 */
export default async function setup() {
  Object.assign(process.env, TEST_ENV);
  const stopServer = TEST_DB_EXTERNAL ? await useExternalServer() : await startEmbeddedCluster();

  const { createDataSource } = await import('../../src/database/data-source.js');
  const { seedReferenceData } = await import('../../src/database/seed.js');
  const ds = createDataSource();
  await ds.initialize();
  await ds.runMigrations({ transaction: 'each' });
  await ds.transaction((m) => seedReferenceData(m));
  await ds.destroy();

  return stopServer;
}

/** Maintenance connection as the test role (which may create and drop its own databases). */
async function maintenance<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    host: TEST_DB.DB_HOST,
    port: Number(TEST_DB.DB_PORT),
    user: TEST_DB.DB_USERNAME,
    password: TEST_DB.DB_PASSWORD,
    database: 'postgres',
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Standard PostgreSQL server: only databases owned by the test role are ever created or dropped. */
async function useExternalServer() {
  const dropOwnTestDatabases = (client: pg.Client) =>
    client
      .query(
        `SELECT datname FROM pg_database
          WHERE pg_get_userbyid(datdba) = current_user AND (datname = $1 OR datname ~ '^t_[0-9a-f]{12}$')`,
        [TEST_DB.DB_NAME],
      )
      .then(async ({ rows }) => {
        for (const { datname } of rows) await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
      });
  await maintenance(async (client) => {
    await dropOwnTestDatabases(client); // left-overs from an interrupted run
    await client.query(`CREATE DATABASE "${TEST_DB.DB_NAME}" TEMPLATE template0 ENCODING 'UTF8'`);
  });
  return () => maintenance(dropOwnTestDatabases);
}

/** Disposable cluster started for this run and removed afterwards. */
async function startEmbeddedCluster() {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const dir = join(process.cwd(), '.pgdata-test');
  const remove = () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Removed at the start of the next run.
    }
  };
  // A previous run that was interrupted may have left its server running.
  await stopCluster(dir);
  remove();

  const server = new EmbeddedPostgres({
    databaseDir: dir,
    user: TEST_DB.DB_USERNAME,
    password: TEST_DB.DB_PASSWORD,
    port: Number(TEST_DB.DB_PORT),
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'max_connections=200', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  await server.createDatabase(TEST_DB.DB_NAME);

  return async () => {
    // Graceful shutdown through pg_ctl, then discard the throw-away cluster.
    await stopCluster(dir);
    remove();
  };
}
