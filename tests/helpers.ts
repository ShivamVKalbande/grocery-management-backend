import { createApp } from '../src/app';
import { pool } from '../src/config/database';
import { env } from '../src/config/env';
import { hashPassword } from '../src/utils/password';

/**
 * resetDb() empties every table. Refuse outright unless the configured database is clearly a test one.
 * Runs when this file is first imported, i.e. before any test can touch the database.
 */
function assertSafeTestDatabase(): void {
  const name = env.db.database;
  if (!/test/i.test(name)) {
    throw new Error(
      `Refusing to run: DB_NAME is "${name}", which doesn't look like a test database. ` +
        'These tests delete every row in the database they run against. Use a throwaway database with "test" in its name (see .env.test.example).'
    );
  }
}
assertSafeTestDatabase();

export const app = createApp();

const TABLES_IN_DEPENDENCY_ORDER = [
  'expenses',
  'recurring_bills',
  'salary_payments',
  'staff_salaries',
  'staff_profiles',
  'order_item_batches',
  'stock_batches',
  'customer_discounts',
  'product_price_tiers',
  'notifications',
  'audit_logs',
  'order_status_history',
  'invoices',
  'payments',
  'order_items',
  'orders',
  'inventory_transactions',
  'inventory',
  'discounts',
  'products',
  'master_products',
  'categories',
  'customers',
  'shop_users',
  'users',
  'shops',
];

let schemaChecked = false;
/** Fails once, in plain words, when the test database is missing tables from newer migrations. */
async function assertSchemaUpToDate(): Promise<void> {
  if (schemaChecked) return;
  const [rows] = await pool.query("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema()");
  const have = new Set((rows as { t: string }[]).map((r) => r.t.toLowerCase()));
  const missing = TABLES_IN_DEPENDENCY_ORDER.filter((t) => !have.has(t));
  if (missing.length) {
    throw new Error(
      `The test database "${process.env.DB_NAME}" is missing tables: ${missing.join(', ')}.\n` +
        'It hasn\'t had the newest migrations. Run this once, then run the tests again:\n\n    npm run migrate:test\n'
    );
  }
  schemaChecked = true;
}

/** Wipes all business data between tests, leaving the seeded `roles` table intact. */
export async function resetDb(): Promise<void> {
  assertSafeTestDatabase();
  await assertSchemaUpToDate();
  // One statement for all tables: PostgreSQL checks foreign keys across them together; ids start again from 1.
  await pool.query(`TRUNCATE TABLE ${TABLES_IN_DEPENDENCY_ORDER.join(', ')} RESTART IDENTITY CASCADE`);
  // Roles are reference data (never wiped above). Make sure they exist so a freshly created test database
  // works without remembering to run seeds/001_roles.sql first.
  await pool.query("INSERT INTO roles (id, name) VALUES (1, 'SHOP_OWNER'), (2, 'SHOP_MANAGER'), (3, 'SHOP_STAFF') ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name");
}

export async function closeDb(): Promise<void> {
  await pool.end();
}

/** Mirrors the manual bootstrap step documented in the README (there's no admin signup API by design). */
export async function createPlatformAdmin(mobile: string, password: string): Promise<void> {
  const hash = await hashPassword(password);
  await pool.query('INSERT INTO users (name, mobile, password_hash, is_platform_admin) VALUES (?, ?, ?, TRUE)', [
    'Test Admin',
    mobile,
    hash,
  ]);
}
