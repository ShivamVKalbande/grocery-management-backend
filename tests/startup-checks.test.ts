import { checkSeedData, pool } from '../src/config/database';
import { closeDb, resetDb } from './helpers';

// These tests delete roles on purpose, so put them back before leaving the database behind.
afterAll(async () => {
  await resetDb();
  await closeDb();
});
beforeEach(resetDb);

describe('startup checks explain a missing setup step instead of failing later', () => {
  it('passes when the three roles are present', async () => {
    await expect(checkSeedData()).resolves.toBeUndefined();
  });

  it('says what to run when the roles table is empty', async () => {
    await pool.query('DELETE FROM roles');
    await expect(checkSeedData()).rejects.toThrow(/npm run migrate/);
  });

  it('names exactly the roles that are missing', async () => {
    await pool.query("DELETE FROM roles WHERE name = 'SHOP_STAFF'");
    const err = await checkSeedData().catch((e: Error) => e);
    expect((err as Error).message).toContain('SHOP_STAFF');
    expect((err as Error).message).not.toContain('SHOP_OWNER');
  });
});
