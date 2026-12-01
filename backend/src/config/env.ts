import { existsSync } from 'node:fs';
import { join } from 'node:path';

const envFile = join(process.cwd(), '.env');
if (existsSync(envFile)) {
  // Values already present in the process environment win over the file.
  process.loadEnvFile(envFile);
}

function str(key: string, fallback?: string): string {
  const v = process.env[key] ?? fallback;
  if (v === undefined || v === '') {
    throw new Error(`Missing required environment variable ${key}`);
  }
  return v;
}
const int = (key: string, fallback: number) => {
  const n = Number(process.env[key] ?? fallback);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${key} must be a number`);
  return n;
};
const bool = (key: string, fallback: boolean) =>
  (process.env[key] ?? String(fallback)).toLowerCase() === 'true';

export interface Env {
  nodeEnv: string;
  isProduction: boolean;
  /** Address the API binds to. Loopback by default: clients reach it through the web app / a reverse proxy. */
  host: string;
  port: number;
  db: {
    host: string;
    port: number;
    /** Runtime role the API connects as (row access only when a separate owner role is configured). */
    username: string;
    password: string;
    database: string;
    ssl: boolean;
    /** Owner role for schema changes (migrations, seed). Falls back to the runtime role when not set. */
    ownerUsername: string;
    ownerPassword: string;
    poolMax: number;
  };
  jwtAccessSecret: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  bcryptRounds: number;
  loginMaxAttempts: number;
  loginLockMinutes: number;
  cookieSecure: boolean;
  webOrigin: string;
  defaultTimezone: string;
}

let cached: Env | undefined;

export function env(): Env {
  if (cached) return cached;
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const separateOwner = !!process.env.DB_MIGRATION_USERNAME;
  const e: Env = {
    nodeEnv,
    isProduction: nodeEnv === 'production',
    host: str('API_HOST', '127.0.0.1'),
    port: int('PORT', 4000),
    db: {
      host: str('DB_HOST', '127.0.0.1'),
      port: int('DB_PORT', 5432),
      username: str('DB_USERNAME'),
      password: str('DB_PASSWORD'),
      database: str('DB_NAME'),
      ssl: bool('DB_SSL', false),
      ownerUsername: separateOwner ? str('DB_MIGRATION_USERNAME') : str('DB_USERNAME'),
      ownerPassword: separateOwner ? str('DB_MIGRATION_PASSWORD') : str('DB_PASSWORD'),
      poolMax: int('DB_POOL_MAX', 20),
    },
    jwtAccessSecret: str('JWT_ACCESS_SECRET'),
    accessTokenTtlSeconds: int('ACCESS_TOKEN_TTL_SECONDS', 900),
    refreshTokenTtlDays: int('REFRESH_TOKEN_TTL_DAYS', 7),
    bcryptRounds: int('BCRYPT_ROUNDS', 12),
    loginMaxAttempts: int('LOGIN_MAX_ATTEMPTS', 5),
    loginLockMinutes: int('LOGIN_LOCK_MINUTES', 15),
    cookieSecure: bool('COOKIE_SECURE', nodeEnv === 'production'),
    webOrigin: str('WEB_ORIGIN', 'http://localhost:3000'),
    defaultTimezone: str('DEFAULT_TIMEZONE', 'Asia/Dhaka'),
  };
  if (e.isProduction) {
    if (e.jwtAccessSecret.length < 32 || e.jwtAccessSecret.startsWith('change-me')) {
      throw new Error('JWT_ACCESS_SECRET must be a strong random value in production');
    }
    if (!e.cookieSecure) throw new Error('COOKIE_SECURE must be true in production');
  }
  cached = e;
  return e;
}

/** Test helper: drop the cached configuration after changing process.env. */
export function resetEnvCache() {
  cached = undefined;
}
