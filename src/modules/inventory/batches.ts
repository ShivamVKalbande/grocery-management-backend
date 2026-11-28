import { asQ, Db, pool, PoolConnection, ResultSetHeader, RowDataPacket } from '../../config/database';
import { fromUnits, toUnits } from '../../utils/decimal';

/**
 * Stock batches: every delivery keeps the purchase price it came in at. Stock always leaves oldest first
 * (first in, first out), so when 5 Colgate bought at ₹80 are left and 20 more arrive at ₹85, the next 5 sold
 * cost ₹80 each and the 20 after that ₹85. The selling price is the product's one current price; batches only
 * decide what each sale cost the shop, which is what the profit report uses.
 *
 * Every function here runs on the caller's transaction connection, after the caller has locked the product's
 * inventory row, so batches always add up to the stock figure.
 */

export type BatchSource = 'OPENING' | 'PURCHASE' | 'ADD' | 'RETURN' | 'CANCELLED_ORDER' | 'EXISTING';

export interface Taken {
  batchId: number | null; // null = stock with no batch behind it (should not happen after migration 008)
  quantity: string;
  purchasePrice: string | null;
  sellingPrice: string | null; // what this part sells at (null: the product's current price)
}

export async function addBatch(
  conn: PoolConnection,
  p: { shopId: number; productId: number; quantity: string; purchasePrice: string | null; sellingPrice?: string | null; source: BatchSource; note?: string | null; userId?: number | null }
): Promise<number> {
  // New stock sells at the product's current price unless told otherwise.
  const [res] = await conn.query<ResultSetHeader>(
    `INSERT INTO stock_batches (shop_id, product_id, quantity_received, quantity_left, purchase_price, selling_price, source, note, created_by)
     VALUES (:shopId, :productId, :quantity, :quantity, :purchasePrice,
             COALESCE(:sellingPrice, (SELECT selling_price FROM products WHERE id = :productId AND shop_id = :shopId)), :source, :note, :userId)`,
    { ...p, sellingPrice: p.sellingPrice ?? null, note: p.note ?? null, userId: p.userId ?? null }
  );
  return res.insertId;
}

/** Takes `quantity` out of the product's batches, oldest first, and says which batches it came from. */
export async function takeOldestFirst(conn: PoolConnection, shopId: number, productId: number, quantity: string): Promise<Taken[]> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id, quantity_left, purchase_price, selling_price FROM stock_batches
     WHERE shop_id = :shopId AND product_id = :productId AND quantity_left > 0
     ORDER BY received_at, id FOR UPDATE`,
    { shopId, productId }
  );
  let need = toUnits(quantity, 3);
  const taken: Taken[] = [];
  for (const r of rows) {
    if (need === 0n) break;
    const left = toUnits(r.quantity_left, 3);
    const take = left < need ? left : need;
    await conn.query('UPDATE stock_batches SET quantity_left = :left WHERE id = :id', { id: r.id, left: fromUnits(left - take, 3) });
    taken.push({ batchId: r.id, quantity: fromUnits(take, 3), purchasePrice: r.purchase_price, sellingPrice: r.selling_price });
    need -= take;
  }
  // Stock the batches don't account for has no known cost.
  if (need > 0n) taken.push({ batchId: null, quantity: fromUnits(need, 3), purchasePrice: null, sellingPrice: null });
  return taken;
}

/** What the taken stock cost the shop in total, or null if any part of it has no known purchase price. */
export function costOf(taken: Taken[]): string | null {
  let paise = 0n;
  for (const t of taken) {
    if (t.purchasePrice === null) return null;
    // price (2 dp) × quantity (3 dp) = 5 dp; round half-up to the paisa.
    const raw = toUnits(t.purchasePrice, 2) * toUnits(t.quantity, 3);
    paise += (raw + 500n) / 1000n;
  }
  return fromUnits(paise, 2);
}

/** Records which batches a sale line used (so a cancellation can put the stock back where it came from). */
export async function linkSaleToBatches(conn: PoolConnection, orderItemId: number, taken: Taken[]): Promise<void> {
  for (const t of taken) {
    if (t.batchId === null) continue;
    // Upsert: weighing out a little extra later can take more from a batch the line already used.
    await conn.query('INSERT INTO order_item_batches (order_item_id, batch_id, quantity) VALUES (:orderItemId, :batchId, :quantity) ON CONFLICT (order_item_id, batch_id) DO UPDATE SET quantity = order_item_batches.quantity + EXCLUDED.quantity', {
      orderItemId,
      batchId: t.batchId,
      quantity: t.quantity,
    });
  }
}

/** Puts a cancelled sale line's stock back into the batches it came from, at their original purchase prices. */
export async function returnSaleToBatches(
  conn: PoolConnection,
  p: { shopId: number; productId: number; orderItemId: number; quantity: string; fallbackPurchasePrice: string | null }
): Promise<void> {
  const [rows] = await conn.query<RowDataPacket[]>('SELECT batch_id, quantity FROM order_item_batches WHERE order_item_id = :id', { id: p.orderItemId });
  let accounted = 0n;
  for (const r of rows) {
    await conn.query('UPDATE stock_batches SET quantity_left = quantity_left + :q WHERE id = :id AND shop_id = :shopId', { q: r.quantity, id: r.batch_id, shopId: p.shopId });
    accounted += toUnits(r.quantity, 3);
  }
  const rest = toUnits(p.quantity, 3) - accounted;
  // Orders placed before batches existed: the stock comes back as a new batch at the cost recorded on the sale.
  if (rest > 0n) {
    await addBatch(conn, { shopId: p.shopId, productId: p.productId, quantity: fromUnits(rest, 3), purchasePrice: p.fallbackPurchasePrice, source: 'CANCELLED_ORDER', note: 'Order cancelled' });
  }
}

export interface BatchView {
  id: number;
  quantityReceived: string;
  quantityLeft: string;
  purchasePrice: string | null;
  source: BatchSource;
  note: string | null;
  receivedAt: Date;
}

/** The stock on the shelf, by the price it was bought at, oldest (sold next) first. */
export async function listBatchesOnHand(shopId: number, productId: number): Promise<BatchView[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, quantity_received, quantity_left, purchase_price, selling_price, source, note, received_at FROM stock_batches
     WHERE shop_id = :shopId AND product_id = :productId AND quantity_left > 0 ORDER BY received_at, id`,
    { shopId, productId }
  );
  return rows.map((r) => ({
    id: r.id,
    quantityReceived: r.quantity_received,
    quantityLeft: r.quantity_left,
    purchasePrice: r.purchase_price,
    sellingPrice: r.selling_price,
    source: r.source,
    note: r.note,
    receivedAt: r.received_at,
  }));
}

/**
 * Less was packed than was taken for a sale line: put the difference back, into the newest batches the line used
 * first (they're the ones that would have been sold last). Returns what that stock had cost.
 */
export async function returnPartOfSale(conn: PoolConnection, p: { shopId: number; orderItemId: number; productId: number; quantity: string; fallbackPurchasePrice: string | null }): Promise<string | null> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT l.batch_id, l.quantity, b.purchase_price FROM order_item_batches l JOIN stock_batches b ON b.id = l.batch_id
     WHERE l.order_item_id = :id ORDER BY b.received_at DESC, b.id DESC FOR UPDATE`,
    { id: p.orderItemId }
  );
  let need = toUnits(p.quantity, 3);
  const back: Taken[] = [];
  for (const r of rows) {
    if (need === 0n) break;
    const linked = toUnits(r.quantity, 3);
    const give = linked < need ? linked : need;
    await conn.query('UPDATE stock_batches SET quantity_left = quantity_left + :q WHERE id = :id', { q: fromUnits(give, 3), id: r.batch_id });
    await conn.query('UPDATE order_item_batches SET quantity = :q WHERE order_item_id = :item AND batch_id = :batch', { q: fromUnits(linked - give, 3), item: p.orderItemId, batch: r.batch_id });
    back.push({ batchId: r.batch_id, quantity: fromUnits(give, 3), purchasePrice: r.purchase_price, sellingPrice: null });
    need -= give;
  }
  if (need > 0n) {
    await addBatch(conn, { shopId: p.shopId, productId: p.productId, quantity: fromUnits(need, 3), purchasePrice: p.fallbackPurchasePrice, source: 'RETURN', note: 'Packed less than ordered' });
    back.push({ batchId: null, quantity: fromUnits(need, 3), purchasePrice: p.fallbackPurchasePrice, sellingPrice: null });
  }
  return costOf(back);
}
