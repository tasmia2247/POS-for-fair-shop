// Creates backend/.env from .env.example with freshly generated random secrets.
// Existing .env files are left untouched.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, '.env');

if (existsSync(target)) {
  console.log('.env already exists — leaving it unchanged.');
  process.exit(0);
}

// Hex only: no characters that .env parsers treat specially (#, quotes, spaces, =).
const secret = (bytes) => randomBytes(bytes).toString('hex');
// Satisfies the password policy (letters + digits) whatever the random part contains.
const password = () => `Fp${secret(7)}9`;
const values = {
  DB_PASSWORD: secret(16),
  JWT_ACCESS_SECRET: secret(48),
  SEED_ADMIN_PASSWORD: password(),
  SEED_DEMO_USER_PASSWORD: password(),
  SEED_DEMO_DATA: 'true',
};

const content = readFileSync(join(root, '.env.example'), 'utf8')
  .split(/\r?\n/)
  .map((line) => {
    const key = line.split('=')[0];
    return key in values ? `${key}=${values[key]}` : line;
  })
  .join('\n');

writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
console.log('Created backend/.env with generated secrets.');
console.log('The initial Super Admin password is in SEED_ADMIN_PASSWORD inside that file.');
console.log('Next: `npm run db:provision` to create the database and roles on your PostgreSQL server.');
