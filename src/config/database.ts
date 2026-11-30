/**
 * PostgreSQL access for the whole backend.
 *
 * Repositories call `db.query<Rows>(sql, { name: value })` with `:name` placeholders, exactly as they did with
 * MySQL, and get `[rows]` back (or `[{ insertId, affectedRows }]` for INSERT/UPDATE/DELETE). This file turns
 * that into PostgreSQL's `$1, $2…` form:
 *   - `:name` → `$n` (the same name reuses the same `$n`); text in '…' quotes and `::type` casts are left alone
 *   - an array value expands for `IN (:ids)` → `IN ($1, $2, $3)`; an empty array becomes `IN (NULL)` (matches nothing)
 *   - INSERT without RETURNING gets `RETURNING *`, so `insertId` is the new row's id
 * Money and quantities (NUMERIC) come back as strings, so no rounding ever happens in JavaScript.
 */
import { dbConnectionConfig, describeDb } from './dbConnection';
import pg from 'pg';
import { env } from './env';

// BIGINT ids and COUNT(*) arrive as JS numbers (they stay far below 2^53). NUMERIC stays a string.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));
// A DATE column is a calendar day: keep it as 'YYYY-MM-DD' rather than a midnight timestamp in some time zone.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

/** One result row. */
export interface RowDataPacket {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [column: string]: any;
}
/** What an INSERT / UPDATE / DELETE returns. */
export interface ResultSetHeader {
  insertId: number;
  affectedRows: number;
}
type Params = Record<string, unknown> | unknown[] | undefined;

/** Anything you can run a query on: the pool, or one connection inside withTransaction(). */
export interface Queryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<T = any>(sql: string, params?: Params): Promise<[T, undefined]>;
}
export type PoolConnection = Queryable;
export type Pool = Queryable;
export type Db = Queryable;
/** Kept so older call sites read the same: `asQ(db).query(...)`. */
export const asQ = (db: Db): Queryable => db;

/** `:name` / `?` placeholders → `$n`, outside quoted text. Exported for tests. */
export function toPositional(sql: string, params: Params): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const byName = new Map<string, string>();
  const place = (v: unknown): string => {
    if (Array.isArray(v)) {
      if (v.length === 0) return 'NULL';
      return v.map((x) => place(x)).join(', ');
    }
    values.push(v === undefined ? null : v);
    return `$${values.length}`;
  };
  let positional = 0;
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      // copy a quoted string as is ('' is an escaped quote)
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === ':' && sql[i + 1] === ':') {
      out += '::';
      i += 2;
      continue;
    }
    if (ch === ':' && /[A-Za-z_]/.test(sql[i + 1] ?? '') && params && !Array.isArray(params)) {
      let j = i + 1;
      while (j < sql.length && /\w/.test(sql[j])) j++;
      const name = sql.slice(i + 1, j);
      if (Object.prototype.hasOwnProperty.call(params, name)) {
        const v = (params as Record<string, unknown>)[name];
        if (Array.isArray(v)) out += place(v);
        else {
          if (!byName.has(name)) byName.set(name, place(v));
          out += byName.get(name);
        }
      } else {
        throw new Error(`Query uses :${name} but no value was given for it`);
      }
      i = j;
      continue;
    }
    if (ch === '?' && Array.isArray(params)) {
      out += place(params[positional++]);
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, values };
}

const isWrite = (sql: string) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
const withReturning = (sql: string) =>
  /^\s*INSERT\b/i.test(sql) && !/\bRETURNING\b/i.test(sql) ? `${sql.replace(/;\s*$/, '')} RETURNING *` : sql;

async function run(client: pg.Pool | pg.PoolClient, sql: string, params: Params) {
  const { text, values } = toPositional(withReturning(sql), params);
  const res = await client.query(text, values);
  if (isWrite(sql) && !/\bRETURNING\b/i.test(sql)) {
    const header: ResultSetHeader = { insertId: Number(res.rows[0]?.id ?? 0), affectedRows: res.rowCount ?? 0 };
    return header;
  }
  return res.rows;
}

const raw = new pg.Pool({
  ...(env.db.url
    ? dbConnectionConfig({ DATABASE_URL: env.db.url })
    : { host: env.db.host, port: env.db.port, user: env.db.user, password: env.db.password, database: env.db.database }),
  max: env.db.connectionLimit,
  // Every connection works in the shop's time zone, so CURRENT_DATE and ::date mean "today in India".
  options: `-c TimeZone=${env.db.timeZone}`,
});

export const pool: Queryable & { end(): Promise<void> } = {
  async query(sql, params) {
    return [(await run(raw, sql, params)) as never, undefined];
  },
  end: () => raw.end(),
};

console.log('🔄 Initializing PostgreSQL database connection...');
console.log(`📡 Database Host: ${env.db.host}`);
console.log(`🔌 Database Port: ${env.db.port}`);
console.log(`🗄️ Database Name: ${env.db.database}`);

export async function checkDbConnection(): Promise<void> {
  try {
    console.log('⏳ Checking PostgreSQL database connection...');
    await raw.query('SELECT 1');
    console.log('✅ PostgreSQL database connected successfully!');
    console.log(`🗄️ Connected Database: ${describeDb()}`);
  } catch (error) {
    console.error('❌ PostgreSQL database connection failed!');
    console.error('Error Message:', error instanceof Error ? error.message : error);
    throw error;
  }
}

/**
 * Run a callback inside a transaction. Use this for any multi-statement write (order placement + stock + stock
 * history) so it all commits or all rolls back.
 */
export async function withTransaction<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const client = await raw.connect();
  const conn: PoolConnection = {
    async query(sql, params) {
      return [(await run(client, sql, params)) as never, undefined];
    },
  };
  try {
    await client.query('BEGIN');
    const result = await fn(conn);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const REQUIRED_ROLES = ['SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF'];

/** The three roles must exist (npm run migrate adds them). Checked at startup so a missing setup is explained. */
export async function checkSeedData(): Promise<void> {
  let names: Set<string>;
  try {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT name FROM roles');
    names = new Set(rows.map((r) => r.name as string));
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') {
      throw new Error('The database has no tables yet. Run  npm run migrate  in the backend folder, then start the server again.');
    }
    throw err;
  }
  const missing = REQUIRED_ROLES.filter((r) => !names.has(r));
  if (missing.length > 0) {
    throw new Error(`The roles table is missing: ${missing.join(', ')}. Run  npm run migrate  once, then start the server again.`);
  }
}
