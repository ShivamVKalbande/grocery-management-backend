import { pool, PoolConnection, ResultSetHeader, RowDataPacket } from '../../config/database';

export interface InvoiceRow extends RowDataPacket {
  id: number;
  order_id: number;
  invoice_number: string;
  amount: string;
  created_at: Date;
}

export const invoicesRepository = {
  /** Row-locks the shop so invoice-number generation is serialized per shop, same pattern as order numbers. */
  async lockShopForInvoiceNumber(conn: PoolConnection, shopId: number): Promise<string> {
    const [rows] = await conn.query<RowDataPacket[]>('SELECT shop_code FROM shops WHERE id = :shopId FOR UPDATE', { shopId });
    if (!rows[0]) throw new Error('Shop not found');
    return rows[0].shop_code as string;
  },

  async findByOrderId(shopId: number, orderId: number): Promise<InvoiceRow | undefined> {
    const [rows] = await pool.query<InvoiceRow[]>(
      'SELECT id, order_id, invoice_number, amount, created_at FROM invoices WHERE shop_id = :shopId AND order_id = :orderId LIMIT 1',
      { shopId, orderId }
    );
    return rows[0];
  },

  /** Runs on the caller's transaction connection so invoice creation commits/rolls back with the payment update. */
  async create(conn: PoolConnection, shopId: number, orderId: number, invoiceNumber: string, amount: string): Promise<number> {
    const [res] = await conn.query<ResultSetHeader>(
      'INSERT INTO invoices (shop_id, order_id, invoice_number, amount) VALUES (:shopId, :orderId, :invoiceNumber, :amount)',
      { shopId, orderId, invoiceNumber, amount }
    );
    return res.insertId;
  },

  async countInvoices(conn: PoolConnection, shopId: number): Promise<number> {
    const [rows] = await conn.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM invoices WHERE shop_id = :shopId', { shopId });
    return Number(rows[0].n);
  },
};
