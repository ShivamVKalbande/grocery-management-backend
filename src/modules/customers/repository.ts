import { Db, pool, ResultSetHeader, RowDataPacket } from '../../config/database';

export interface CustomerListRow extends RowDataPacket {
  id: number;
  name: string;
  mobile: string;
  email: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  created_at: Date;
  order_count: number;
  total_spent: string;
  last_order_at: Date | null;
  has_account: number;
  discount_count: number;
}

export const ANONYMOUS_CUSTOMER_NAME = 'Walk-in customer';

export const customersRepository = {
  /** A customer the shop adds itself: no user account, can't sign in. */
  async createWalkIn(shopId: number, name: string, mobile: string | null): Promise<number> {
    const [res] = await pool.query<ResultSetHeader>(
      "INSERT INTO customers (shop_id, user_id, name, mobile, status) VALUES (:shopId, NULL, :name, :mobile, 'ACTIVE')",
      { shopId, name, mobile }
    );
    return res.insertId;
  },

  /** The customer row for giving them a login (locked, so two clicks can't make two accounts). */
  async findForLogin(conn: Db, shopId: number, id: number) {
    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT id, name, mobile, user_id FROM customers WHERE id = :id AND shop_id = :shopId FOR UPDATE',
      { id, shopId }
    );
    return rows[0] as { id: number; name: string; mobile: string | null; user_id: number | null } | undefined;
  },

  /** Creates the sign-in account for a customer the shop added, with a temporary password. */
  async createLogin(conn: Db, customerId: number, u: { name: string; mobile: string; hash: string; expires: Date }): Promise<number> {
    const [res] = await conn.query<ResultSetHeader>(
      'INSERT INTO users (name, mobile, password_hash, must_change_password, temp_password_expires_at) VALUES (:name, :mobile, :hash, TRUE, :expires)',
      u
    );
    await conn.query('UPDATE customers SET user_id = :userId WHERE id = :customerId', { userId: res.insertId, customerId });
    return res.insertId;
  },

  async findInShop(shopId: number, id: number): Promise<{ id: number; name: string } | undefined> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT id, name FROM customers WHERE id = :id AND shop_id = :shopId LIMIT 1', { id, shopId });
    return rows[0] as { id: number; name: string } | undefined;
  },

  /** The shop's single "Walk-in customer" record, for sales where nobody's details are taken. Created on first use. */
  async getOrCreateAnonymous(shopId: number): Promise<number> {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM customers WHERE shop_id = :shopId AND user_id IS NULL AND mobile IS NULL AND name = :name LIMIT 1',
      { shopId, name: ANONYMOUS_CUSTOMER_NAME }
    );
    if (rows[0]) return rows[0].id as number;
    return this.createWalkIn(shopId, ANONYMOUS_CUSTOMER_NAME, null);
  },

  /** For picking a customer on a sale: a handful of matches for a name/number, never the whole list. */
  async lookup(shopId: number, q: string, limit = 10) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, name, mobile, (user_id IS NOT NULL) AS has_account
       FROM customers
       WHERE shop_id = :shopId AND status = 'ACTIVE' AND (name ILIKE :q OR mobile ILIKE :q)
       ORDER BY name LIMIT :limit`,
      { shopId, q: `%${q}%`, limit }
    );
    return rows;
  },

  async findProfile(shopId: number, customerId: number) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT c.name, c.mobile, c.email, s.name AS shop_name, s.address AS shop_address, s.phone AS shop_phone
       FROM customers c JOIN shops s ON s.id = c.shop_id
       WHERE c.id = :customerId AND c.shop_id = :shopId LIMIT 1`,
      { customerId, shopId }
    );
    return rows[0];
  },

  /** Every query is pinned to the caller's shop; "spent" and "orders" count what actually happened (cancelled orders excluded from spend). */
  async list(shopId: number, q: string | undefined, page: number, limit: number) {
    const params: Record<string, unknown> = { shopId };
    let search = '';
    if (q) {
      search = 'AND (c.name ILIKE :q OR c.mobile ILIKE :q)';
      params.q = `%${q}%`;
    }
    const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM customers c WHERE c.shop_id = :shopId ${search}`, params as never);
    const [rows] = await pool.query<CustomerListRow[]>(
      `SELECT c.id, c.name, c.mobile, c.email, c.status, c.created_at, (c.user_id IS NOT NULL) AS has_account,
              (SELECT u.must_change_password FROM users u WHERE u.id = c.user_id) AS waiting_first_login,
              COUNT(o.id) AS order_count,
              COALESCE(SUM(CASE WHEN o.status <> 'CANCELLED' THEN o.grand_total ELSE 0 END), 0) AS total_spent,
              MAX(o.created_at) AS last_order_at,
              (SELECT COUNT(*) FROM customer_discounts cd WHERE cd.shop_id = c.shop_id AND cd.customer_id = c.id
                 AND (cd.starts_at IS NULL OR cd.starts_at <= NOW()) AND (cd.ends_at IS NULL OR cd.ends_at >= NOW())) AS discount_count
       FROM customers c
       LEFT JOIN orders o ON o.customer_id = c.id AND o.shop_id = c.shop_id
       WHERE c.shop_id = :shopId ${search}
       GROUP BY c.id, c.name, c.mobile, c.email, c.status, c.created_at, c.user_id
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT :limit OFFSET :offset`,
      { ...params, limit, offset: (page - 1) * limit } as never
    );
    return { rows, total: Number(countRows[0].n) };
  },
};
