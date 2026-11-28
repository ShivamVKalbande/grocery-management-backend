/**
 * Creates (or resets the password of) a platform admin — the person who creates shops. There is no sign-up for
 * this role on purpose.
 *
 *   npm run create-admin -- --mobile 9000000001 --password "a-strong-password" --name "Platform Admin"
 */
import path from 'path';
import dotenv from 'dotenv';
import pg from 'pg';
import bcrypt from 'bcrypt';

dotenv.config({ path: path.join(__dirname, '..', '.env'), override: true });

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

  const client = new pg.Client({
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  await client.connect();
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
