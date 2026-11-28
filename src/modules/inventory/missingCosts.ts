import { pool, RowDataPacket, withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog } from '../audit/service';
import { Ctx } from '../../utils/params';
import { notificationsService } from '../notifications/service';

/**
 * "Costs to fill in": stock that came in without a purchase price (usually a delivery a staff member recorded,
 * since staff may not see or enter costs). Its sales show in the profit report as "cost not known" until the
 * owner or a manager fills the price in here; then the cost of every sale that used that stock is worked out.
 */

/** Tells the owner and managers that a delivery is waiting for its purchase price. */
export async function notifyMissingCost(shopId: number, productName: string, quantity: string, unit: string, byName: string | null): Promise<void> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT su.user_id FROM shop_users su JOIN roles r ON r.id = su.role_id
     WHERE su.shop_id = :shopId AND su.status = 'ACTIVE' AND r.name IN ('SHOP_OWNER', 'SHOP_MANAGER')`,
    { shopId }
  );
  const who = byName ? `${byName} recorded` : 'Recorded';
  for (const r of rows) {
    notificationsService.notifyTeamMember(
      shopId,
      r.user_id,
      'COST_MISSING',
      'Purchase price needed',
      `${who} ${Number(quantity)} ${unit} ${productName} without a purchase price. Fill it in under Stock → Costs to fill in.`
    );
  }
}

export const missingCosts = {
  async count(shopId: number): Promise<number> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM stock_batches b JOIN products p ON p.id = b.product_id AND p.deleted_at IS NULL
       WHERE b.shop_id = :shopId AND b.purchase_price IS NULL`,
      { shopId }
    );
    return Number(rows[0].n);
  },

  async list(shopId: number) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT b.id, b.product_id, p.name, p.size_label, p.unit, p.purchase_price AS last_purchase_price,
              b.quantity_received, b.quantity_left, b.source, b.note, b.received_at, u.name AS recorded_by
       FROM stock_batches b
       JOIN products p ON p.id = b.product_id AND p.shop_id = b.shop_id AND p.deleted_at IS NULL
       LEFT JOIN users u ON u.id = b.created_by
       WHERE b.shop_id = :shopId AND b.purchase_price IS NULL
       ORDER BY b.received_at DESC, b.id DESC
       LIMIT 200`,
      { shopId }
    );
    return rows.map((r) => ({
      batchId: r.id,
      productId: r.product_id,
      name: r.name,
      sizeLabel: r.size_label,
      unit: r.unit,
      lastPurchasePrice: r.last_purchase_price, // a hint: what the shop paid before
      quantityReceived: r.quantity_received,
      quantityLeft: r.quantity_left,
      source: r.source,
      note: r.note,
      receivedAt: r.received_at,
      recordedBy: r.recorded_by,
    }));
  },

  /** Fills in what one unit of this delivery cost, and works out the cost of the sales that used it. */
  async fill(ctx: Ctx, batchId: number, purchasePrice: string) {
    const result = await withTransaction(async (conn) => {
      const [b] = await conn.query<RowDataPacket[]>(
        'SELECT id, product_id, purchase_price, received_at FROM stock_batches WHERE id = :batchId AND shop_id = :shopId FOR UPDATE',
        { batchId, shopId: ctx.shopId }
      );
      if (b.length === 0) throw new AppError(404, 'Stock entry not found', 'NOT_FOUND');
      if (b[0].purchase_price !== null) throw new AppError(409, 'This stock already has a purchase price', 'COST_ALREADY_SET');
      const productId = b[0].product_id as number;

      await conn.query('UPDATE stock_batches SET purchase_price = :purchasePrice WHERE id = :batchId', { purchasePrice, batchId });

      // Sales that used this stock: their cost is known now if every batch they came from has a price.
      const [lines] = await conn.query<RowDataPacket[]>(
        `SELECT oi.id, oi.quantity,
                SUM(l.quantity * sb.purchase_price) AS cost,
                COUNT(*) FILTER (WHERE sb.purchase_price IS NULL) AS unknown,
                SUM(l.quantity) AS linked
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.shop_id = :shopId
         JOIN order_item_batches l ON l.order_item_id = oi.id
         JOIN stock_batches sb ON sb.id = l.batch_id
         WHERE oi.id IN (SELECT order_item_id FROM order_item_batches WHERE batch_id = :batchId)
         GROUP BY oi.id, oi.quantity`,
        { batchId, shopId: ctx.shopId }
      );
      let salesUpdated = 0;
      for (const l of lines) {
        // Only when the batches account for the whole line (older lines may have stock with no batch behind it).
        if (Number(l.unknown) > 0 || Number(l.linked) < Number(l.quantity) || Number(l.linked) <= 0) continue;
        await conn.query(
          `UPDATE order_items SET cost_total = ROUND(:cost, 2), cost_price = ROUND(:cost / :linked, 2) WHERE id = :id`,
          { cost: l.cost, linked: l.linked, id: l.id }
        );
        salesUpdated++;
      }

      // The product's purchase price is what the newest delivery cost.
      const [newest] = await conn.query<RowDataPacket[]>(
        'SELECT id FROM stock_batches WHERE shop_id = :shopId AND product_id = :productId ORDER BY received_at DESC, id DESC LIMIT 1',
        { shopId: ctx.shopId, productId }
      );
      const [prod] = await conn.query<RowDataPacket[]>('SELECT purchase_price FROM products WHERE id = :productId AND shop_id = :shopId', { productId, shopId: ctx.shopId });
      const oldProductPrice = prod[0]?.purchase_price ?? null;
      if (newest[0]?.id === batchId || oldProductPrice === null) {
        await conn.query('UPDATE products SET purchase_price = :purchasePrice WHERE id = :productId AND shop_id = :shopId', { purchasePrice, productId, shopId: ctx.shopId });
      }
      return { productId, salesUpdated };
    });

    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'FILL_STOCK_COST',
      entityType: 'PRODUCT',
      entityId: result.productId,
      newValues: { batchId, purchasePrice, salesUpdated: result.salesUpdated },
    });
    return { batchId, purchasePrice, ...result, stillToFill: await this.count(ctx.shopId) };
  },
};
