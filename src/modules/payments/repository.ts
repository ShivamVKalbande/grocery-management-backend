import { pool, PoolConnection, ResultSetHeader, RowDataPacket } from '../../config/database';

export interface PaymentRow extends RowDataPacket {
  id: number;
  shop_id: number;
  order_id: number;
  method: 'CASH' | 'ONLINE';
  status: 'PENDING' | 'PAID' | 'FAILED';
  gateway_order_id: string | null;
  amount: string;
  channel: 'UPI' | 'GATEWAY' | null;
  customer_paid_at: Date | null;
  customer_ref: string | null;
}

export const paymentsRepository = {
  async findByOrderId(shopId: number, orderId: number): Promise<PaymentRow | undefined> {
    const [rows] = await pool.query<PaymentRow[]>(
      'SELECT id, shop_id, order_id, method, status, gateway_order_id, amount, channel, customer_paid_at, customer_ref FROM payments WHERE shop_id = :shopId AND order_id = :orderId LIMIT 1',
      { shopId, orderId }
    );
    return rows[0];
  },

  async findForUpdateByOrderId(conn: PoolConnection, shopId: number, orderId: number): Promise<PaymentRow | undefined> {
    const [rows] = await conn.query<PaymentRow[]>(
      'SELECT id, shop_id, order_id, method, status, gateway_order_id, amount, channel, customer_paid_at, customer_ref FROM payments WHERE shop_id = :shopId AND order_id = :orderId FOR UPDATE',
      { shopId, orderId }
    );
    return rows[0];
  },

  /**
   * No shop scoping — webhooks arrive from the gateway with no tenant context.
   * gateway_order_id is unique and set only by our own initiate() call, so
   * looking it up this way is safe; the shop_id it returns is then treated
   * as authoritative for the rest of the webhook handler.
   */
  async findForUpdateByGatewayOrderId(conn: PoolConnection, gatewayOrderId: string): Promise<PaymentRow | undefined> {
    const [rows] = await conn.query<PaymentRow[]>(
      'SELECT id, shop_id, order_id, method, status, gateway_order_id, amount, channel, customer_paid_at, customer_ref FROM payments WHERE gateway_order_id = :gatewayOrderId FOR UPDATE',
      { gatewayOrderId }
    );
    return rows[0];
  },

  async setGatewayOrderId(conn: PoolConnection, paymentId: number, gatewayOrderId: string): Promise<void> {
    await conn.query('UPDATE payments SET gateway_order_id = :gatewayOrderId WHERE id = :paymentId', { gatewayOrderId, paymentId });
  },

  async updateStatus(conn: PoolConnection, paymentId: number, status: 'PAID' | 'FAILED'): Promise<void> {
    await conn.query('UPDATE payments SET status = :status WHERE id = :paymentId', { status, paymentId });
  },

  /** Marks paid and records who in the shop confirmed it. */
  async confirm(conn: PoolConnection, paymentId: number, userId: number): Promise<void> {
    await conn.query("UPDATE payments SET status = 'PAID', confirmed_by = :userId, confirmed_at = NOW() WHERE id = :paymentId", { paymentId, userId });
  },

  async setCustomerPaid(conn: PoolConnection, paymentId: number, ref: string | null): Promise<void> {
    await conn.query('UPDATE payments SET customer_paid_at = NOW(), customer_ref = :ref WHERE id = :paymentId', { paymentId, ref });
  },

  async clearCustomerPaid(conn: PoolConnection, paymentId: number): Promise<void> {
    await conn.query('UPDATE payments SET customer_paid_at = NULL, customer_ref = NULL WHERE id = :paymentId', { paymentId });
  },

  /** The customer couldn't pay by UPI and pays cash at the counter instead. */
  async switchToCash(conn: PoolConnection, paymentId: number): Promise<void> {
    await conn.query("UPDATE payments SET method = 'CASH', channel = NULL WHERE id = :paymentId", { paymentId });
  },

  async shopUpi(shopId: number): Promise<{ upiId: string | null; payeeName: string }> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT name, upi_id, upi_payee_name FROM shops WHERE id = :shopId', { shopId });
    const r = rows[0];
    return { upiId: r?.upi_id ?? null, payeeName: r?.upi_payee_name || r?.name || '' };
  },

  /** UPI payments still waiting for the shop to check: the ones the customer says they paid come first. */
  async upiWaiting(shopId: number): Promise<RowDataPacket[]> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.order_id, o.order_number, o.status AS order_status, p.amount, p.customer_paid_at, p.customer_ref, p.created_at,
              c.name AS customer_name, c.mobile AS customer_mobile
       FROM payments p JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = o.customer_id
       WHERE p.shop_id = :shopId AND p.channel = 'UPI' AND p.status = 'PENDING' AND o.status <> 'CANCELLED'
       ORDER BY (p.customer_paid_at IS NULL), p.customer_paid_at, p.created_at
       LIMIT 200`,
      { shopId }
    );
    return rows;
  },
};
