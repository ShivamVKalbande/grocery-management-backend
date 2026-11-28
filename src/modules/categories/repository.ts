import { asQ, Db, pool, ResultSetHeader, RowDataPacket } from '../../config/database';

export interface CategoryRow extends RowDataPacket {
  id: number;
  name: string;
  product_count?: number;
}

// Every method takes shopId and puts it in the WHERE clause. There is no unscoped variant.
export const categoriesRepository = {
  async list(shopId: number): Promise<CategoryRow[]> {
    const [rows] = await pool.query<CategoryRow[]>(
      `SELECT c.id, c.name, COUNT(p.id) AS product_count
       FROM categories c
       LEFT JOIN products p ON p.category_id = c.id AND p.shop_id = c.shop_id AND p.deleted_at IS NULL
       WHERE c.shop_id = :shopId
       GROUP BY c.id, c.name
       ORDER BY c.name`,
      { shopId }
    );
    return rows;
  },

  async findById(shopId: number, id: number, db: Db = pool): Promise<CategoryRow | undefined> {
    const [rows] = await asQ(db).query<CategoryRow[]>(
      'SELECT id, name FROM categories WHERE id = :id AND shop_id = :shopId LIMIT 1',
      { id, shopId }
    );
    return rows[0];
  },

  async insert(shopId: number, name: string): Promise<number> {
    const [res] = await pool.query<ResultSetHeader>(
      'INSERT INTO categories (shop_id, name) VALUES (:shopId, :name)',
      { shopId, name }
    );
    return res.insertId;
  },

  async rename(shopId: number, id: number, name: string): Promise<boolean> {
    const [res] = await pool.query<ResultSetHeader>(
      'UPDATE categories SET name = :name WHERE id = :id AND shop_id = :shopId',
      { id, shopId, name }
    );
    return res.affectedRows > 0;
  },

  async countLiveProducts(db: Db, shopId: number, id: number): Promise<number> {
    const [rows] = await asQ(db).query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM products WHERE shop_id = :shopId AND category_id = :id AND deleted_at IS NULL',
      { shopId, id }
    );
    return Number(rows[0].n);
  },

  // Soft-deleted products keep their row but must not block deleting the category.
  async detachDeletedProducts(db: Db, shopId: number, id: number): Promise<void> {
    await asQ(db).query(
      'UPDATE products SET category_id = NULL WHERE shop_id = :shopId AND category_id = :id AND deleted_at IS NOT NULL',
      { shopId, id }
    );
  },

  async remove(db: Db, shopId: number, id: number): Promise<boolean> {
    const [res] = await asQ(db).query<ResultSetHeader>(
      'DELETE FROM categories WHERE id = :id AND shop_id = :shopId',
      { id, shopId }
    );
    return res.affectedRows > 0;
  },
};
