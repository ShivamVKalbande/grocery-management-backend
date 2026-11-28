import { pool, RowDataPacket, withTransaction } from '../../config/database';

export interface UserRow extends RowDataPacket {
  id: number;
  mobile: string;
  password_hash: string;
  is_platform_admin: boolean;
  name: string | null;
  must_change_password: boolean;
  temp_password_expires_at: Date | null;
}

export interface ShopMembershipRow extends RowDataPacket {
  shop_id: number;
  role_name: 'SHOP_OWNER' | 'SHOP_MANAGER' | 'SHOP_STAFF';
  status: 'ACTIVE' | 'INACTIVE';
}

export interface CustomerRow extends RowDataPacket {
  id: number; // customers.id
  shop_id: number;
  user_id: number;
  status: 'ACTIVE' | 'INACTIVE';
}

export interface ShopRow extends RowDataPacket {
  id: number;
  shop_code: string;
  status: 'ACTIVE' | 'INACTIVE';
}

export const authRepository = {
  async findUserByMobile(mobile: string): Promise<UserRow | undefined> {
    const [rows] = await pool.query<UserRow[]>(
      'SELECT id, name, mobile, password_hash, is_platform_admin, must_change_password, temp_password_expires_at FROM users WHERE mobile = :mobile LIMIT 1',
      { mobile }
    );
    return rows[0];
  },

  async findUserById(userId: number): Promise<UserRow | undefined> {
    const [rows] = await pool.query<UserRow[]>(
      'SELECT id, name, mobile, password_hash, is_platform_admin, must_change_password, temp_password_expires_at FROM users WHERE id = :userId LIMIT 1',
      { userId }
    );
    return rows[0];
  },

  // A staff/owner user's shop membership. Assumes one active shop per staff user for this MVP.
  async findShopMembership(userId: number): Promise<ShopMembershipRow | undefined> {
    const [rows] = await pool.query<ShopMembershipRow[]>(
      `SELECT su.shop_id, r.name AS role_name, su.status
       FROM shop_users su
       JOIN roles r ON r.id = su.role_id
       JOIN shops s ON s.id = su.shop_id
       WHERE su.user_id = :userId AND su.status = 'ACTIVE' AND s.status = 'ACTIVE'
       LIMIT 1`,
      { userId }
    );
    return rows[0];
  },

  async findCustomerByUserId(userId: number): Promise<CustomerRow | undefined> {
    const [rows] = await pool.query<CustomerRow[]>(
      `SELECT c.id, c.shop_id, c.user_id, c.status FROM customers c JOIN shops s ON s.id = c.shop_id
       WHERE c.user_id = :userId AND c.status = 'ACTIVE' AND s.status = 'ACTIVE' LIMIT 1`,
      { userId }
    );
    return rows[0];
  },

  /** True when the user belongs (as staff or customer) to a shop that the platform admin has switched off. */
  async belongsToInactiveShop(userId: number): Promise<boolean> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT 1 FROM shops s
       WHERE s.status = 'INACTIVE' AND (
         EXISTS (SELECT 1 FROM shop_users su WHERE su.shop_id = s.id AND su.user_id = :userId AND su.status = 'ACTIVE')
         OR EXISTS (SELECT 1 FROM customers c WHERE c.shop_id = s.id AND c.user_id = :userId AND c.status = 'ACTIVE'))
       LIMIT 1`,
      { userId }
    );
    return rows.length > 0;
  },

  async findShopByCode(shopCode: string): Promise<ShopRow | undefined> {
    const [rows] = await pool.query<ShopRow[]>(
      "SELECT id, shop_code, status FROM shops WHERE lower(shop_code) = lower(:shopCode) AND status = 'ACTIVE' LIMIT 1",
      { shopCode }
    );
    return rows[0];
  },

  async findCustomerByShopAndMobile(shopId: number, mobile: string): Promise<CustomerRow | undefined> {
    const [rows] = await pool.query<CustomerRow[]>(
      'SELECT id, shop_id, user_id, status FROM customers WHERE shop_id = :shopId AND mobile = :mobile LIMIT 1',
      { shopId, mobile }
    );
    return rows[0];
  },

  /**
   * Creates the users row + customers row atomically, scoped to the shop
   * resolved from the shop code. This is the only place a customer's
   * shop_id is ever set — it can't be changed by a later API call.
   */
  async createCustomer(params: {
    shopId: number;
    name: string;
    mobile: string;
    email?: string;
    passwordHash: string;
  }): Promise<{ userId: number; customerId: number }> {
    return withTransaction(async (conn) => {
      const [userResult] = await conn.query(
        'INSERT INTO users (name, mobile, email, password_hash) VALUES (:name, :mobile, :email, :passwordHash)',
        { name: params.name, mobile: params.mobile, email: params.email ?? null, passwordHash: params.passwordHash }
      );
      const userId = (userResult as any).insertId;

      const [customerResult] = await conn.query(
        `INSERT INTO customers (shop_id, user_id, name, mobile, email, status)
         VALUES (:shopId, :userId, :name, :mobile, :email, 'ACTIVE')`,
        { shopId: params.shopId, userId, name: params.name, mobile: params.mobile, email: params.email ?? null }
      );
      const customerId = (customerResult as any).insertId;

      return { userId, customerId };
    });
  },
};
