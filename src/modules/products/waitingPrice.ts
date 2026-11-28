import { pool, RowDataPacket } from '../../config/database';
import { writeAuditLog } from '../audit/service';
import { notificationsService } from '../notifications/service';

/**
 * A price waiting for older stock to sell out.
 *
 * Example: 1 Colgate left at ₹80, 12 new arrive and the owner says "start ₹85 when the old stock is sold out".
 * Customers keep seeing (and paying) ₹80. The moment no stock older than the new delivery is left, ₹85 starts
 * by itself. Only one price is ever on screen; an order is always charged at the price shown when it was placed.
 */

/** How much stock older than the waiting delivery is still on the shelf. */
export async function oldStockLeft(shopId: number, productId: number, batchId: number): Promise<string> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(b.quantity_left), 0) AS q
     FROM stock_batches b JOIN stock_batches w ON w.id = :batchId
     WHERE b.shop_id = :shopId AND b.product_id = :productId AND b.quantity_left > 0
       AND (b.received_at < w.received_at OR (b.received_at = w.received_at AND b.id < w.id))`,
    { shopId, productId, batchId }
  );
  return Number(rows[0].q).toFixed(3);
}

/** After any stock goes out: if the older stock has run out, start the waiting price. Returns true if it started. */
export async function startWaitingPriceIfDue(shopId: number, productId: number): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT name, selling_price, mrp, next_selling_price, next_mrp, next_price_batch_id FROM products WHERE id = :productId AND shop_id = :shopId',
    { productId, shopId }
  );
  const p = rows[0];
  if (!p || (p.next_selling_price === null && p.next_mrp === null)) return false;
  // The waiting delivery was removed (should not happen) — nothing left to wait for.
  if (p.next_price_batch_id !== null && Number(await oldStockLeft(shopId, productId, p.next_price_batch_id)) > 0) return false;
  return startWaitingPriceNow(shopId, productId, null, 'old stock sold out');
}

/** Start the waiting price at once (owner's "Start now", or the old stock ran out). */
export async function startWaitingPriceNow(shopId: number, productId: number, userId: number | null, why: string): Promise<boolean> {
  const [res] = await pool.query<RowDataPacket[]>(
    "SELECT CONCAT_WS(' ', name, size_label) AS name, selling_price, mrp, next_selling_price, next_mrp FROM products WHERE id = :productId AND shop_id = :shopId",
    { productId, shopId }
  );
  const p = res[0];
  if (!p || (p.next_selling_price === null && p.next_mrp === null)) return false;
  await pool.query(
    `UPDATE products SET selling_price = COALESCE(next_selling_price, selling_price), mrp = COALESCE(next_mrp, mrp),
       next_selling_price = NULL, next_mrp = NULL, next_price_batch_id = NULL
     WHERE id = :productId AND shop_id = :shopId`,
    { productId, shopId }
  );
  await writeAuditLog({
    shopId,
    userId,
    action: 'UPDATE_PRODUCT_PRICE',
    entityType: 'PRODUCT',
    entityId: productId,
    oldValues: { sellingPrice: p.selling_price, mrp: p.mrp },
    newValues: { sellingPrice: p.next_selling_price ?? p.selling_price, mrp: p.next_mrp ?? p.mrp, why },
  });
  if (p.next_selling_price !== null && p.next_selling_price !== p.selling_price) {
    notificationsService.notifyVendor(shopId, 'PRICE_CHANGED', 'New price started', `${p.name}: now ₹${p.next_selling_price} (was ₹${p.selling_price}) — ${why}`);
  }
  return true;
}

export async function clearWaitingPrice(shopId: number, productId: number): Promise<void> {
  await pool.query(
    'UPDATE products SET next_selling_price = NULL, next_mrp = NULL, next_price_batch_id = NULL WHERE id = :productId AND shop_id = :shopId',
    { productId, shopId }
  );
}
