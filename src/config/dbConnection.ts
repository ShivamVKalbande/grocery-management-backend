/**
 * Where the database is, for the app and the scripts (migrate, create-admin):
 *   - DATABASE_URL (a hosted database such as Neon: one line with user, password, host, database and
 *     ?sslmode=require), or
 *   - DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME (your own PostgreSQL, as in local development).
 * DATABASE_URL wins when both are set.
 */
export function dbConnectionConfig(env: NodeJS.ProcessEnv = process.env) {
  const url = env.DATABASE_URL?.trim();
  if (url) {
    // pg understands sslmode=require in the URL; channel_binding is a libpq/psql option it doesn't need.
    const cleaned = url.replace(/([?&])channel_binding=[^&]*&?/, '$1').replace(/[?&]$/, '');
    return { connectionString: cleaned };
  }
  return {
    host: env.DB_HOST ?? 'localhost',
    port: Number(env.DB_PORT ?? 5432),
    user: env.DB_USER,
    password: env.DB_PASSWORD ?? '',
    database: env.DB_NAME,
  };
}

/** For messages: which database this is, without the password. */
export function describeDb(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL?.trim();
  if (url) {
    try {
      const u = new URL(url);
      return `${u.pathname.replace(/^\//, '')} (${u.hostname}, PostgreSQL)`;
    } catch {
      return 'DATABASE_URL (could not read it — check it is a postgresql://… address)';
    }
  }
  return `${env.DB_NAME} (${env.DB_HOST ?? 'localhost'}, PostgreSQL)`;
}
