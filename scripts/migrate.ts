/**
 * Applies the SQL files in migrations/ that a database doesn't have yet, in order, and remembers which ones ran.
 *
 *   npm run migrate          → the database in .env (the one you use by hand)
 *   npm run migrate:test     → the database in .env.test (the one the automated tests wipe)
 *   add -- --status          → only list what is applied and what is missing
 *   add -- --mark-applied F  → record F as applied WITHOUT running it (only for a file whose changes are all there)
 *
 * PostgreSQL runs each file inside one transaction: if anything in it fails, none of it is applied, so a database
 * can never be left with half a migration. Fix the problem and run the command again.
 */
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import pg from 'pg';
import { dbConnectionConfig, describeDb } from '../src/config/dbConnection';

const args = process.argv.slice(2);
const useTest = args.includes('--test');
const statusOnly = args.includes('--status');
const markIdx = args.indexOf('--mark-applied');
const markApplied = markIdx === -1 ? null : args[markIdx + 1];
const envFile = path.join(__dirname, '..', useTest ? '.env.test' : '.env');
// On a host (Render…) there is no .env file: the settings come from the dashboard's environment variables.
const hostedUrl = !useTest && process.env.DATABASE_URL;
if (fs.existsSync(envFile)) {
  dotenv.config({ path: envFile, override: !hostedUrl }); // a DATABASE_URL given on the command line wins over .env
} else if (!hostedUrl) {
  console.error(`✗ ${path.basename(envFile)} not found. Copy ${path.basename(envFile)}.example to ${path.basename(envFile)} and fill in the database settings (or set DATABASE_URL).`);
  process.exit(1);
}

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

async function main() {
  const usingUrl = !useTest && !!process.env.DATABASE_URL;
  const dbName = usingUrl ? describeDb() : process.env.DB_NAME;
  if (!dbName) throw new Error(`DB_NAME is missing in ${path.basename(envFile)}`);
  if (useTest && !/test/i.test(dbName)) throw new Error(`.env.test points at "${dbName}". The test database's name must contain "test", because the tests delete everything in it.`);

  const client = new pg.Client(usingUrl ? dbConnectionConfig() : dbConnectionConfig({ ...process.env, DATABASE_URL: '' }));
  try {
    await client.connect();
  } catch (e) {
    const err = e as { code?: string; message: string };
    if (err.code === '3D000') throw new Error(`The database "${dbName}" doesn't exist yet. Create it first (see README: "Set up PostgreSQL"), then run this again.`);
    if (err.code === '28P01') throw new Error(`PostgreSQL refused the user "${process.env.DB_USER}": wrong password in ${path.basename(envFile)}?`);
    if (err.code === 'ECONNREFUSED') throw new Error(`Can't reach PostgreSQL at ${process.env.DB_HOST}:${process.env.DB_PORT ?? 5432}. Is it installed and running?`);
    throw e;
  }
  console.log(`Database: ${usingUrl ? dbName : `${dbName} (${process.env.DB_HOST ?? 'localhost'}, PostgreSQL)`}`);

  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();

  if (markIdx !== -1) {
    if (!markApplied || !files.includes(markApplied)) {
      console.error(markApplied ? `✗ ${markApplied} is not in the migrations folder.` : `✗ Give the file name from migrations/, e.g. --mark-applied ${files[0]}`);
      await client.end();
      process.exit(1);
    }
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING', [markApplied]);
    console.log(`  ✓ ${markApplied} recorded as already applied (not run).`);
    await client.end();
    return;
  }

  const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));
  const pending = files.filter((f) => !applied.has(f));

  if (statusOnly) {
    for (const f of files) console.log(`  ${applied.has(f) ? '✓' : '✗ missing'}  ${f}`);
    await client.end();
    return;
  }
  if (pending.length === 0) console.log('  Up to date: every migration is applied.');

  for (const f of pending) {
    process.stdout.write(`  → ${f} … `);
    try {
      await client.query('BEGIN');
      await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await client.query('COMMIT');
      console.log('done');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      console.log('FAILED');
      console.error(`\n✗ ${f}: ${(e as Error).message}\nNothing in this file was applied (and nothing after it). Fix the problem and run the command again.`);
      await client.end();
      process.exit(1);
    }
  }

  // The three roles everything depends on (safe to run every time).
  await client.query(fs.readFileSync(path.join(__dirname, '..', 'seeds', '001_roles.sql'), 'utf8'));
  console.log('  ✓ roles present');
  await client.end();
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
