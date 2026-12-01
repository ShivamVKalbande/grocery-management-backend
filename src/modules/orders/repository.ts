import { PriceStep } from '../pricing/engine';
import { linkSaleToBatches, Taken } from '../inventory/batches';
import { pool, Pool, PoolConnection, ResultSetHeader, RowDataPacket } from '../../config/database';
import { fromUnits, toUnits } from '../../utils/decimal';

export interface OrderableProductRow extends RowDataPacket {
  id: number;
  name: string;
  name_hi: string | null;
  name_mr: string | null;
  mrp: string | null;
  unit: string;
  selling_price: string;
  purchase_price: string | null;
  current_stock: string;
}

export interface OrderRow extends RowDataPacket {
  id: number;
  order_number: string;
  customer_id: number;
  status: string;
  subtotal: string;
  discount_total: string;
  grand_total: string;
  created_at: Date;
  customer_name?: string;
  customer_mobile?: string;
  assigned_to?: number | null;
  assigned_name?: string | null;
  assigned_at?: Date | null;
}

export interface OrderItemRow extends RowDataPacket {
  id: number;
  product_id: number;
  product_name?: string;
  product_name_hi?: string | null;
  product_name_mr?: string | null;
  product_unit?: string;
  product_tolerance?: string | null;
  quantity: string;
  packed_quantity?: string | null;
  packing_cost?: string | null;
  unit_price: string;
  price_steps?: PriceStep[] | string | null;
  list_price: string | null;
  mrp: string | null;
  discount: string;
  discount_source: 'OFFER' | 'CUSTOMER' | null;
  line_total: string;
}

export interface OrderPayment {
  method: 'CASH' | 'ONLINE';
  status: 'PENDING' | 'PAID' | 'FAILED';
  channel: 'UPI' | 'GATEWAY' | null;
  customerPaidAt: Date | null;
  customerRef: string | null;
  confirmedAt: Date | null;
  confirmedBy: string | null;
}

export const ordersRepository = {
  /** Row-locks the shop so order-number generation is serialized per shop. */
  async lockShopForOrderNumber(conn: PoolConnection, shopId: number): Promise<string> {
    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT shop_code FROM shops WHERE id = :shopId FOR UPDATE',
      { shopId }
    );
    if (!rows[0]) throw new Error('Shop not found');
    return rows[0].shop_code as string;
  },

  async countOrders(conn: PoolConnection, shopId: number): Promise<number> {
    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM orders WHERE shop_id = :shopId',
      { shopId }
    );
    return Number(rows[0].n);
  },

  /** Locks inventory rows for the requested products so stock can't be oversold by concurrent checkouts. */
  async getOrderableProductsForUpdate(
    conn: PoolConnection | Pool,
    shopId: number,
    productIds: number[],
    lock = true // false for a price quote: nothing is written, so nothing needs locking
  ): Promise<OrderableProductRow[]> {
    if (productIds.length === 0) return [];
    const [rows] = await (conn as PoolConnection).query<OrderableProductRow[]>(
      `SELECT p.id, CONCAT_WS(' ', p.name, p.size_label) AS name, p.name_hi, p.name_mr, p.unit, p.mrp, p.selling_price, p.purchase_price, i.current_stock
       FROM products p
       JOIN inventory i ON i.product_id = p.id AND i.shop_id = p.shop_id
       WHERE p.shop_id = :shopId AND p.id IN (:productIds)
         AND p.deleted_at IS NULL AND p.status = 'ACTIVE' AND p.is_available = TRUE
       ${lock ? 'FOR UPDATE' : ''}`,
      { shopId, productIds }
    );
    return rows;
  },

  async decrementStock(conn: PoolConnection, shopId: number, productId: number, quantity: string, newBalance: string): Promise<void> {
    await conn.query('UPDATE inventory SET current_stock = :newBalance WHERE shop_id = :shopId AND product_id = :productId', {
      newBalance,
      shopId,
      productId,
    });
    await conn.query(
      `INSERT INTO inventory_transactions (shop_id, product_id, type, quantity, balance_after, reason)
       VALUES (:shopId, :productId, 'SALE', :negQuantity, :newBalance, 'Order sale')`,
      { shopId, productId, negQuantity: fromUnits(-toUnits(quantity, 3), 3), newBalance }
    );
  },

  async restockForCancel(conn: PoolConnection, shopId: number, productId: number, quantity: string): Promise<void> {
    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT current_stock FROM inventory WHERE shop_id = :shopId AND product_id = :productId FOR UPDATE',
      { shopId, productId }
    );
    const newBalance = fromUnits(toUnits(rows[0].current_stock as string, 3) + toUnits(quantity, 3), 3);
    await conn.query('UPDATE inventory SET current_stock = :newBalance WHERE shop_id = :shopId AND product_id = :productId', {
      newBalance,
      shopId,
      productId,
    });
    await conn.query(
      `INSERT INTO inventory_transactions (shop_id, product_id, type, quantity, balance_after, reason)
       VALUES (:shopId, :productId, 'RETURN', :quantity, :newBalance, 'Order cancelled')`,
      { shopId, productId, quantity, newBalance }
    );
  },

  async insertOrder(
    conn: PoolConnection,
    params: { shopId: number; customerId: number; orderNumber: string; status: 'PLACED' | 'COMPLETED'; subtotal: string; discountTotal: string; grandTotal: string }
  ): Promise<number> {
    const [res] = await conn.query<ResultSetHeader>(
      `INSERT INTO orders (shop_id, customer_id, order_number, status, subtotal, discount_total, grand_total)
       VALUES (:shopId, :customerId, :orderNumber, :status, :subtotal, :discountTotal, :grandTotal)`,
      params
    );
    return res.insertId;
  },

  async insertOrderItems(
    conn: PoolConnection,
    orderId: number,
    items: { productId: number; quantity: string; unitPrice: string; priceSteps: PriceStep[] | null; listPrice: string; mrp: string | null; costPrice: string | null; costTotal: string | null; taken: Taken[]; discount: string; discountSource: 'OFFER' | 'CUSTOMER' | null; lineTotal: string }[]
  ): Promise<void> {
    for (const item of items) {
      const [res] = await conn.query<ResultSetHeader>(
        `INSERT INTO order_items (order_id, product_id, quantity, unit_price, price_steps, list_price, mrp, cost_price, cost_total, discount, discount_source, line_total)
         VALUES (:orderId, :productId, :quantity, :unitPrice, :priceSteps, :listPrice, :mrp, :costPrice, :costTotal, :discount, :discountSource, :lineTotal)`,
        { orderId, ...item, priceSteps: item.priceSteps ? JSON.stringify(item.priceSteps) : null, taken: undefined }
      );
      await linkSaleToBatches(conn, res.insertId, item.taken);
    }
  },

  async insertStatusHistory(
    conn: PoolConnection,
    params: { shopId: number; orderId: number; fromStatus: string | null; toStatus: string; changedBy: number | null; note?: string }
  ): Promise<void> {
    await conn.query(
      `INSERT INTO order_status_history (shop_id, order_id, from_status, to_status, changed_by, note)
       VALUES (:shopId, :orderId, :fromStatus, :toStatus, :changedBy, :note)`,
      { ...params, note: params.note ?? null }
    );
  },

  async insertPayment(
    conn: PoolConnection,
    params: { shopId: number; orderId: number; method: 'CASH' | 'ONLINE'; channel?: 'UPI' | 'GATEWAY' | null; amount: string; status?: 'PENDING' | 'PAID' }
  ): Promise<void> {
    await conn.query(
      `INSERT INTO payments (shop_id, order_id, method, channel, status, amount) VALUES (:shopId, :orderId, :method, :channel, :status, :amount)`,
      { status: 'PENDING', channel: null, ...params }
    );
  },

  async shopUpi(conn: PoolConnection, shopId: number): Promise<{ upi_id: string | null }> {
    const [rows] = await conn.query<RowDataPacket[]>('SELECT upi_id FROM shops WHERE id = :shopId', { shopId });
    return { upi_id: (rows[0]?.upi_id as string) ?? null };
  },

  async updateStatus(conn: PoolConnection, shopId: number, orderId: number, status: string): Promise<void> {
    await conn.query('UPDATE orders SET status = :status WHERE shop_id = :shopId AND id = :orderId', {
      status,
      shopId,
      orderId,
    });
  },

  async findForUpdate(conn: PoolConnection, shopId: number, orderId: number): Promise<OrderRow | undefined> {
    const [rows] = await conn.query<OrderRow[]>(
      'SELECT id, order_number, customer_id, status, subtotal, discount_total, grand_total, created_at, assigned_to FROM orders WHERE shop_id = :shopId AND id = :orderId FOR UPDATE',
      { shopId, orderId }
    );
    return rows[0];
  },

  async shopTolerance(shopId: number): Promise<string> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT weigh_tolerance_percent FROM shops WHERE id = :shopId', { shopId });
    return (rows[0]?.weigh_tolerance_percent as string) ?? '1.00';
  },

  async findById(shopId: number, orderId: number): Promise<OrderRow | undefined> {
    const [rows] = await pool.query<OrderRow[]>(
      `SELECT o.id, o.order_number, o.customer_id, o.status, o.subtotal, o.discount_total, o.grand_total, o.created_at,
              c.name AS customer_name, c.mobile AS customer_mobile, o.assigned_to, o.assigned_at, au.name AS assigned_name
       FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN users au ON au.id = o.assigned_to
       WHERE o.shop_id = :shopId AND o.id = :orderId LIMIT 1`,
      { shopId, orderId }
    );
    return rows[0];
  },

  async getItems(shopId: number, orderId: number): Promise<OrderItemRow[]> {
    const [rows] = await pool.query<OrderItemRow[]>(
      `SELECT oi.id, oi.product_id, CONCAT_WS(' ', p.name, p.size_label) AS product_name, p.name_hi AS product_name_hi, p.name_mr AS product_name_mr, p.unit AS product_unit,
              p.weigh_tolerance_percent AS product_tolerance, oi.quantity, oi.packed_quantity, oi.packing_cost, oi.unit_price, oi.price_steps, oi.list_price, oi.mrp, oi.discount, oi.discount_source, oi.line_total
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE o.shop_id = :shopId AND oi.order_id = :orderId`,
      { shopId, orderId }
    );
    return rows;
  },

  async getPayment(shopId: number, orderId: number): Promise<OrderPayment | null> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.method, p.status, p.channel, p.customer_paid_at, p.customer_ref, p.confirmed_at, u.name AS confirmed_by_name
       FROM payments p LEFT JOIN users u ON u.id = p.confirmed_by
       WHERE p.shop_id = :shopId AND p.order_id = :orderId LIMIT 1`,
      { shopId, orderId }
    );
    const r = rows[0];
    if (!r) return null;
    return {
      method: r.method,
      status: r.status,
      channel: r.channel ?? null, // 'UPI' | 'GATEWAY' for online, null for cash
      customerPaidAt: r.customer_paid_at ?? null, // customer tapped "I have paid" (not proof)
      customerRef: r.customer_ref ?? null, // UPI reference they typed, if any
      confirmedAt: r.confirmed_at ?? null,
      confirmedBy: r.confirmed_by_name ?? null,
    };
  },

  /** Same as getItems but runs on the active transaction connection, for use during cancel/restock. */
  async getItemsForUpdate(conn: PoolConnection, orderId: number): Promise<{ id: number; product_id: number; quantity: string; packed_quantity: string | null; cost_price: string | null }[]> {
    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT id, product_id, quantity, packed_quantity, cost_price FROM order_items WHERE order_id = :orderId FOR UPDATE',
      { orderId }
    );
    return rows as { id: number; product_id: number; quantity: string; packed_quantity: string | null; cost_price: string | null }[];
  },

  async list(
    shopId: number,
    filters: { customerId?: number; status?: string; assignedTo?: number | 'none' },
    page: number,
    limit: number
  ): Promise<{ rows: OrderRow[]; total: number }> {
    const where: string[] = ['o.shop_id = :shopId'];
    const params: Record<string, unknown> = { shopId };
    if (filters.customerId) {
      where.push('o.customer_id = :customerId');
      params.customerId = filters.customerId;
    }
    if (filters.status) {
      where.push('o.status = :status');
      params.status = filters.status;
    }
    if (filters.assignedTo === 'none') where.push('o.assigned_to IS NULL');
    else if (filters.assignedTo) {
      where.push('o.assigned_to = :assignedTo');
      params.assignedTo = filters.assignedTo;
    }
    const whereSql = where.join(' AND ');

    const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM orders o WHERE ${whereSql}`, params as never);
    const total = Number(countRows[0].n);

    const [rows] = await pool.query<OrderRow[]>(
      `SELECT o.id, o.order_number, o.customer_id, o.status, o.subtotal, o.discount_total, o.grand_total, o.created_at,
              c.name AS customer_name, c.mobile AS customer_mobile, o.assigned_to, o.assigned_at, au.name AS assigned_name
       FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN users au ON au.id = o.assigned_to
       WHERE ${whereSql} ORDER BY o.created_at DESC, o.id DESC LIMIT :limit OFFSET :offset`,
      { ...params, limit, offset: (page - 1) * limit } as never
    );
    return { rows, total };
  },
};
