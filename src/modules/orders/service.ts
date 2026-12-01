import { autoAssignNewOrder } from './assignment';
import { allowedDifference, WEIGHED_UNITS } from './packing';
import { pool, PoolConnection, withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { addMoney, divideMoney, fromUnits, toUnits } from '../../utils/decimal';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { customersRepository } from '../customers/repository';
import { invoicesService } from '../invoices/service';
import { notificationsService } from '../notifications/service';
import { onlineChannelOf } from '../shops/service';
import { priceLine, PriceStep, savedVsMrp, stepsOf, sumLines } from '../pricing/engine';
import { startWaitingPriceIfDue } from '../products/waitingPrice';
import { loadPricingInputs } from '../pricing/repository';
import { costOf, returnSaleToBatches, takeOldestFirst, Taken } from '../inventory/batches';
import { ordersRepository, OrderItemRow, OrderRow } from './repository';
import { CheckoutInput, CounterSaleInput, ListOrdersQuery, QuoteInput, UpdateStatusInput } from './validation';

const notFound = () => new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');

// Spec workflow: PLACED -> ACCEPTED -> PREPARING -> READY_FOR_PICKUP -> COMPLETED, or CANCELLED.
// Cancellation is only allowed before preparation starts.
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY_FOR_PICKUP'],
  READY_FOR_PICKUP: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
};

/** Paid, or the customer says they sent the money by UPI. */
function moneyMaybeSent(p: { status: string; customerPaidAt?: Date | string | null } | null): boolean {
  return !!p && (p.status === 'PAID' || !!p.customerPaidAt);
}

function toPublicOrder(row: OrderRow, items: OrderItemRow[], payment: object | null, includeCustomer: boolean, shopTolerance = '1.00') {
  const staff = includeCustomer; // the same rule: shop staff see who handles it and what was weighed out
  return {
    id: row.id,
    orderNumber: row.order_number,
    status: row.status,
    subtotal: row.subtotal,
    discountTotal: row.discount_total,
    grandTotal: row.grand_total,
    // How much less than the printed MRPs this order cost (lines without an MRP count as 0).
    mrpSavings: items.reduce((acc, i) => addMoney(acc, savedVsMrp(i.mrp, i.quantity, i.line_total)), '0.00'),
    createdAt: row.created_at,
    payment,
    // Shop staff need to know whose order they're handing over; a customer only ever sees their own.
    ...(includeCustomer ? { customer: { name: row.customer_name, mobile: row.customer_mobile } } : {}),
    ...(staff ? { assignedTo: row.assigned_to ? { userId: row.assigned_to, name: row.assigned_name ?? null, at: row.assigned_at ?? null } : null } : {}),
    items: items.map((i) => ({
      productId: i.product_id,
      productName: i.product_name,
      productNameHi: i.product_name_hi ?? null,
      productNameMr: i.product_name_mr ?? null,
      unit: i.product_unit,
      quantity: i.quantity,
      unitPrice: i.unit_price,
      // Old stock first: e.g. [{1 at ₹80}, {1 at ₹85}]. Absent when the whole line was one price.
      ...(stepsOf(i.price_steps) ? { priceSteps: stepsOf(i.price_steps)!.map((st) => ({ quantity: st.quantity, unitPrice: st.unitPrice, total: st.total })) } : {}),
      // The normal price per unit before any quantity slab (null on lines sold before slabs existed).
      listPrice: i.list_price,
      mrp: i.mrp, // printed MRP per unit when sold (null: loose goods, or sold before MRP was recorded)
      discount: i.discount,
      // Where the discount came from: a shop offer on the product, or this customer's own discount.
      discountSource: i.discount_source,
      lineTotal: i.line_total,
      // Shop staff only: the weight really packed (null = exactly as ordered / not recorded), and the allowed difference.
      ...(staff
        ? {
            weighed: WEIGHED_UNITS.includes(i.product_unit ?? ''),
            packedQuantity: i.packed_quantity ?? null,
            tolerancePercent: i.product_tolerance ?? shopTolerance,
            allowedDifference: allowedDifference(i.quantity, i.product_tolerance ?? shopTolerance),
          }
        : {}),
    })),
  };
}

/** After an order took stock out: start any new price that was waiting for the old stock to sell out. */
async function startWaitingPrices(shopId: number, items: { productId: number }[]) {
  for (const productId of new Set(items.map((i) => i.productId))) await startWaitingPriceIfDue(shopId, productId);
}

interface PlaceOrderParams {
  shopId: number;
  actorUserId: number;
  customerId: number;
  items: { productId: number; quantity: string }[];
  paymentMethod: 'CASH' | 'ONLINE';
  counterSale?: { paidNow: boolean };
}

/**
 * All-or-nothing order placement, shared by customers and shop staff. In ONE transaction it locks the
 * shop row (for the order-number sequence) and every requested product's inventory row, validates stock,
 * computes line pricing server-side (client-sent prices are never trusted), records each line's purchase
 * price at this moment (so profit stays right if the purchase price changes later), decrements stock, and
 * writes the order, payment, history and audit trail. A paid counter sale also gets its invoice here.
 */
/** The same product listed twice counts as one line with the quantities added, so a quantity slab sees the full amount. */
export function mergeItems(items: { productId: number; quantity: string }[]): { productId: number; quantity: string }[] {
  const merged = new Map<number, bigint>();
  for (const i of items) merged.set(i.productId, (merged.get(i.productId) ?? 0n) + toUnits(i.quantity, 3));
  return [...merged].map(([productId, units]) => ({ productId, quantity: fromUnits(units, 3) }));
}

async function placeOrderTx(conn: PoolConnection, p: PlaceOrderParams): Promise<number> {
  const shopCode = await ordersRepository.lockShopForOrderNumber(conn, p.shopId);
  p = { ...p, items: mergeItems(p.items) };
  const productIds = p.items.map((i) => i.productId);

  const products = await ordersRepository.getOrderableProductsForUpdate(conn, p.shopId, productIds);
  const productMap = new Map(products.map((x) => [x.id, x]));

  const missing = productIds.filter((id) => !productMap.has(id));
  if (missing.length > 0) {
    throw new AppError(400, `Product(s) not available: ${missing.join(', ')}`, 'PRODUCT_UNAVAILABLE');
  }

  const pricingFor = await loadPricingInputs(p.shopId, productIds, p.customerId, conn);

  const lineItems: { productId: number; quantity: string; unitPrice: string; priceSteps: PriceStep[] | null; subtotal: string; listPrice: string; mrp: string | null; costPrice: string | null; costTotal: string | null; taken: Taken[]; discount: string; discountSource: 'OFFER' | 'CUSTOMER' | null; lineTotal: string }[] = [];

  for (const item of p.items) {
    const product = productMap.get(item.productId)!;

    if (toUnits(product.current_stock, 3) < toUnits(item.quantity, 3)) {
      throw new AppError(409, `Insufficient stock for ${product.name}: available ${product.current_stock}, requested ${item.quantity}`, 'INSUFFICIENT_STOCK');
    }

    // One price: the one shown (a price waiting for old stock to sell out starts only after this order).
    // Same calculation as the cart's quote: quantity slab first, then the single best discount.
    const { tiers, candidates } = pricingFor(product.id);
    const line = priceLine(product.selling_price, tiers, candidates, item.quantity);

    // What this sale cost the shop: taken from the oldest stock first, each part at the price it was bought at.
    const taken = await takeOldestFirst(conn, p.shopId, product.id, item.quantity);
    const costTotal = costOf(taken);

    lineItems.push({
      productId: product.id,
      quantity: item.quantity,
      unitPrice: line.unitPrice,
      priceSteps: null,
      subtotal: line.subtotal,
      listPrice: line.listPrice,
      mrp: product.mrp,
      // Per unit, for display; the report uses costTotal. Null when part of the stock had no known cost.
      costPrice: costTotal === null ? null : divideMoney(costTotal, item.quantity),
      costTotal,
      taken,
      discount: line.discount,
      discountSource: line.appliedDiscount?.source ?? null,
      lineTotal: line.total,
    });

    product.current_stock = fromUnits(toUnits(product.current_stock, 3) - toUnits(item.quantity, 3), 3);
    await ordersRepository.decrementStock(conn, p.shopId, product.id, item.quantity, product.current_stock);
  }
  const { subtotal, discount: discountTotal, total: grandTotal } = sumLines(lineItems.map((l) => ({ subtotal: l.subtotal, discount: l.discount, total: l.lineTotal })));

  const seq = (await ordersRepository.countOrders(conn, p.shopId)) + 1;
  const orderNumber = `${shopCode}-ORD-${String(seq).padStart(6, '0')}`;
  const paidNow = p.counterSale?.paidNow === true;

  const orderId = await ordersRepository.insertOrder(conn, {
    shopId: p.shopId,
    customerId: p.customerId,
    orderNumber,
    status: paidNow ? 'COMPLETED' : 'PLACED',
    subtotal,
    discountTotal,
    grandTotal,
  });

  await ordersRepository.insertOrderItems(conn, orderId, lineItems);
  await ordersRepository.insertStatusHistory(conn, { shopId: p.shopId, orderId, fromStatus: null, toStatus: 'PLACED', changedBy: p.actorUserId });
  if (paidNow) {
    await ordersRepository.insertStatusHistory(conn, { shopId: p.shopId, orderId, fromStatus: 'PLACED', toStatus: 'COMPLETED', changedBy: p.actorUserId, note: 'Counter sale: paid and handed over' });
  }
  // Online: the shop's own UPI ID when it has one, else the platform gateway when that's switched on.
  let channel: 'UPI' | 'GATEWAY' | null = null;
  if (p.paymentMethod === 'ONLINE') {
    channel = onlineChannelOf(await ordersRepository.shopUpi(conn, p.shopId));
    if (!channel) throw new AppError(409, 'This shop does not take online payment yet. Choose cash and pay at the shop.', 'ONLINE_NOT_AVAILABLE');
  }
  await ordersRepository.insertPayment(conn, { shopId: p.shopId, orderId, method: p.paymentMethod, channel, amount: grandTotal, status: paidNow ? 'PAID' : 'PENDING' });
  if (paidNow) {
    await invoicesService.generateForOrder(conn, p.shopId, orderId, grandTotal);
  }

  // Who handles it: a counter order the person at the counter made (paid ones are already done, they're the
  // one who sold it); a customer's order goes to the least busy staff member when automatic assignment is on.
  if (p.counterSale) {
    await conn.query('UPDATE orders SET assigned_to = :userId, assigned_at = NOW() WHERE id = :orderId', { userId: p.actorUserId, orderId });
  } else {
    await autoAssignNewOrder(conn, p.shopId, orderId, orderNumber);
  }

  await writeAuditLog(
    {
      shopId: p.shopId,
      userId: p.actorUserId,
      action: p.counterSale ? 'CREATE_ORDER_COUNTER' : 'CREATE_ORDER',
      entityType: 'ORDER',
      entityId: orderId,
      newValues: { orderNumber, grandTotal, paymentMethod: p.paymentMethod, customerId: p.customerId, paidNow },
    },
    conn
  );

  return orderId;
}

export const ordersService = {
  /**
   * Prices a cart exactly as placing the order would, without writing or locking anything. Customers are
   * priced as themselves; shop staff may name the customer they're billing (their discounts apply) or no one.
   * A customer is told only whether there is enough stock, never how much.
   */
  async quote(ctx: Ctx, input: QuoteInput) {
    let customerId: number | null = null;
    if (ctx.role === 'CUSTOMER') customerId = ctx.customerId ?? null;
    else if (input.customerId !== undefined) {
      if (!(await customersRepository.findInShop(ctx.shopId, input.customerId))) throw new AppError(404, 'Customer not found', 'CUSTOMER_NOT_FOUND');
      customerId = input.customerId;
    }
    const items = mergeItems(input.items);
    const ids = items.map((i) => i.productId);
    const products = new Map((await ordersRepository.getOrderableProductsForUpdate(pool, ctx.shopId, ids, false)).map((x) => [x.id, x]));
    const pricingFor = await loadPricingInputs(ctx.shopId, ids, customerId);

    const lines = items.map((item) => {
      const product = products.get(item.productId);
      if (!product) return { productId: item.productId, quantity: item.quantity, problem: 'UNAVAILABLE' as const };
      const { tiers, candidates } = pricingFor(product.id);
      const enoughStock = toUnits(product.current_stock, 3) >= toUnits(item.quantity, 3);
      return {
        productId: product.id,
        name: product.name,
        nameHi: product.name_hi,
        nameMr: product.name_mr,
        unit: product.unit,
        mrp: product.mrp,
        quantity: item.quantity,
        ...priceLine(product.selling_price, tiers, candidates, item.quantity),
        problem: enoughStock ? null : ('INSUFFICIENT_STOCK' as const),
        ...(ctx.role === 'CUSTOMER' ? {} : { available: product.current_stock }),
      };
    });
    const priced = lines.filter((l): l is Extract<typeof l, { subtotal: string }> => 'subtotal' in l);
    const mrpSavings = priced.reduce((acc, l) => addMoney(acc, savedVsMrp(l.mrp, l.quantity, l.total)), '0.00');
    return { lines, totals: { ...sumLines(priced), mrpSavings }, canOrder: lines.every((l) => l.problem === null) };
  },

  /** A customer placing their own order from the app. */
  async checkout(ctx: Ctx, input: CheckoutInput) {
    if (ctx.role !== 'CUSTOMER' || !ctx.customerId) {
      throw new AppError(403, 'Only customers can place orders', 'FORBIDDEN');
    }
    const customerId = ctx.customerId;
    const orderId = await withTransaction((conn) =>
      placeOrderTx(conn, { shopId: ctx.shopId, actorUserId: ctx.userId, customerId, items: input.items, paymentMethod: input.paymentMethod })
    );
    await startWaitingPrices(ctx.shopId, input.items);

    const placed = await this.getOne(ctx, orderId);
    notificationsService.notifyVendor(ctx.shopId, 'NEW_ORDER', 'New order received', `Order ${placed.orderNumber} placed — ${placed.grandTotal}`);
    notificationsService.notifyCustomer(ctx.shopId, customerId, 'ORDER_PLACED', 'Order placed', `Your order ${placed.orderNumber} has been placed.`);
    return placed;
  },

  /**
   * Shop staff entering an order themselves, for a customer who is at the counter or has no phone.
   * Uses exactly the same pricing, stock locking and numbering as a customer's own order.
   * paidNow = the customer is paying cash and taking the goods right now, so the sale is completed
   * and billed immediately; otherwise it's a normal order that moves through the usual steps.
   */
  async createCounterSale(ctx: Ctx, input: CounterSaleInput) {
    let customerId: number;
    if (input.customerId !== undefined) {
      if (!(await customersRepository.findInShop(ctx.shopId, input.customerId))) {
        throw new AppError(404, 'Customer not found', 'CUSTOMER_NOT_FOUND');
      }
      customerId = input.customerId;
    } else {
      customerId = await customersRepository.getOrCreateAnonymous(ctx.shopId);
    }

    const orderId = await withTransaction((conn) =>
      placeOrderTx(conn, {
        shopId: ctx.shopId,
        actorUserId: ctx.userId,
        customerId,
        items: input.items,
        paymentMethod: 'CASH',
        counterSale: { paidNow: input.paidNow },
      })
    );
    await startWaitingPrices(ctx.shopId, input.items);
    return this.getOne(ctx, orderId);
  },

  async list(ctx: Ctx, query: ListOrdersQuery) {
    const assignedTo = query.assigned === 'me' ? ctx.userId : query.assigned;
    const filters =
      ctx.role === 'CUSTOMER' ? { customerId: ctx.customerId, status: query.status } : { status: query.status, assignedTo };
    const { rows, total } = await ordersRepository.list(ctx.shopId, filters, query.page, query.limit);
    return {
      data: rows.map((r) => ({
        id: r.id,
        orderNumber: r.order_number,
        status: r.status,
        grandTotal: r.grand_total,
        createdAt: r.created_at,
        ...(ctx.role !== 'CUSTOMER' ? { customerName: r.customer_name, assignedTo: r.assigned_to ? { userId: r.assigned_to, name: r.assigned_name ?? null } : null } : {}),
      })),
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    };
  },

  async getOne(ctx: Ctx, orderId: number) {
    const order = await ordersRepository.findById(ctx.shopId, orderId);
    if (!order) throw notFound();
    if (ctx.role === 'CUSTOMER' && order.customer_id !== ctx.customerId) throw notFound();
    const items = await ordersRepository.getItems(ctx.shopId, orderId);
    const fullPayment = await ordersRepository.getPayment(ctx.shopId, orderId);
    // Who in the shop confirmed it is the shop's business, not the customer's.
    const payment = fullPayment && ctx.role === 'CUSTOMER' ? { ...fullPayment, confirmedBy: undefined } : fullPayment;
    const tolerance = ctx.role === 'CUSTOMER' ? '1.00' : await ordersRepository.shopTolerance(ctx.shopId);
    return toPublicOrder(order, items, payment, ctx.role !== 'CUSTOMER', tolerance);
  },

  async updateStatus(ctx: Ctx, orderId: number, input: UpdateStatusInput) {
    await withTransaction(async (conn) => {
      const order = await ordersRepository.findForUpdate(conn, ctx.shopId, orderId);
      if (!order) throw notFound();
      if (ctx.role === 'CUSTOMER' && order.customer_id !== ctx.customerId) throw notFound();

      const allowed = ALLOWED_TRANSITIONS[order.status] ?? [];
      if (!allowed.includes(input.status)) {
        throw new AppError(409, `Cannot move order from ${order.status} to ${input.status}`, 'INVALID_TRANSITION');
      }

      if (ctx.role === 'CUSTOMER') {
        if (input.status !== 'CANCELLED') {
          throw new AppError(403, 'Customers may only cancel an order', 'FORBIDDEN');
        }
        if (order.status !== 'PLACED') {
          throw new AppError(409, 'Order can no longer be cancelled once the shop has accepted it — contact the shop directly', 'CANNOT_SELF_CANCEL');
        }
        // Money may already be in the shop's account: cancelling must go through the shop, who refunds it.
        if (moneyMaybeSent(await ordersRepository.getPayment(ctx.shopId, orderId))) {
          throw new AppError(409, 'You have already paid for this order, so ask the shop to cancel it and return your money', 'PAID_CANNOT_SELF_CANCEL');
        }
      }

      if (input.status === 'CANCELLED') {
        const items = await ordersRepository.getItemsForUpdate(conn, orderId);
        for (const item of items) {
          // What actually left the shelf: the packed weight when one was recorded, else what was ordered.
          const out = item.packed_quantity ?? item.quantity;
          await ordersRepository.restockForCancel(conn, ctx.shopId, item.product_id, out);
          await returnSaleToBatches(conn, { shopId: ctx.shopId, productId: item.product_id, orderItemId: item.id, quantity: out, fallbackPurchasePrice: item.cost_price ?? null });
        }
      }

      await ordersRepository.updateStatus(conn, ctx.shopId, orderId, input.status);
      await ordersRepository.insertStatusHistory(conn, {
        shopId: ctx.shopId,
        orderId,
        fromStatus: order.status,
        toStatus: input.status,
        changedBy: ctx.userId,
        note: input.note,
      });

      await writeAuditLog(
        {
          shopId: ctx.shopId,
          userId: ctx.userId,
          action: input.status === 'CANCELLED' ? 'CANCEL_ORDER' : 'UPDATE_ORDER_STATUS',
          entityType: 'ORDER',
          entityId: orderId,
          oldValues: { status: order.status },
          newValues: { status: input.status },
        },
        conn
      );
    });

    const refreshed = await ordersRepository.findById(ctx.shopId, orderId);
    const orderNumber = refreshed?.order_number ?? `#${orderId}`;
    const customerId = refreshed?.customer_id;

    if (input.status === 'CANCELLED' && ctx.role !== 'CUSTOMER') {
      const pay = await ordersRepository.getPayment(ctx.shopId, orderId);
      if (pay && pay.method === 'ONLINE' && moneyMaybeSent(pay)) {
        const how = pay.status === 'PAID' ? 'was paid online' : 'the customer says they paid by UPI';
        notificationsService.notifyVendor(ctx.shopId, 'REFUND_NEEDED', 'Return the money', `Order ${orderNumber} was cancelled but ${how}. Send ₹${refreshed?.grand_total ?? ''} back to the customer.`);
      }
    }

    if (input.status === 'CANCELLED' && ctx.role === 'CUSTOMER') {
      notificationsService.notifyVendor(ctx.shopId, 'ORDER_CANCELLED', 'Order cancelled by customer', `Order ${orderNumber} was cancelled by the customer.`);
    } else if (customerId) {
      const STATUS_COPY: Record<string, { type: string; title: string; label: string }> = {
        ACCEPTED: { type: 'ORDER_ACCEPTED', title: 'Order accepted', label: 'accepted' },
        PREPARING: { type: 'ORDER_PREPARING', title: 'Order being prepared', label: 'being prepared' },
        READY_FOR_PICKUP: { type: 'ORDER_READY', title: 'Order ready for pickup', label: 'ready for pickup' },
        COMPLETED: { type: 'ORDER_COMPLETED', title: 'Order completed', label: 'completed' },
        CANCELLED: { type: 'ORDER_CANCELLED', title: 'Order cancelled', label: 'cancelled by the shop' },
      };
      const copy = STATUS_COPY[input.status];
      if (copy) {
        notificationsService.notifyCustomer(ctx.shopId, customerId, copy.type, copy.title, `Your order ${orderNumber} is now ${copy.label}.`);
      }
    }

    return this.getOne(ctx, orderId);
  },
};
