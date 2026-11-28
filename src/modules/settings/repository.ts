import { RowDataPacket } from 'mysql2';
import { pool } from '../../config/database';

export const settingsRepository = {
  async get(shopId: number): Promise<{ staff_max_discount_percent: string } | undefined> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT staff_max_discount_percent FROM shops WHERE id = :shopId LIMIT 1', { shopId });
    return rows[0] as { staff_max_discount_percent: string } | undefined;
  },

  async setStaffMaxDiscount(shopId: number, percent: string): Promise<void> {
    await pool.query('UPDATE shops SET staff_max_discount_percent = :percent WHERE id = :shopId', { shopId, percent });
  },
};
