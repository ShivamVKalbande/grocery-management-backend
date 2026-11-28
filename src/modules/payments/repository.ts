import { pool, PoolConnection, ResultSetHeader, RowDataPacket } from '../../config/database';

export interface PaymentRow extends RowDataPacket {
  id: number;
  shop_id: number;
  order_id: number;
  method: 'CASH' | 'ONLINE';
  status: 'PENDING' | 'PAID' | 'FAILED';
  gateway_order_id: string | null;
  amount: string;
}

export const paymentsRepository = {
  async findByOrderId(shopId: number, orderId: number): Promise<PaymentRow | undefined> {
    const [rows] = await pool.query<PaymentRow[]>(
      'SELECT id, shop_id, order_id, method, status, gateway_order_id, amount FROM payments WHERE shop_id = :shopId AND order_id = :orderId LIMIT 1',
      { shopId, orderId }
    );
    return rows[0];
  },

  async findForUpdateByOrderId(conn: PoolConnection, shopId: number, orderId: number): Promise<PaymentRow | undefined> {
    const [rows] = await conn.query<PaymentRow[]>(
      'SELECT id, shop_id, order_id, method, status, gateway_order_id, amount FROM payments WHERE shop_id = :shopId AND order_id = :orderId FOR UPDATE',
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
      'SELECT id, shop_id, order_id, method, status, gateway_order_id, amount FROM payments WHERE gateway_order_id = :gatewayOrderId FOR UPDATE',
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
};
