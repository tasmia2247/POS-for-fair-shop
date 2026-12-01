// Shared helpers for the database scripts: locating the PostgreSQL client tools,
// reading/updating backend/.env without ever printing secret values, and building
// SCRAM verifiers so plain-text passwords are never sent to (or logged by) the server.
import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const backendRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
export const envPath = join(backendRoot, '.env');
const run = promisify(execFile);

/** Parses a .env file into a plain object (no variable expansion, no quotes handling needed here). */
export function readEnv(file = envPath) {
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.trimStart().startsWith('#') && l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
  );
}

/** Sets keys in a .env file in place, keeping comments and order; new keys are appended under `heading`. */
export function updateEnv(values, { file = envPath, heading } = {}) {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const pending = new Map(Object.entries(values));
  const out = lines.map((line) => {
    const key = line.includes('=') && !line.trimStart().startsWith('#') ? line.slice(0, line.indexOf('=')).trim() : null;
    if (key && pending.has(key)) {
      const next = `${key}=${pending.get(key)}`;
      pending.delete(key);
      return next;
    }
    return line;
  });
  if (pending.size) {
    while (out.length && out[out.length - 1] === '') out.pop();
    out.push('', ...(heading ? [`# ${heading}`] : []), ...[...pending].map(([k, v]) => `${k}=${v}`));
  }
  writeFileSync(file, out.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
}

/**
 * Full path of a PostgreSQL client tool. Order: PG_BIN_DIR (env or .env), PATH, then the
 * default Windows install location (newest version first).
 */
export function pgTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const configured = process.env.PG_BIN_DIR || readEnv().PG_BIN_DIR;
  if (configured) return join(configured, exe);
  for (const dir of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (dir && existsSync(join(dir, exe))) return join(dir, exe);
  }
  if (process.platform === 'win32') {
    const base = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PostgreSQL');
    if (existsSync(base)) {
      const versions = readdirSync(base).sort((a, b) => Number(b) - Number(a));
      for (const v of versions) if (existsSync(join(base, v, 'bin', exe))) return join(base, v, 'bin', exe);
    }
  }
  return exe; // let the OS report "not found" with a clear message from the caller
}

export function explainMissingTool(err, name) {
  if (err?.code === 'ENOENT') {
    return `${name} was not found. Install the PostgreSQL client tools, or set PG_BIN_DIR in backend/.env to the folder that contains them.`;
  }
  return err?.stderr?.trim() || err?.message || String(err);
}

/** Runs a client tool non-interactively; the password travels in PGPASSWORD, never on the command line. */
export function pg(name, args, { password, ...options } = {}) {
  return run(pgTool(name), args, {
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    ...options,
    env: { ...process.env, ...(options.env ?? {}), ...(password !== undefined ? { PGPASSWORD: password } : {}) },
  });
}

/** Runs a tool attached to this terminal so it can prompt the user (e.g. psql asking for a password). */
export function pgInteractive(name, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(pgTool(name), args, { stdio: 'inherit', env: { ...process.env, ...env } });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${name} exited with code ${code}`))));
  });
}

/** Connection flags for a database described by DB_* style values. */
export const connArgs = (c) => ['-h', c.host, '-p', String(c.port), '-U', c.user];

/** Random password made of hex characters only: safe in .env files, URLs and shells. */
export const randomPassword = (bytes = 24) => randomBytes(bytes).toString('hex');

/**
 * SCRAM-SHA-256 verifier in PostgreSQL's storage format. Passing this to
 * `CREATE/ALTER ROLE ... PASSWORD` means the clear-text password never reaches the
 * server, its logs, or a process list. (Passwords here are ASCII, so no SASLprep needed.)
 */
export function scramVerifier(password, iterations = 4096) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** Credentials for schema changes / backups: the owner role when configured, else the runtime role. */
export function ownerConnection(env = readEnv()) {
  return {
    host: env.DB_HOST ?? '127.0.0.1',
    port: env.DB_PORT ?? '5432',
    user: env.DB_MIGRATION_USERNAME || env.DB_USERNAME,
    password: env.DB_MIGRATION_USERNAME ? env.DB_MIGRATION_PASSWORD : env.DB_PASSWORD,
    database: env.DB_NAME,
  };
}
