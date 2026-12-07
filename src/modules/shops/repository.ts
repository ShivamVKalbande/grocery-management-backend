import { pool, ResultSetHeader, RowDataPacket, withTransaction } from '../../config/database';

export interface ShopSummaryRow extends RowDataPacket {
  id: number;
  name: string;
  shop_code: string;
  address: string | null;
  phone: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  created_at: Date;
  owner_user_id: number | null;
  owner_name: string | null;
  owner_mobile: string | null;
  customer_count: number;
  team_count: number;
  product_count: number;
  order_count: number;
  sales_total: string;
  last_order_at: Date | null;
}

// One row per shop with the figures the platform admin needs. Each figure is a correlated sub-query on an
// indexed (shop_id, ...) column, so this stays cheap for the number of shops a platform realistically has.
const SHOP_SUMMARY_SELECT = `
  SELECT s.id, s.name, s.shop_code, s.address, s.phone, s.status, s.created_at,
         ou.id AS owner_user_id, ou.name AS owner_name, ou.mobile AS owner_mobile,
         (SELECT COUNT(*) FROM customers c WHERE c.shop_id = s.id AND c.user_id IS NOT NULL) AS customer_count,
         (SELECT COUNT(*) FROM shop_users su2 WHERE su2.shop_id = s.id AND su2.status = 'ACTIVE') AS team_count,
         (SELECT COUNT(*) FROM products p WHERE p.shop_id = s.id AND p.deleted_at IS NULL) AS product_count,
         (SELECT COUNT(*) FROM orders o WHERE o.shop_id = s.id AND o.status <> 'CANCELLED') AS order_count,
         (SELECT COALESCE(SUM(o.grand_total), 0) FROM orders o WHERE o.shop_id = s.id AND o.status <> 'CANCELLED') AS sales_total,
         (SELECT MAX(o.created_at) FROM orders o WHERE o.shop_id = s.id) AS last_order_at
  FROM shops s
  LEFT JOIN shop_users su ON su.shop_id = s.id AND su.role_id = (SELECT id FROM roles WHERE name = 'SHOP_OWNER')
  LEFT JOIN users ou ON ou.id = su.user_id`;

export const shopsRepository = {
  async createShopWithOwner(params: {
    shopName: string;
    shopCode: string;
    address: string | null;
    phone: string | null;
    ownerName: string;
    ownerMobile: string;
    ownerPasswordHash: string;
    ownerPasswordExpires: Date;
  }): Promise<{ shopId: number; ownerUserId: number }> {
    return withTransaction(async (conn) => {
      const [shopResult] = await conn.query<ResultSetHeader>(
        "INSERT INTO shops (name, shop_code, address, phone, status) VALUES (:name, :code, :address, :phone, 'ACTIVE')",
        { name: params.shopName, code: params.shopCode, address: params.address, phone: params.phone }
      );
      const shopId = shopResult.insertId;

      const [userResult] = await conn.query<ResultSetHeader>(
        'INSERT INTO users (name, mobile, password_hash, must_change_password, temp_password_expires_at) VALUES (:name, :mobile, :hash, TRUE, :expires)',
        { name: params.ownerName, mobile: params.ownerMobile, hash: params.ownerPasswordHash, expires: params.ownerPasswordExpires }
      );
      const ownerUserId = userResult.insertId;

      const [roleRows] = await conn.query<RowDataPacket[]>("SELECT id FROM roles WHERE name = 'SHOP_OWNER' LIMIT 1");
      const ownerRoleId = roleRows[0]?.id;
      if (!ownerRoleId) {
        throw new Error("Roles table is missing the 'SHOP_OWNER' seed row");
      }

      await conn.query(
        `INSERT INTO shop_users (shop_id, user_id, role_id, status)
         VALUES (:shopId, :userId, :roleId, 'ACTIVE')`,
        { shopId, userId: ownerUserId, roleId: ownerRoleId }
      );

      return { shopId, ownerUserId };
    });
  },

  async shopCodeTaken(shopCode: string): Promise<boolean> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT 1 FROM shops WHERE lower(shop_code) = lower(:shopCode) LIMIT 1', { shopCode });
    return rows.length > 0;
  },

  async mobileInUse(mobile: string): Promise<boolean> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT 1 FROM users WHERE mobile = :mobile LIMIT 1', { mobile });
    return rows.length > 0;
  },

  // For the shop's own "who am I" endpoint — shop_id comes from req.context, never from the client.
  async findById(shopId: number) {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id, name, shop_code, address, phone, status, weigh_tolerance_percent, auto_assign_orders, staff_can_see_costs, upi_id, upi_payee_name, name_language, second_name_language FROM shops WHERE id = :shopId LIMIT 1',
      { shopId }
    );
    return rows[0];
  },

  async update(
    shopId: number,
    fields: { name?: string; address?: string | null; phone?: string | null; status?: 'ACTIVE' | 'INACTIVE'; weighTolerancePercent?: string; autoAssignOrders?: boolean; staffCanSeeCosts?: boolean; upiId?: string | null; upiPayeeName?: string | null; nameLanguage?: string; secondNameLanguage?: string }
  ): Promise<void> {
    const sets: string[] = [];
    const params: Record<string, unknown> = { shopId };
    const COLUMN = { name: 'name', address: 'address', phone: 'phone', status: 'status', weighTolerancePercent: 'weigh_tolerance_percent', autoAssignOrders: 'auto_assign_orders', staffCanSeeCosts: 'staff_can_see_costs', upiId: 'upi_id', upiPayeeName: 'upi_payee_name', nameLanguage: 'name_language', secondNameLanguage: 'second_name_language' } as const;
    for (const key of Object.keys(COLUMN) as (keyof typeof COLUMN)[]) {
      if (fields[key] !== undefined) {
        sets.push(`${COLUMN[key]} = :${key}`);
        params[key] = fields[key];
      }
    }
    if (sets.length === 0) return;
    await pool.query(`UPDATE shops SET ${sets.join(', ')} WHERE id = :shopId`, params as never);
  },

  /** Public: one active shop by its code, for the shop's own registration link / QR code. */
  async findActiveByCode(shopCode: string) {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT name, shop_code, address, phone FROM shops WHERE lower(shop_code) = lower(:shopCode) AND status = 'ACTIVE' LIMIT 1",
      { shopCode }
    );
    return rows[0];
  },

  // ---- Platform admin ----

  async adminList(filter: { q?: string; status?: 'ACTIVE' | 'INACTIVE' }): Promise<ShopSummaryRow[]> {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.status) {
      where.push('s.status = :status');
      params.status = filter.status;
    }
    if (filter.q) {
      where.push('(s.name ILIKE :q OR s.shop_code ILIKE :q OR ou.name ILIKE :q OR ou.mobile ILIKE :q)');
      params.q = `%${filter.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    }
    const [rows] = await pool.query<ShopSummaryRow[]>(
      `${SHOP_SUMMARY_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY s.created_at DESC, s.id DESC`,
      params as never
    );
    return rows;
  },

  async adminFind(shopId: number): Promise<ShopSummaryRow | undefined> {
    const [rows] = await pool.query<ShopSummaryRow[]>(`${SHOP_SUMMARY_SELECT} WHERE s.id = :shopId LIMIT 1`, { shopId });
    return rows[0];
  },


  async platformStats() {
    const [[shops]] = await pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'ACTIVE') AS active FROM shops"
    );
    const [[customers]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM customers WHERE user_id IS NOT NULL');
    const [[orders]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(grand_total), 0) AS sales,
              COUNT(*) FILTER (WHERE created_at::date = CURRENT_DATE) AS today_count,
              COALESCE(SUM(CASE WHEN created_at::date = CURRENT_DATE THEN grand_total ELSE 0 END), 0) AS today_sales
       FROM orders WHERE status <> 'CANCELLED'`
    );
    return {
      totalShops: Number(shops.total),
      activeShops: Number(shops.active),
      registeredCustomers: Number(customers.n),
      totalOrders: Number(orders.total),
      totalSales: String(orders.sales),
      todaysOrders: Number(orders.today_count),
      todaysSales: String(orders.today_sales),
    };
  },

  /** A person's own name languages; both null = follow the shop. */
  async userNameLanguages(userId: number): Promise<{ main: string | null; second: string | null }> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT name_language, second_name_language FROM users WHERE id = :userId', { userId });
    return { main: rows[0]?.name_language ?? null, second: rows[0]?.second_name_language ?? null };
  },

  async setUserNameLanguages(userId: number, main: string | null, second: string | null): Promise<void> {
    await pool.query('UPDATE users SET name_language = :main, second_name_language = :second WHERE id = :userId', { userId, main, second });
  },
};
