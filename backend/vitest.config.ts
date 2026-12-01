import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// Unit tests (src/**/*.spec.ts) and API/integration tests (test/**/*.e2e-spec.ts) run
// together against a real PostgreSQL, never the application database:
//
//  - "external": the standard PostgreSQL server, using the dedicated test role from
//    TEST_DB_* in backend/.env (created by `npm run db:provision`). Each test file gets
//    its own throw-away database cloned from a migrated template; all are dropped again.
//  - "embedded": a disposable cluster started just for the run (no server needed).
//    Used when TEST_DB_USERNAME is not configured, or with TEST_DB=embedded.
const envFile = join(process.cwd(), '.env');
const fileEnv: Record<string, string> = existsSync(envFile)
  ? Object.fromEntries(
      readFileSync(envFile, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l && !l.trimStart().startsWith('#') && l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
    )
  : {};
const setting = (key: string) => process.env[key] ?? fileEnv[key];

export const TEST_DB_EXTERNAL = process.env.TEST_DB !== 'embedded' && !!setting('TEST_DB_USERNAME') && !!setting('TEST_DB_PASSWORD');

export const TEST_DB = TEST_DB_EXTERNAL
  ? {
      DB_HOST: setting('TEST_DB_HOST') ?? 'localhost',
      DB_PORT: setting('TEST_DB_PORT') ?? '5432',
      DB_USERNAME: setting('TEST_DB_USERNAME')!,
      DB_PASSWORD: setting('TEST_DB_PASSWORD')!,
      DB_NAME: 'afps_test_template',
    }
  : {
      DB_HOST: '127.0.0.1',
      DB_PORT: '54331',
      DB_USERNAME: 'afps_test',
      DB_PASSWORD: 'test-only-password',
      DB_NAME: 'afps_template',
    };

/** Environment shared by the global setup and every test worker. */
export const TEST_ENV = {
  ...TEST_DB,
  // The test role both owns and uses its databases; never fall back to the application's owner role.
  DB_MIGRATION_USERNAME: '',
  DB_MIGRATION_PASSWORD: '',
  // 3 workers × 10 stays well inside a standard server's default max_connections (100).
  DB_POOL_MAX: '10',
  TEST_TEMPLATE_DB: TEST_DB.DB_NAME,
  NODE_ENV: 'test',
  JWT_ACCESS_SECRET: 'test-only-secret-test-only-secret-test-only',
  BCRYPT_ROUNDS: '4',
  COOKIE_SECURE: 'false',
  DEFAULT_TIMEZONE: 'Asia/Dhaka',
  LOGIN_MAX_ATTEMPTS: '5',
};

export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: ['src/**/*.spec.ts', 'test/**/*.e2e-spec.ts'],
    globalSetup: ['./test/setup/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    maxWorkers: 3,
    env: TEST_ENV,
  },
});
