import fs from 'fs';
import path from 'path';
import { pool, RowDataPacket } from './database';

export const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'migrations');


/**
 * Refuses to start on a database that is missing migrations, with the command to fix it, instead of failing later
 * with "column … does not exist" on the first request.
 */
export async function checkMigrations(): Promise<void> {
  if (!fs.existsSync(MIGRATIONS_DIR)) return; // e.g. a deployment that ships without the SQL files
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const [[t]] = await pool.query<RowDataPacket[]>("SELECT to_regclass('schema_migrations') AS t");
  const recorded = new Set<string>();
  if (t.t) {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT name FROM schema_migrations');
    rows.forEach((r) => recorded.add(r.name as string));
  }
  const missing = files.filter((f) => !recorded.has(f));
  if (missing.length > 0) {
    throw new Error(
      `The database is missing ${missing.length === 1 ? 'a migration' : `${missing.length} migrations`}: ${missing.join(', ')}.\n` +
        '  Stop the server, run  npm run migrate  in the backend folder, then start it again.'
    );
  }
}
