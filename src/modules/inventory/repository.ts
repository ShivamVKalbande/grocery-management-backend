import { pool, ResultSetHeader, RowDataPacket, withTransaction } from '../../config/database';
import { toUnits, fromUnits } from '../../utils/decimal';
import { addBatch, takeOldestFirst } from './batches';

export interface InventoryRow extends RowDataPacket {
  product_id: number;
  current_stock: string;
  min_stock_threshold: string;
  name: string;
}

const ADDITIVE = new Set(['PURCHASE', 'RETURN', 'MANUAL_ADD', 'ADJUSTMENT_ADD']);
const SUBTRACTIVE = new Set(['SALE', 'DAMAGE', 'EXPIRY', 'MANUAL_REMOVE']);

export const inventoryRepository = {
  async getForProduct(shopId: number, productId: number): Promise<InventoryRow | undefined> {
    const [rows] = await pool.query<InventoryRow[]>(
      `SELECT i.product_id, i.current_stock, p.min_stock_threshold, CONCAT_WS(' ', p.name, p.size_label) AS name
       FROM inventory i JOIN products p ON p.id = i.product_id
       WHERE i.shop_id = :shopId AND i.product_id = :productId AND p.deleted_at IS NULL LIMIT 1`,
      { shopId, productId }
    );
    return rows[0];
  },

  async listLowStock(shopId: number): Promise<InventoryRow[]> {
    const [rows] = await pool.query<InventoryRow[]>(
      `SELECT i.product_id, i.current_stock, p.min_stock_threshold, CONCAT_WS(' ', p.name, p.size_label) AS name
       FROM inventory i JOIN products p ON p.id = i.product_id
       WHERE i.shop_id = :shopId AND p.deleted_at IS NULL AND i.current_stock <= p.min_stock_threshold
       ORDER BY (i.current_stock - p.min_stock_threshold) ASC`,
      { shopId }
    );
    return rows;
  },

  /**
   * Applies a signed stock change and logs the transaction atomically, row-locked
   * so two concurrent adjustments (e.g. two simultaneous sales) can't race past
   * each other and push stock negative. ADJUSTMENT can go either way via `signed`.
   */
  async applyAdjustment(
    shopId: number,
    productId: number,
    type: string,
    quantity: string,
    reason: string | undefined,
    userId: number,
    signed?: 'ADD' | 'REMOVE',
    // For stock coming in: what this lot cost per unit. undefined = the product's purchase price;
    // null = not known yet (a staff member recorded it; it waits in "Costs to fill in").
    purchasePrice?: string | null
  ): Promise<{ balanceAfter: string }> {
    return withTransaction(async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT current_stock FROM inventory WHERE shop_id = :shopId AND product_id = :productId FOR UPDATE',
        { shopId, productId }
      );
      if (rows.length === 0) {
        throw Object.assign(new Error('Product has no inventory row'), { code: 'NO_INVENTORY_ROW' });
      }

      const current = toUnits(rows[0].current_stock as string, 3);
      const delta = toUnits(quantity, 3);
      const direction = signed ?? (ADDITIVE.has(type) ? 'ADD' : SUBTRACTIVE.has(type) ? 'REMOVE' : 'ADD');
      const signedDelta = direction === 'REMOVE' ? -delta : delta;
      const newBalance = current + signedDelta;

      if (newBalance < 0n) {
        throw Object.assign(new Error('Adjustment would make stock negative'), { code: 'INSUFFICIENT_STOCK' });
      }

      const balanceAfter = fromUnits(newBalance, 3);

      await conn.query('UPDATE inventory SET current_stock = :balanceAfter WHERE shop_id = :shopId AND product_id = :productId', {
        balanceAfter,
        shopId,
        productId,
      });

      await conn.query(
        `INSERT INTO inventory_transactions (shop_id, product_id, type, quantity, balance_after, reason, created_by)
         VALUES (:shopId, :productId, :type, :quantity, :balanceAfter, :reason, :userId)`,
        { shopId, productId, type, quantity: fromUnits(signedDelta, 3), balanceAfter, reason: reason ?? null, userId }
      );

      if (direction === 'ADD') {
        const [p] = await conn.query<RowDataPacket[]>('SELECT purchase_price FROM products WHERE id = :productId AND shop_id = :shopId', { productId, shopId });
        await addBatch(conn, {
          shopId,
          productId,
          quantity,
          purchasePrice: purchasePrice === undefined ? ((p[0]?.purchase_price as string | null) ?? null) : purchasePrice,
          source: type === 'PURCHASE' ? 'PURCHASE' : type === 'RETURN' ? 'RETURN' : 'ADD',
          note: reason ?? null,
          userId,
        });
      } else {
        await takeOldestFirst(conn, shopId, productId, quantity);
      }

      return { balanceAfter };
    });
  },

  /**
   * Stock count: sets stock to what was physically counted, logging the difference as one ADJUSTMENT.
   * Row-locked, so a sale happening at the same moment is not lost. No change → nothing is written.
   */
  async setCountedStock(
    shopId: number,
    productId: number,
    counted: string,
    reason: string,
    userId: number
  ): Promise<{ before: string; after: string; change: string } | null> {
    return withTransaction(async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT i.current_stock, p.purchase_price FROM inventory i JOIN products p ON p.id = i.product_id
         WHERE i.shop_id = :shopId AND i.product_id = :productId AND p.deleted_at IS NULL FOR UPDATE`,
        { shopId, productId }
      );
      if (rows.length === 0) throw Object.assign(new Error('Product has no inventory row'), { code: 'NO_INVENTORY_ROW' });

      const before = toUnits(rows[0].current_stock as string, 3);
      const after = toUnits(counted, 3);
      const delta = after - before;
      if (delta === 0n) return null;

      const afterStr = fromUnits(after, 3);
      const size = fromUnits(delta < 0n ? -delta : delta, 3);
      await conn.query('UPDATE inventory SET current_stock = :afterStr WHERE shop_id = :shopId AND product_id = :productId', { afterStr, shopId, productId });
      await conn.query(
        `INSERT INTO inventory_transactions (shop_id, product_id, type, quantity, balance_after, reason, created_by)
         VALUES (:shopId, :productId, 'ADJUSTMENT', :quantity, :afterStr, :reason, :userId)`,
        { shopId, productId, quantity: fromUnits(delta, 3), afterStr, reason, userId }
      );
      if (delta > 0n) {
        await addBatch(conn, { shopId, productId, quantity: size, purchasePrice: (rows[0].purchase_price as string | null) ?? null, source: 'ADD', note: reason, userId });
      } else {
        await takeOldestFirst(conn, shopId, productId, size);
      }
      return { before: fromUnits(before, 3), after: afterStr, change: fromUnits(delta, 3) };
    });
  },

  async listTransactions(shopId: number, productId: number, page: number, limit: number) {
    const [countRows] = await pool.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM inventory_transactions WHERE shop_id = :shopId AND product_id = :productId',
      { shopId, productId }
    );
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, type, quantity, balance_after, reason, created_by, created_at
       FROM inventory_transactions WHERE shop_id = :shopId AND product_id = :productId
       ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset`,
      { shopId, productId, limit, offset: (page - 1) * limit }
    );
    return { rows, total: Number(countRows[0].n) };
  },
};
