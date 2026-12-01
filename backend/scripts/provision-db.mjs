// Creates the POS database and least-privilege roles on a standard PostgreSQL server and
// points backend/.env at it.
//
//   npm run db:provision
//   npm run db:provision -- --host localhost --port 5432 --superuser postgres --database afps
//   npm run db:provision -- --no-test-role        (skip the role used by the automated tests)
//
// psql asks for the superuser password itself (hidden input) — this script never sees it.
// Role passwords are generated here, stored only in backend/.env, and sent to the server
// as SCRAM verifiers, so they are never printed, logged or placed on a command line.
// Safe to re-run: existing roles keep their passwords unless --rotate is given.
import { join, resolve } from 'node:path';
import { backendRoot, connArgs, envPath, explainMissingTool, pg, pgInteractive, randomPassword, readEnv, scramVerifier, updateEnv } from './pg-tools.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const flag = (name) => args.includes(name);
const identifier = (value, what) => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
    console.error(`${what} "${value}" must be lower-case letters, digits and underscores.`);
    process.exit(1);
  }
  return value;
};

// --env-file lets the settings go to another file (used for rehearsals); default is backend/.env.
const envFile = option('--env-file') ? resolve(backendRoot, option('--env-file')) : envPath;
const env = readEnv(envFile);
const host = option('--host', 'localhost');
const port = option('--port', '5432');
const superuser = option('--superuser', 'postgres');
const database = identifier(option('--database', 'afps'), 'Database name');
const owner = identifier(option('--owner-role', `${database}_owner`), 'Owner role');
const app = identifier(option('--app-role', `${database}_app`), 'Runtime role');
const testRole = flag('--no-test-role') ? '' : identifier(option('--test-role', `${database}_test`), 'Test role');

// Keep the passwords already in .env when it points at this same server and roles.
const sameTarget = env.DB_HOST === host && env.DB_PORT === port;
const keep = (current, matches) => (!flag('--rotate') && sameTarget && matches && current ? current : randomPassword());
const ownerPassword = keep(env.DB_MIGRATION_PASSWORD, env.DB_MIGRATION_USERNAME === owner);
const appPassword = keep(env.DB_PASSWORD, env.DB_USERNAME === app);
const testPassword = testRole
  ? (!flag('--rotate') && env.TEST_DB_HOST === host && env.TEST_DB_PORT === port && env.TEST_DB_USERNAME === testRole && env.TEST_DB_PASSWORD) || randomPassword()
  : '';

console.log(`Provisioning database "${database}" on ${host}:${port}`);
console.log(`  owner role (migrations/backup): ${owner}`);
console.log(`  runtime role (API):             ${app}`);
if (testRole) console.log(`  test role (automated tests):    ${testRole}`);

/** Reads a password from the keyboard, echoing * for each character. It is never printed or stored. */
function promptHidden(question) {
  return new Promise((resolvePrompt, rejectPrompt) => {
    const stdin = process.stdin;
    let value = '';
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const finish = (fn, arg) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
      fn(arg);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(resolvePrompt, value);
        if (ch === '\u0003') return finish(rejectPrompt, new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else if (ch >= ' ') {
          value += ch;
          process.stdout.write('*');
        }
      }
    };
    stdin.on('data', onData);
  });
}

const psqlArgs = ['-h', host, '-p', port, '-U', superuser, '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', join(backendRoot, 'scripts', 'sql', 'provision.sql')];
const psqlEnv = {
  AFPS_DB_NAME: database,
  AFPS_OWNER: owner,
  AFPS_OWNER_VERIFIER: scramVerifier(ownerPassword),
  AFPS_APP: app,
  AFPS_APP_VERIFIER: scramVerifier(appPassword),
  AFPS_TEST_ROLE: testRole,
  AFPS_TEST_VERIFIER: testRole ? scramVerifier(testPassword) : '',
};

try {
  if (process.env.PGPASSWORD || !process.stdin.isTTY || flag('--psql-prompt')) {
    // Automation (PGPASSWORD / pgpass) or an explicit request: let psql authenticate by itself.
    await pgInteractive('psql', psqlArgs, psqlEnv);
  } else {
    console.log(`\nEnter the password of the PostgreSQL superuser "${superuser}" (each character shows as *).`);
    for (let attempt = 1; ; attempt++) {
      const superPassword = await promptHidden(`Password for ${superuser}: `);
      try {
        const { stdout } = await pg('psql', [...psqlArgs, '-w'], { password: superPassword, env: psqlEnv });
        process.stdout.write(stdout);
        break;
      } catch (err) {
        const wrongPassword = /password authentication failed|no password supplied/i.test(err?.stderr ?? '');
        if (!wrongPassword || attempt === 3) throw err;
        console.log('That password was not accepted. Try again.');
      }
    }
  }
} catch (err) {
  console.error(`\nProvisioning failed: ${explainMissingTool(err, 'psql')}`);
  console.error('backend/.env was not changed.');
  process.exit(1);
}

// Prove the new credentials work before switching the application to them.
const check = async (label, user, password, db, expectDdl) => {
  const { stdout } = await pg('psql', [...connArgs({ host, port, user }), '-d', db, '-X', '-w', '-Atc',
    `SELECT current_user || ' -> ' || current_database() || ' (schema changes: ' || has_schema_privilege(current_user, 'public', 'CREATE') || ')'`], { password });
  const line = stdout.trim();
  if (!line.endsWith(`(schema changes: ${expectDdl})`)) throw new Error(`${label}: unexpected privileges: ${line}`);
  console.log(`  ✓ ${label}: ${line}`);
};
try {
  console.log('\nVerifying the new logins:');
  await check('owner role', owner, ownerPassword, database, true);
  await check('runtime role', app, appPassword, database, false);
  if (testRole) {
    const { stdout } = await pg('psql', [...connArgs({ host, port, user: testRole }), '-d', 'postgres', '-X', '-w', '-Atc',
      `SELECT current_user || ' (may create test databases: ' || rolcreatedb || ')' FROM pg_roles WHERE rolname = current_user`], { password: testPassword });
    console.log(`  ✓ test role: ${stdout.trim()}`);
  }
} catch (err) {
  console.error(`\nThe roles were created but a login check failed: ${explainMissingTool(err, 'psql')}`);
  console.error('backend/.env was not changed. Check pg_hba.conf allows password logins from this host, then re-run.');
  process.exit(1);
}

updateEnv({ DB_HOST: host, DB_PORT: port, DB_USERNAME: app, DB_PASSWORD: appPassword, DB_NAME: database }, { file: envFile });
updateEnv(
  { DB_MIGRATION_USERNAME: owner, DB_MIGRATION_PASSWORD: ownerPassword },
  { file: envFile, heading: 'Owner role: used only by migrations, seed, backup and restore (never by the running API).' },
);
if (testRole) {
  updateEnv(
    { TEST_DB_HOST: host, TEST_DB_PORT: port, TEST_DB_USERNAME: testRole, TEST_DB_PASSWORD: testPassword },
    { file: envFile, heading: 'Automated tests: role allowed to create throw-away databases (remove to use the disposable built-in cluster).' },
  );
}
console.log(`\n${envFile} now points at this database (passwords were written there, not shown).`);
console.log('Next: `npm run db:migrate` for an empty database, or `npm run db:restore -- <backup.dump>` to load a backup.');
