import { RowDataPacket, withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { addMoney, fromUnits, subtractMoney, toUnits } from '../../utils/decimal';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { costOf, linkSaleToBatches, returnPartOfSale, takeOldestFirst } from '../inventory/batches';
import { PackingInput } from './validation';

/**
 * Recording what was really weighed out. A customer orders 10 KG of sugar and pays for 10 KG, always; the scale
 * says 10.010 KG. Recording 10.010 takes the extra 10 g out of stock (oldest batch first, like any sale), so the
 * stock figure stays true, and the cost of that 10 g counts against profit. Packing less puts the difference back.
 *
 * The difference must be within the allowed percentage (the product's own, or the shop's default). Staff can't
 * go beyond it; the owner or a manager can, by approving it. Only weighed goods (KG, GRAM, LITER, ML), and only
 * until the order is completed. Recording again replaces the earlier figure.
 */

export const WEIGHED_UNITS = ['KG', 'GRAM', 'LITER', 'ML'];
const PACKABLE = ['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'];

/** The largest allowed difference for an ordered quantity, in the same unit (3 decimals). */
export function allowedDifference(ordered: string, percent: string): string {
  // ordered (3 dp) × percent (2 dp) ÷ 100 → 3 dp, rounded down so the limit is never more generous than set.
  return fromUnits((toUnits(ordered, 3) * toUnits(percent, 2)) / 10000n, 3);
}

const pretty = (q: string) => q.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');

export async function recordPacking(ctx: Ctx, orderId: number, input: PackingInput) {
  const canApprove = ctx.role === 'SHOP_OWNER' || ctx.role === 'SHOP_MANAGER';
  if (input.approveOverLimit && !canApprove) throw new AppError(403, 'Only the owner or a manager can approve a bigger difference', 'FORBIDDEN');

  return withTransaction(async (conn) => {
    const [orders] = await conn.query<RowDataPacket[]>('SELECT id, order_number, status FROM orders WHERE id = :orderId AND shop_id = :shopId FOR UPDATE', {
      orderId,
      shopId: ctx.shopId,
    });
    const order = orders[0];
    if (!order) throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
    if (!PACKABLE.includes(order.status)) {
      throw new AppError(409, order.status === 'PLACED' ? 'Accept the order before recording packed weights' : 'This order is finished; packed weights can no longer change', 'NOT_PACKABLE');
    }

    const [lines] = await conn.query<RowDataPacket[]>(
      `SELECT oi.id, oi.product_id, oi.quantity, oi.packed_quantity, oi.packing_cost, oi.cost_price, p.name, p.unit,
              COALESCE(p.weigh_tolerance_percent, s.weigh_tolerance_percent) AS tolerance
       FROM order_items oi JOIN products p ON p.id = oi.product_id JOIN shops s ON s.id = :shopId
       WHERE oi.order_id = :orderId FOR UPDATE`,
      { orderId, shopId: ctx.shopId }
    );
    const changes: Record<string, unknown>[] = [];

    for (const entry of input.items) {
      const line = lines.find((l) => l.product_id === entry.productId);
      if (!line) throw new AppError(404, 'That product is not in this order', 'ITEM_NOT_FOUND');
      if (!WEIGHED_UNITS.includes(line.unit)) throw new AppError(400, `${line.name} is sold by the piece, so there is no weight to record`, 'NOT_WEIGHED');

      const ordered = toUnits(line.quantity, 3);
      const packed = toUnits(entry.packedQuantity, 3);
      const diff = packed - ordered;
      const limit = toUnits(allowedDifference(line.quantity, line.tolerance), 3);
      const absDiff = diff < 0n ? -diff : diff;
      if (absDiff > limit && !input.approveOverLimit) {
        throw new AppError(
          409,
          `${line.name}: ${pretty(fromUnits(packed, 3))} ${line.unit} is ${pretty(fromUnits(absDiff, 3))} ${line.unit} ${diff > 0n ? 'more' : 'less'} than the ${pretty(line.quantity)} ordered. ` +
            `The allowed difference is ${pretty(fromUnits(limit, 3))} ${line.unit} (${Number(line.tolerance)}%). Weigh again${canApprove ? ', or approve the difference' : ', or ask the owner or a manager to approve it'}.`,
          'OVER_WEIGH_LIMIT'
        );
      }

      // Move stock by the change since the last recording (first time: since the ordered quantity).
      const before = toUnits(line.packed_quantity ?? line.quantity, 3);
      const move = packed - before;
      let moveCost: string | null = '0.00';
      if (move !== 0n) {
        const [inv] = await conn.query<RowDataPacket[]>('SELECT current_stock FROM inventory WHERE shop_id = :shopId AND product_id = :productId FOR UPDATE', {
          shopId: ctx.shopId,
          productId: line.product_id,
        });
        const stock = toUnits(inv[0].current_stock, 3);
        if (move > 0n && stock < move) {
          throw new AppError(409, `Not enough ${line.name} in stock to pack ${pretty(fromUnits(move, 3))} ${line.unit} more (${pretty(fromUnits(stock, 3))} left)`, 'INSUFFICIENT_STOCK');
        }
        const quantity = fromUnits(move < 0n ? -move : move, 3);
        if (move > 0n) {
          const taken = await takeOldestFirst(conn, ctx.shopId, line.product_id, quantity);
          await linkSaleToBatches(conn, line.id, taken);
          moveCost = costOf(taken);
        } else {
          const back = await returnPartOfSale(conn, { shopId: ctx.shopId, orderItemId: line.id, productId: line.product_id, quantity, fallbackPurchasePrice: line.cost_price });
          moveCost = back === null ? null : subtractMoney('0.00', back);
        }
        const balance = fromUnits(stock - move, 3);
        await conn.query('UPDATE inventory SET current_stock = :balance WHERE shop_id = :shopId AND product_id = :productId', { balance, shopId: ctx.shopId, productId: line.product_id });
        await conn.query(
          `INSERT INTO inventory_transactions (shop_id, product_id, type, quantity, balance_after, reason, created_by)
           VALUES (:shopId, :productId, 'ADJUSTMENT', :signed, :balance, :reason, :userId)`,
          {
            shopId: ctx.shopId,
            productId: line.product_id,
            signed: fromUnits(-move, 3),
            balance,
            reason: `Packed ${pretty(fromUnits(packed, 3))} ${line.unit} for ${pretty(line.quantity)} ordered (${order.order_number})`,
            userId: ctx.userId,
          }
        );
      }
      const packingCost = moveCost === null || (line.packing_cost === null && line.packed_quantity !== null) ? null : addMoney(line.packing_cost ?? '0.00', moveCost);
      await conn.query(
        'UPDATE order_items SET packed_quantity = :packed, packing_cost = :cost, packed_by = :userId, packed_at = NOW() WHERE id = :id',
        { packed: fromUnits(packed, 3), cost: packingCost, userId: ctx.userId, id: line.id }
      );
      changes.push({ product: line.name, ordered: line.quantity, packed: fromUnits(packed, 3), approvedOverLimit: absDiff > limit });
    }

    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'RECORD_PACKED_WEIGHT', entityType: 'ORDER', entityId: orderId, newValues: { items: changes } }, conn);
  });
}
