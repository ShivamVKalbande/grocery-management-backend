import { pool, ResultSetHeader, RowDataPacket } from '../../config/database';

export interface NotificationRow extends RowDataPacket {
  id: number;
  type: string;
  title: string;
  message: string;
  is_read: boolean;
  created_at: Date;
}

export const notificationsRepository = {
  /** Fire-and-forget by design: notifications are a side effect of the real transaction, not part of it. */
  async create(shopId: number, audience: 'VENDOR' | 'CUSTOMER', customerId: number | null, type: string, title: string, message: string, userId: number | null = null): Promise<void> {
    await pool.query<ResultSetHeader>(
      `INSERT INTO notifications (shop_id, audience, customer_id, user_id, type, title, message)
       VALUES (:shopId, :audience, :customerId, :userId, :type, :title, :message)`,
      { shopId, audience, customerId, userId, type, title, message }
    );
  },

  // A team member sees the whole team's notifications plus the ones meant only for them.
  async listForVendor(shopId: number, userId: number, page: number, limit: number, unreadOnly: boolean) {
    const base = "shop_id = :shopId AND audience = 'VENDOR' AND (user_id IS NULL OR user_id = :userId)";
    const where = unreadOnly ? `${base} AND is_read = FALSE` : base;
    const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM notifications WHERE ${where}`, { shopId, userId });
    const [rows] = await pool.query<NotificationRow[]>(
      `SELECT id, type, title, message, is_read, created_at, user_id FROM notifications WHERE ${where}
       ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset`,
      { shopId, userId, limit, offset: (page - 1) * limit }
    );
    return { rows, total: Number(countRows[0].n) };
  },

  async listForCustomer(shopId: number, customerId: number, page: number, limit: number, unreadOnly: boolean) {
    const where = unreadOnly
      ? "shop_id = :shopId AND audience = 'CUSTOMER' AND customer_id = :customerId AND is_read = FALSE"
      : "shop_id = :shopId AND audience = 'CUSTOMER' AND customer_id = :customerId";
    const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM notifications WHERE ${where}`, { shopId, customerId });
    const [rows] = await pool.query<NotificationRow[]>(
      `SELECT id, type, title, message, is_read, created_at FROM notifications WHERE ${where}
       ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset`,
      { shopId, customerId, limit, offset: (page - 1) * limit }
    );
    return { rows, total: Number(countRows[0].n) };
  },

  async markRead(shopId: number, id: number, scope: { audience: 'VENDOR' | 'CUSTOMER'; customerId?: number; userId?: number }): Promise<boolean> {
    const where =
      scope.audience === 'VENDOR'
        ? "id = :id AND shop_id = :shopId AND audience = 'VENDOR' AND (user_id IS NULL OR user_id = :userId)"
        : "id = :id AND shop_id = :shopId AND audience = 'CUSTOMER' AND customer_id = :customerId";
    const [res] = await pool.query<ResultSetHeader>(`UPDATE notifications SET is_read = TRUE WHERE ${where}`, {
      id,
      shopId,
      customerId: scope.customerId,
      userId: scope.userId ?? 0,
    });
    return res.affectedRows > 0;
  },

  async markAllRead(shopId: number, scope: { audience: 'VENDOR' | 'CUSTOMER'; customerId?: number; userId?: number }): Promise<void> {
    const where =
      scope.audience === 'VENDOR'
        ? "shop_id = :shopId AND audience = 'VENDOR' AND (user_id IS NULL OR user_id = :userId)"
        : "shop_id = :shopId AND audience = 'CUSTOMER' AND customer_id = :customerId";
    await pool.query(`UPDATE notifications SET is_read = TRUE WHERE ${where}`, { shopId, customerId: scope.customerId, userId: scope.userId ?? 0 });
  },
};
