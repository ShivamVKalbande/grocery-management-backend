import { asQ, Db, pool, ResultSetHeader, RowDataPacket, withTransaction } from '../../config/database';
import { addBatch } from '../inventory/batches';
import { CreateProductInput, UpdateProductInput } from './validation';

export interface ProductRow extends RowDataPacket {
  id: number;
  category_id: number | null;
  product_code: string;
  name: string;
  name_hi: string | null;
  name_mr: string | null;
  keywords: string | null;
  weigh_tolerance_percent: string | null;
  description: string | null;
  unit: string;
  mrp: string | null;
  purchase_price: string | null;
  selling_price: string;
  next_selling_price: string | null; // waiting for older stock to sell out
  next_mrp: string | null;
  next_price_batch_id: number | null;
  min_stock_threshold: string;
  status: 'ACTIVE' | 'INACTIVE';
  is_available: boolean;
  current_stock: string | null;
  size_of: number | null; // the main product, when this row is one of its sizes
  size_label: string | null; // "100 g", "Pack of 4"
  master_product_id: number | null; // picked from the master list: names follow that item
}

export interface DiscountRow extends RowDataPacket {
  id: number;
  discount_type: 'PERCENT' | 'FLAT';
  value: string;
}

const BASE_SELECT = `
  SELECT p.id, p.category_id, p.product_code, p.name, p.name_hi, p.name_mr, p.keywords, p.weigh_tolerance_percent, p.description, p.unit,
         p.mrp, p.purchase_price, p.selling_price, p.next_selling_price, p.next_mrp, p.next_price_batch_id, p.min_stock_threshold,
         p.status, p.is_available, i.current_stock, p.size_of, p.size_label, p.master_product_id
  FROM products p
  LEFT JOIN inventory i ON i.product_id = p.id AND i.shop_id = p.shop_id
`;

const ACTIVE = '(d.starts_at IS NULL OR d.starts_at <= NOW()) AND (d.ends_at IS NULL OR d.ends_at >= NOW())';

/** Sort keys before the name: products on offer (the shop's, or this customer's own), then those in stock. */
function orderSql(f: { offersFirst?: boolean; inStockFirst?: boolean }): string {
  const keys: string[] = [];
  if (f.offersFirst) {
    keys.push(`(EXISTS (SELECT 1 FROM discounts d WHERE d.shop_id = p.shop_id AND d.product_id = p.id AND ${ACTIVE})
      OR EXISTS (SELECT 1 FROM customer_discounts d WHERE d.shop_id = p.shop_id AND d.product_id = p.id AND d.customer_id = :customerId AND ${ACTIVE})) DESC`);
  }
  if (f.inStockFirst) keys.push('(COALESCE(i.current_stock, 0) > 0) DESC');
  return keys.map((k) => `${k},`).join(' ');
}

export const productsRepository = {
  async findByIdRaw(shopId: number, id: number, db: Db = pool): Promise<ProductRow | undefined> {
    const [rows] = await asQ(db).query<ProductRow[]>(
      `${BASE_SELECT} WHERE p.shop_id = :shopId AND p.id = :id AND p.deleted_at IS NULL LIMIT 1`,
      { shopId, id }
    );
    return rows[0];
  },

  async existsByCode(shopId: number, productCode: string, db: Db = pool): Promise<boolean> {
    const [rows] = await asQ(db).query<RowDataPacket[]>(
      'SELECT 1 FROM products WHERE shop_id = :shopId AND lower(product_code) = lower(:productCode) LIMIT 1',
      { shopId, productCode }
    );
    return rows.length > 0;
  },

  async categoryBelongsToShop(shopId: number, categoryId: number, db: Db = pool): Promise<boolean> {
    const [rows] = await asQ(db).query<RowDataPacket[]>(
      'SELECT 1 FROM categories WHERE shop_id = :shopId AND id = :categoryId LIMIT 1',
      { shopId, categoryId }
    );
    return rows.length > 0;
  },

  async list(
    shopId: number,
    filters: { categoryId?: number; q?: string; status?: string; lowStock?: boolean; onlyAvailable?: boolean; offersFirst?: boolean; inStockFirst?: boolean; customerId?: number | null; asGroups?: boolean },
    page: number,
    limit: number
  ): Promise<{ rows: ProductRow[]; total: number }> {
    if (filters.asGroups) return this.listGroups(shopId, filters, page, limit);
    const where: string[] = ['p.shop_id = :shopId', 'p.deleted_at IS NULL'];
    const params: Record<string, unknown> = { shopId };

    if (filters.categoryId) {
      where.push('p.category_id = :categoryId');
      params.categoryId = filters.categoryId;
    }
    if (filters.status) {
      where.push('p.status = :status');
      params.status = filters.status;
    }
    if (filters.q) {
      // Every word typed (or spoken) must match the English, Hindi or Marathi name, a search word, or the code.
      // "sugar 1kg" finds "Sugar 1 KG pack"; "साखर" finds the product whose Marathi name or search words have it.
      const words = filters.q.split(/[\s,]+/).filter(Boolean).slice(0, 6);
      words.forEach((w, i) => {
        where.push(`(p.name ILIKE :q${i} OR p.name_hi ILIKE :q${i} OR p.name_mr ILIKE :q${i} OR p.keywords ILIKE :q${i} OR p.product_code ILIKE :q${i})`);
        params[`q${i}`] = `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      });
    }
    if (filters.onlyAvailable) {
      where.push('p.is_available = TRUE');
    }
    if (filters.lowStock) {
      where.push('i.current_stock <= p.min_stock_threshold');
    }

    const whereSql = where.join(' AND ');
    const [countRows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM products p LEFT JOIN inventory i ON i.product_id = p.id WHERE ${whereSql}`,
      params as never
    );
    const total = Number(countRows[0].n);

    const [rows] = await pool.query<ProductRow[]>(
      // Sizes of one product stay together under it: Lux Soap, Lux Soap 200 g, Lux Soap Pack of 4.
      `${BASE_SELECT} WHERE ${whereSql} ORDER BY ${orderSql(filters)} p.name, COALESCE(p.size_of, p.id), p.size_of IS NOT NULL, p.id LIMIT :limit OFFSET :offset`,
      { ...params, customerId: filters.customerId ?? null, limit, offset: (page - 1) * limit } as never
    );

    return { rows, total };
  },

  /** Creates the product, its inventory row, and an opening-stock transaction atomically. */
  async createWithOpeningStock(
    shopId: number,
    input: CreateProductInput
  ): Promise<{ productId: number }> {
    return withTransaction(async (conn) => {
      const [res] = await conn.query<ResultSetHeader>(
        `INSERT INTO products
           (shop_id, category_id, size_of, size_label, master_product_id, product_code, name, name_hi, name_mr, keywords, weigh_tolerance_percent, description, unit, mrp, purchase_price,
            selling_price, min_stock_threshold, status, is_available)
         VALUES (:shopId, :categoryId, :sizeOf, :sizeLabel, :masterProductId, :productCode, :name, :nameHi, :nameMr, :keywords, :weighTolerancePercent, :description, :unit, :mrp, :purchasePrice,
                 :sellingPrice, :minStockThreshold, :status, :isAvailable)`,
        {
          shopId,
          sizeOf: input.sizeOf ?? null,
          sizeLabel: input.sizeLabel ?? null,
          masterProductId: input.masterProductId ?? null,
          categoryId: input.categoryId ?? null,
          productCode: input.productCode,
          name: input.name,
          nameHi: input.nameHi ?? null,
          nameMr: input.nameMr ?? null,
          keywords: input.keywords ?? null,
          weighTolerancePercent: input.weighTolerancePercent ?? null,
          description: input.description ?? null,
          unit: input.unit,
          mrp: input.mrp ?? null,
          purchasePrice: input.purchasePrice ?? null,
          sellingPrice: input.sellingPrice,
          minStockThreshold: input.minStockThreshold,
          status: input.status,
          isAvailable: input.isAvailable,
        }
      );
      const productId = res.insertId;

      await conn.query(
        'INSERT INTO inventory (shop_id, product_id, current_stock) VALUES (:shopId, :productId, :stock)',
        { shopId, productId, stock: input.openingStock }
      );

      if (Number(input.openingStock) !== 0) {
        await conn.query(
          `INSERT INTO inventory_transactions (shop_id, product_id, type, quantity, balance_after, reason)
           VALUES (:shopId, :productId, 'MANUAL_ADD', :qty, :qty, 'Opening stock')`,
          { shopId, productId, qty: input.openingStock }
        );
        await addBatch(conn, { shopId, productId, quantity: input.openingStock, purchasePrice: input.purchasePrice ?? null, source: 'OPENING', note: 'Opening stock' });
      }

      return { productId };
    });
  },

  async update(shopId: number, id: number, input: UpdateProductInput): Promise<void> {
    const fields: string[] = [];
    const params: Record<string, unknown> = { shopId, id };
    const colMap: Record<string, string> = {
      name: 'name',
      nameHi: 'name_hi',
      nameMr: 'name_mr',
      keywords: 'keywords',
      weighTolerancePercent: 'weigh_tolerance_percent',
      categoryId: 'category_id',
      description: 'description',
      mrp: 'mrp',
      purchasePrice: 'purchase_price',
      sellingPrice: 'selling_price',
      sizeLabel: 'size_label',
      minStockThreshold: 'min_stock_threshold',
      status: 'status',
      isAvailable: 'is_available',
    };
    for (const [key, col] of Object.entries(colMap)) {
      if (key in input) {
        fields.push(`${col} = :${key}`);
        params[key] = (input as Record<string, unknown>)[key];
      }
    }
    if (fields.length === 0) return;
    await pool.query(
      `UPDATE products SET ${fields.join(', ')} WHERE shop_id = :shopId AND id = :id`,
      params as never
    );
  },

  /**
   * Customers: one entry per product, its sizes folded in. Returns the MAIN rows of the products that have at least
   * one size the customer can buy and that match the search (any size's code or label counts, e.g. "200 g").
   */
  async listGroups(
    shopId: number,
    f: { categoryId?: number; q?: string; offersFirst?: boolean; inStockFirst?: boolean; customerId?: number | null },
    page: number,
    limit: number
  ): Promise<{ rows: ProductRow[]; total: number }> {
    const params: Record<string, unknown> = { shopId, customerId: f.customerId ?? null };
    const member: string[] = ['v.shop_id = p.shop_id', '(v.id = p.id OR v.size_of = p.id)', 'v.deleted_at IS NULL', "v.status = 'ACTIVE'", 'v.is_available = TRUE'];
    if (f.q) {
      const words = f.q.split(/[\s,]+/).filter(Boolean).slice(0, 6);
      words.forEach((w, i) => {
        member.push(`(v.name ILIKE :q${i} OR v.name_hi ILIKE :q${i} OR v.name_mr ILIKE :q${i} OR v.keywords ILIKE :q${i} OR v.product_code ILIKE :q${i} OR v.size_label ILIKE :q${i})`);
        params[`q${i}`] = `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      });
    }
    const where = ['p.shop_id = :shopId', 'p.deleted_at IS NULL', 'p.size_of IS NULL', `EXISTS (SELECT 1 FROM products v WHERE ${member.join(' AND ')})`];
    if (f.categoryId) {
      where.push('p.category_id = :categoryId');
      params.categoryId = f.categoryId;
    }
    const sizes = "SELECT g.id FROM products g WHERE (g.id = p.id OR g.size_of = p.id) AND g.deleted_at IS NULL AND g.status = 'ACTIVE' AND g.is_available = TRUE";
    const order: string[] = [];
    if (f.offersFirst) {
      order.push(`(EXISTS (SELECT 1 FROM discounts d WHERE d.shop_id = p.shop_id AND d.product_id IN (${sizes}) AND ${ACTIVE})
        OR EXISTS (SELECT 1 FROM customer_discounts d WHERE d.shop_id = p.shop_id AND d.product_id IN (${sizes}) AND d.customer_id = :customerId AND ${ACTIVE})) DESC`);
    }
    if (f.inStockFirst) order.push(`EXISTS (SELECT 1 FROM inventory gi WHERE gi.product_id IN (${sizes}) AND gi.current_stock > 0) DESC`);
    const whereSql = where.join(' AND ');
    const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM products p WHERE ${whereSql}`, params as never);
    const [rows] = await pool.query<ProductRow[]>(
      `${BASE_SELECT} WHERE ${whereSql} ORDER BY ${order.map((o) => `${o},`).join(' ')} p.name, p.id LIMIT :limit OFFSET :offset`,
      { ...params, limit, offset: (page - 1) * limit } as never
    );
    return { rows, total: Number(countRows[0].n) };
  },

  /** The sizes a customer can buy for these main products (each main itself included), in the order they were added. */
  async visibleSizesOf(shopId: number, mainIds: number[]): Promise<ProductRow[]> {
    if (mainIds.length === 0) return [];
    const [rows] = await pool.query<ProductRow[]>(
      `${BASE_SELECT} WHERE p.shop_id = :shopId AND (p.id IN (:ids) OR p.size_of IN (:ids)) AND p.deleted_at IS NULL
         AND p.status = 'ACTIVE' AND p.is_available = TRUE ORDER BY COALESCE(p.size_of, p.id), p.size_of IS NOT NULL, p.id`,
      { shopId, ids: mainIds }
    );
    return rows;
  },

  /** Every size of a main product (staff), main first. */
  async allSizesOf(shopId: number, mainId: number): Promise<ProductRow[]> {
    const [rows] = await pool.query<ProductRow[]>(
      `${BASE_SELECT} WHERE p.shop_id = :shopId AND (p.id = :mainId OR p.size_of = :mainId) AND p.deleted_at IS NULL ORDER BY p.size_of IS NOT NULL, p.id`,
      { shopId, mainId }
    );
    return rows;
  },

  /** Sizes share the main product's names, search words, description and category. */
  async copyMainToSizes(shopId: number, mainId: number, db: Db = pool): Promise<void> {
    await asQ(db).query(
      `UPDATE products c
       SET name = m.name, name_hi = m.name_hi, name_mr = m.name_mr, keywords = m.keywords, description = m.description, category_id = m.category_id
       FROM products m
       WHERE m.id = c.size_of AND c.shop_id = :shopId AND c.size_of = :mainId`,
      { shopId, mainId }
    );
  },

  async fillUnknownBatchCost(shopId: number, productId: number, purchasePrice: string): Promise<void> {
    await pool.query(
      'UPDATE stock_batches SET purchase_price = :purchasePrice WHERE shop_id = :shopId AND product_id = :productId AND purchase_price IS NULL AND quantity_left > 0',
      { shopId, productId, purchasePrice }
    );
  },

  async softDelete(shopId: number, id: number): Promise<boolean> {
    const [res] = await pool.query<ResultSetHeader>(
      "UPDATE products SET deleted_at = NOW(), status = 'INACTIVE' WHERE shop_id = :shopId AND id = :id AND deleted_at IS NULL",
      { shopId, id }
    );
    return res.affectedRows > 0;
  },

  async listActiveDiscounts(shopId: number, productId: number, db: Db = pool): Promise<DiscountRow[]> {
    const [rows] = await asQ(db).query<DiscountRow[]>(
      `SELECT id, discount_type, value FROM discounts
       WHERE shop_id = :shopId AND product_id = :productId
         AND (starts_at IS NULL OR starts_at <= NOW())
         AND (ends_at IS NULL OR ends_at >= NOW())`,
      { shopId, productId }
    );
    return rows;
  },

  async insertDiscount(
    shopId: number,
    productId: number,
    input: { discountType: string; value: string; startsAt?: Date | null; endsAt?: Date | null }
  ): Promise<number> {
    const [res] = await pool.query<ResultSetHeader>(
      `INSERT INTO discounts (shop_id, product_id, discount_type, value, starts_at, ends_at)
       VALUES (:shopId, :productId, :discountType, :value, :startsAt, :endsAt)`,
      { shopId, productId, ...input, startsAt: input.startsAt ?? null, endsAt: input.endsAt ?? null }
    );
    return res.insertId;
  },

  async removeDiscount(shopId: number, productId: number, discountId: number): Promise<boolean> {
    const [res] = await pool.query<ResultSetHeader>(
      'DELETE FROM discounts WHERE shop_id = :shopId AND product_id = :productId AND id = :discountId',
      { shopId, productId, discountId }
    );
    return res.affectedRows > 0;
  },

  async replacePriceTiers(shopId: number, productId: number, tiers: { minQuantity: string; unitPrice: string }[]): Promise<void> {
    await withTransaction(async (conn) => {
      await conn.query('DELETE FROM product_price_tiers WHERE shop_id = :shopId AND product_id = :productId', { shopId, productId });
      for (const t of tiers) {
        await conn.query(
          'INSERT INTO product_price_tiers (shop_id, product_id, min_quantity, unit_price) VALUES (:shopId, :productId, :minQuantity, :unitPrice)',
          { shopId, productId, minQuantity: t.minQuantity, unitPrice: t.unitPrice }
        );
      }
    });
  },
};
