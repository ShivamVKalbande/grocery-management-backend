import { pool, ResultSetHeader, RowDataPacket, withTransaction } from '../../config/database';

export type MemberRole = 'SHOP_OWNER' | 'SHOP_MANAGER' | 'SHOP_STAFF';

export interface MemberRow extends RowDataPacket {
  user_id: number;
  name: string | null;
  mobile: string;
  role: MemberRole;
  status: 'ACTIVE' | 'INACTIVE';
  created_at: Date;
  must_change_password: boolean;
}

const SELECT_MEMBER = `
  SELECT u.id AS user_id, u.name, u.mobile, r.name AS role, su.status, u.created_at, u.must_change_password
  FROM shop_users su
  JOIN users u ON u.id = su.user_id
  JOIN roles r ON r.id = su.role_id`;

export const teamRepository = {
  async list(shopId: number): Promise<MemberRow[]> {
    const [rows] = await pool.query<MemberRow[]>(
      `${SELECT_MEMBER} WHERE su.shop_id = :shopId ORDER BY r.id, u.name`,
      { shopId }
    );
    return rows;
  },

  /** Always scoped to the shop: a user id from another shop simply isn't found. */
  async find(shopId: number, userId: number): Promise<MemberRow | undefined> {
    const [rows] = await pool.query<MemberRow[]>(`${SELECT_MEMBER} WHERE su.shop_id = :shopId AND su.user_id = :userId LIMIT 1`, { shopId, userId });
    return rows[0];
  },

  async mobileInUse(mobile: string): Promise<boolean> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT 1 FROM users WHERE mobile = :mobile LIMIT 1', { mobile });
    return rows.length > 0;
  },

  async create(shopId: number, m: { name: string; mobile: string; passwordHash: string; expires: Date; role: 'SHOP_MANAGER' | 'SHOP_STAFF' }): Promise<number> {
    return withTransaction(async (conn) => {
      // Starts with a temporary password: they choose their own on first sign-in.
      const [u] = await conn.query<ResultSetHeader>(
        'INSERT INTO users (name, mobile, password_hash, must_change_password, temp_password_expires_at) VALUES (:name, :mobile, :passwordHash, TRUE, :expires)',
        m
      );
      await conn.query(
        `INSERT INTO shop_users (shop_id, user_id, role_id, status)
         VALUES (:shopId, :userId, (SELECT id FROM roles WHERE name = :role), 'ACTIVE')`,
        { shopId, userId: u.insertId, role: m.role }
      );
      return u.insertId;
    });
  },

  async update(shopId: number, userId: number, changes: { role?: 'SHOP_MANAGER' | 'SHOP_STAFF'; status?: 'ACTIVE' | 'INACTIVE' }): Promise<void> {
    await withTransaction(async (conn) => {
      if (changes.role) {
        await conn.query('UPDATE shop_users SET role_id = (SELECT id FROM roles WHERE name = :role) WHERE shop_id = :shopId AND user_id = :userId', { role: changes.role, shopId, userId });
      }
      if (changes.status) {
        await conn.query('UPDATE shop_users SET status = :status WHERE shop_id = :shopId AND user_id = :userId', { status: changes.status, shopId, userId });
      }
    });
  },
};
