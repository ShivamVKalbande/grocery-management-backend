/**
 * Creates (or resets the password of) a platform admin — the person who creates shops. There is no sign-up for
 * this role on purpose.
 *
 *   npm run create-admin -- --mobile 9000000001 --password "a-strong-password" --name "Platform Admin"
 *   (for a hosted database, put DATABASE_URL in front: see the deployment guide)
 */
import path from 'path';
import dotenv from 'dotenv';
import pg from 'pg';
import bcrypt from 'bcrypt';
import { dbConnectionConfig, describeDb } from '../src/config/dbConnection';

// A DATABASE_URL given on the command line (e.g. Neon's) wins over .env; without one, .env's settings are used.
const givenUrl = process.env.DATABASE_URL;
dotenv.config({ path: path.join(__dirname, '..', '.env'), override: !givenUrl });

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};

async function main() {
  const mobile = arg('mobile');
  const password = arg('password');
  const name = arg('name') ?? 'Platform Admin';
  if (!mobile || !/^\d{10}$/.test(mobile)) throw new Error('Give a 10-digit mobile: --mobile 9000000001');
  if (!password || password.length < 8) throw new Error('Give a password of at least 8 characters: --password "…"');

  const client = new pg.Client(dbConnectionConfig());
  await client.connect();
  console.log(`Database: ${describeDb()}`);
  const hash = await bcrypt.hash(password, Number(process.env.BCRYPT_ROUNDS ?? 10));
  const { rows } = await client.query<{ id: string; created: boolean }>(
    `INSERT INTO users (name, mobile, password_hash, is_platform_admin) VALUES ($1, $2, $3, TRUE)
     ON CONFLICT (mobile) DO UPDATE SET password_hash = EXCLUDED.password_hash, is_platform_admin = TRUE
     RETURNING id, (xmax = 0) AS created`,
    [name, mobile, hash]
  );
  console.log(rows[0].created ? `✓ Platform admin created (mobile ${mobile}).` : `✓ ${mobile} is now a platform admin; password reset.`);
  await client.end();
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
