import { pool, RowDataPacket, ResultSetHeader, withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { ListMasterQuery, MasterItemInput, MasterItemUpdate } from './validation';

/**
 * The master product list: product details shared by every shop (names in three languages, size, brand,
 * category, unit, search words). Never prices or stock — each shop adds those to its own product.
 *
 * Who sees what:
 *   - APPROVED items: every shop.
 *   - A shop's own suggestion (PENDING, or REJECTED with the reason): that shop only, until the admin approves it.
 *   - The platform admin: everything, and reviews suggestions.
 * Names follow the master item: when it changes, every shop product linked to it changes too.
 */

export interface MasterRow extends RowDataPacket {
  id: number;
  size_of: number | null;
  size_label: string | null;
  name: string;
  name_hi: string | null;
  name_mr: string | null;
  brand: string | null;
  category_name: string | null;
  unit: string;
  keywords: string | null;
  description: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reject_reason: string | null;
  created_by_shop_id: number | null;
  created_at: Date;
}

const SELECT = `SELECT m.id, m.size_of, m.size_label, m.name, m.name_hi, m.name_mr, m.brand, m.category_name, m.unit, m.keywords,
  m.description, m.status, m.reject_reason, m.created_by_shop_id, m.created_at FROM master_products m`;

/** Shared details a size takes from its main item. */
const SHARED = ['name', 'name_hi', 'name_mr', 'brand', 'category_name', 'keywords', 'description'] as const;
const COLS: Record<keyof MasterItemInput, string> = {
  name: 'name', nameHi: 'name_hi', nameMr: 'name_mr', brand: 'brand', categoryName: 'category_name', unit: 'unit',
  sizeLabel: 'size_label', sizeOf: 'size_of', keywords: 'keywords', description: 'description',
};

export function toMaster(r: MasterRow, extra: Record<string, unknown> = {}) {
  return {
    id: r.id,
    sizeOf: r.size_of,
    sizeLabel: r.size_label,
    name: r.name,
    nameHi: r.name_hi,
    nameMr: r.name_mr,
    brand: r.brand,
    categoryName: r.category_name,
    unit: r.unit,
    keywords: r.keywords,
    description: r.description,
    status: r.status,
    rejectReason: r.reject_reason,
    ...extra,
  };
}

async function find(id: number): Promise<MasterRow | null> {
  const [rows] = await pool.query<MasterRow[]>(`${SELECT} WHERE m.id = :id`, { id });
  return rows[0] ?? null;
}

/** A master item this shop may use: approved, or its own suggestion. */
export async function findVisibleToShop(shopId: number, id: number): Promise<MasterRow | null> {
  const m = await find(id);
  return m && (m.status === 'APPROVED' || m.created_by_shop_id === shopId) ? m : null;
}

/** "Tata Salt" "1 kg" already approved? */
async function approvedTwin(name: string, sizeLabel: string | null, exceptId = 0): Promise<MasterRow | null> {
  const [rows] = await pool.query<MasterRow[]>(
    `${SELECT} WHERE m.status = 'APPROVED' AND lower(m.name) = lower(:name) AND lower(COALESCE(m.size_label, '')) = lower(:size) AND m.id <> :exceptId`,
    { name, size: sizeLabel ?? '', exceptId }
  );
  return rows[0] ?? null;
}

function searchWhere(q: string | undefined, params: Record<string, unknown>): string[] {
  const where: string[] = [];
  (q ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .slice(0, 6)
    .forEach((w, i) => {
      where.push(`(m.name ILIKE :q${i} OR m.name_hi ILIKE :q${i} OR m.name_mr ILIKE :q${i} OR m.keywords ILIKE :q${i} OR m.brand ILIKE :q${i} OR m.size_label ILIKE :q${i})`);
      params[`q${i}`] = `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    });
  return where;
}

/** Every shop product linked to this item (and, for a main item, its sizes) takes the master details again. */
async function syncToShops(masterId: number): Promise<void> {
  // Sizes share the main item's names, brand, category and search words.
  await pool.query(
    `UPDATE master_products c SET name = m.name, name_hi = m.name_hi, name_mr = m.name_mr, brand = m.brand,
       category_name = m.category_name, keywords = m.keywords, description = m.description
     FROM master_products m WHERE m.id = :masterId AND c.size_of = m.id`,
    { masterId }
  );
  await pool.query(
    `UPDATE products p SET name = m.name, name_hi = m.name_hi, name_mr = m.name_mr, keywords = m.keywords,
       description = m.description, size_label = m.size_label
     FROM master_products m
     WHERE p.master_product_id = m.id AND (m.id = :masterId OR m.size_of = :masterId)`,
    { masterId }
  );
}

/** A size: takes the main item's shared details; the main must be usable and have its own size. */
async function prepareSize(input: MasterItemInput, main: MasterRow | null): Promise<MasterItemInput> {
  if (!main) throw new AppError(404, 'The item you are adding a size to was not found', 'MASTER_NOT_FOUND');
  if (main.size_of !== null) throw new AppError(400, `${main.name} is itself a size; add the size to its main item`, 'SIZE_OF_SIZE');
  if (!input.sizeLabel) throw new AppError(400, 'Enter the size, e.g. 200 g or Pack of 4', 'SIZE_REQUIRED');
  if (!main.size_label) throw new AppError(400, `First give ${main.name} its own size (e.g. 100 g), so the sizes can be told apart`, 'MAIN_NEEDS_SIZE');
  return {
    ...input,
    name: main.name,
    nameHi: main.name_hi,
    nameMr: main.name_mr,
    brand: main.brand,
    categoryName: main.category_name,
    keywords: main.keywords,
    description: main.description,
  };
}

async function insert(input: MasterItemInput, status: 'PENDING' | 'APPROVED', shopId: number | null, userId: number): Promise<number> {
  const [res] = await pool.query<ResultSetHeader>(
    `INSERT INTO master_products (size_of, size_label, name, name_hi, name_mr, brand, category_name, unit, keywords, description, status,
       created_by_shop_id, created_by_user_id, reviewed_by, reviewed_at)
     VALUES (:sizeOf, :sizeLabel, :name, :nameHi, :nameMr, :brand, :categoryName, :unit, :keywords, :description, :status,
       :shopId, :userId, :reviewedBy, CASE WHEN :status = 'APPROVED' THEN now() END)`,
    {
      sizeOf: input.sizeOf ?? null,
      sizeLabel: input.sizeLabel ?? null,
      name: input.name,
      nameHi: input.nameHi ?? null,
      nameMr: input.nameMr ?? null,
      brand: input.brand ?? null,
      categoryName: input.categoryName ?? null,
      unit: input.unit,
      keywords: input.keywords ?? null,
      description: input.description ?? null,
      status,
      shopId,
      userId,
      reviewedBy: status === 'APPROVED' ? userId : null,
    }
  );
  return res.insertId;
}

async function applyUpdate(row: MasterRow, input: MasterItemUpdate, extraSet: string[] = []): Promise<void> {
  const patch = { ...input };
  if (row.size_of !== null) for (const k of ['name', 'nameHi', 'nameMr', 'brand', 'categoryName', 'keywords', 'description'] as const) delete patch[k];
  delete patch.sizeOf; // moving an item under another one isn't supported (merge instead)
  if (patch.unit && patch.unit !== row.unit) {
    const [[used]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM products WHERE master_product_id = :id AND deleted_at IS NULL', { id: row.id });
    if (used.n > 0) throw new AppError(409, 'Shops already stock this item, so its unit can’t change. Add a new item instead.', 'UNIT_IN_USE');
  }
  const sets: string[] = [...extraSet];
  const params: Record<string, unknown> = { id: row.id };
  for (const [k, v] of Object.entries(patch) as [keyof MasterItemInput, unknown][]) {
    if (v === undefined) continue;
    sets.push(`${COLS[k]} = :${k}`);
    params[k] = v;
  }
  if (sets.length === 0) return;
  await pool.query(`UPDATE master_products SET ${sets.join(', ')} WHERE id = :id`, params);
  await syncToShops(row.id);
}

export const masterService = {
  /** Shop team: approved items plus this shop's own suggestions, and whether the shop already sells each one. */
  async listForShop(shopId: number, query: ListMasterQuery) {
    const params: Record<string, unknown> = { shopId };
    const where = [`(m.status = 'APPROVED' OR m.created_by_shop_id = :shopId)`, ...searchWhere(query.q, params)];
    if (query.category) {
      where.push('m.category_name ILIKE :category');
      params.category = query.category;
    }
    if (query.status) {
      where.push('m.status = :status');
      params.status = query.status;
    }
    const w = where.join(' AND ');
    const [[count]] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM master_products m WHERE ${w}`, params);
    const [rows] = await pool.query<(MasterRow & { my_product_id: number | null })[]>(
      `SELECT m.*, sp.id AS my_product_id FROM (${SELECT} WHERE ${w}) m
       LEFT JOIN products sp ON sp.master_product_id = m.id AND sp.shop_id = :shopId AND sp.deleted_at IS NULL
       ORDER BY lower(m.name), COALESCE(m.size_of, m.id), m.size_of IS NOT NULL, m.id LIMIT :limit OFFSET :offset`,
      { ...params, limit: query.limit, offset: (query.page - 1) * query.limit }
    );
    const [cats] = await pool.query<RowDataPacket[]>(
      `SELECT DISTINCT category_name FROM master_products m WHERE (m.status = 'APPROVED' OR m.created_by_shop_id = :shopId) AND category_name IS NOT NULL ORDER BY 1`,
      { shopId }
    );
    return {
      data: rows.map((r) => toMaster(r, { mine: r.created_by_shop_id === shopId, myProductId: r.my_product_id })),
      categories: cats.map((c) => c.category_name as string),
      page: query.page,
      limit: query.limit,
      total: count.n as number,
      totalPages: Math.ceil((count.n as number) / query.limit),
    };
  },

  /** Shop team: suggest an item. The shop can use it at once; other shops see it after the admin approves it. */
  async suggest(shopId: number, userId: number, input: MasterItemInput) {
    if (input.sizeOf) input = await prepareSize(input, await findVisibleToShop(shopId, input.sizeOf));
    const twin = await approvedTwin(input.name, input.sizeLabel ?? null);
    if (twin) {
      throw new AppError(409, `${twin.name}${twin.size_label ? ` ${twin.size_label}` : ''} is already in the master list — pick it from there`, 'MASTER_EXISTS', { existingId: twin.id });
    }
    const [[mine]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM master_products WHERE created_by_shop_id = :shopId AND status <> 'APPROVED'
         AND lower(name) = lower(:name) AND lower(COALESCE(size_label, '')) = lower(:size)`,
      { shopId, name: input.name, size: input.sizeLabel ?? '' }
    );
    if (mine.n > 0) throw new AppError(409, 'You have already suggested this item; it is waiting for approval', 'ALREADY_SUGGESTED');
    const id = await insert(input, 'PENDING', shopId, userId);
    return toMaster((await find(id))!, { mine: true, myProductId: null });
  },

  /** Shop team: fix its own suggestion while it isn't approved (a rejected one goes back for review). */
  async updateOwn(shopId: number, id: number, input: MasterItemUpdate) {
    const row = await find(id);
    if (!row || row.created_by_shop_id !== shopId) throw new AppError(404, 'Item not found', 'MASTER_NOT_FOUND');
    if (row.status === 'APPROVED') throw new AppError(409, 'This item is approved; only the platform admin can change it now', 'MASTER_APPROVED');
    await applyUpdate(row, input, row.status === 'REJECTED' ? ["status = 'PENDING'", 'reject_reason = NULL'] : []);
    return toMaster((await find(id))!, { mine: true });
  },

  // ───────── Platform admin ─────────

  async adminList(query: ListMasterQuery) {
    const params: Record<string, unknown> = {};
    const where = ['TRUE', ...searchWhere(query.q, params)];
    if (query.status) {
      where.push('m.status = :status');
      params.status = query.status;
    }
    if (query.category) {
      where.push('m.category_name ILIKE :category');
      params.category = query.category;
    }
    const w = where.join(' AND ');
    const [[count]] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM master_products m WHERE ${w}`, params);
    const [rows] = await pool.query<(MasterRow & { shop_name: string | null; used_by: number })[]>(
      `SELECT m.*, s.name AS shop_name,
         (SELECT COUNT(DISTINCT p.shop_id) FROM products p WHERE p.master_product_id = m.id AND p.deleted_at IS NULL) AS used_by
       FROM (${SELECT} WHERE ${w}) m LEFT JOIN shops s ON s.id = m.created_by_shop_id
       ORDER BY ${query.status === 'PENDING' ? 'm.created_at,' : ''} lower(m.name), COALESCE(m.size_of, m.id), m.size_of IS NOT NULL, m.id
       LIMIT :limit OFFSET :offset`,
      { ...params, limit: query.limit, offset: (query.page - 1) * query.limit }
    );
    // For suggestions: approved items with the same name, so a duplicate can be merged instead of approved.
    const pendingNames = [...new Set(rows.filter((r) => r.status !== 'APPROVED').map((r) => r.name.toLowerCase()))];
    const [similar] = pendingNames.length
      ? await pool.query<MasterRow[]>(`${SELECT} WHERE m.status = 'APPROVED' AND lower(m.name) IN (:names) ORDER BY m.name, m.id`, { names: pendingNames })
      : [[] as MasterRow[]];
    const [[waiting]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM master_products WHERE status = 'PENDING'");
    return {
      data: rows.map((r) =>
        toMaster(r, {
          createdByShop: r.created_by_shop_id ? { id: r.created_by_shop_id, name: r.shop_name } : null,
          usedByShops: r.used_by,
          createdAt: r.created_at,
          similar: r.status === 'APPROVED' ? [] : similar.filter((s) => s.name.toLowerCase() === r.name.toLowerCase()).map((s) => toMaster(s)),
        })
      ),
      waitingForApproval: waiting.n as number,
      page: query.page,
      limit: query.limit,
      total: count.n as number,
      totalPages: Math.ceil((count.n as number) / query.limit),
    };
  },

  /** Admin: add an item straight to the list (approved). */
  async adminCreate(userId: number, input: MasterItemInput) {
    if (input.sizeOf) input = await prepareSize(input, await find(input.sizeOf));
    const twin = await approvedTwin(input.name, input.sizeLabel ?? null);
    if (twin) throw new AppError(409, `${twin.name}${twin.size_label ? ` ${twin.size_label}` : ''} is already in the list`, 'MASTER_EXISTS', { existingId: twin.id });
    const id = await insert(input, 'APPROVED', null, userId);
    return toMaster((await find(id))!);
  },

  /** Admin: change any item; shops using it get the new names straight away. */
  async adminUpdate(id: number, input: MasterItemUpdate) {
    const row = await find(id);
    if (!row) throw new AppError(404, 'Item not found', 'MASTER_NOT_FOUND');
    if (row.status === 'APPROVED') {
      const twin = await approvedTwin(input.name ?? row.name, input.sizeLabel !== undefined ? input.sizeLabel : row.size_label, id);
      if (twin) throw new AppError(409, 'Another approved item already has this name and size', 'MASTER_EXISTS', { existingId: twin.id });
    }
    await applyUpdate(row, input);
    return toMaster((await find(id))!);
  },

  async approve(adminId: number, id: number) {
    const row = await find(id);
    if (!row) throw new AppError(404, 'Item not found', 'MASTER_NOT_FOUND');
    if (row.status === 'APPROVED') return toMaster(row);
    if (row.size_of) {
      const main = await find(row.size_of);
      if (main && main.status !== 'APPROVED') throw new AppError(409, `Approve ${main.name} first; this is one of its sizes`, 'MAIN_NOT_APPROVED');
    }
    const twin = await approvedTwin(row.name, row.size_label);
    if (twin) {
      throw new AppError(409, `${twin.name}${twin.size_label ? ` ${twin.size_label}` : ''} is already approved — merge this suggestion into it instead`, 'MASTER_EXISTS', { existingId: twin.id });
    }
    await pool.query("UPDATE master_products SET status = 'APPROVED', reject_reason = NULL, reviewed_by = :adminId, reviewed_at = now() WHERE id = :id", { id, adminId });
    return toMaster((await find(id))!);
  },

  async reject(adminId: number, id: number, reason: string) {
    const row = await find(id);
    if (!row) throw new AppError(404, 'Item not found', 'MASTER_NOT_FOUND');
    if (row.status === 'APPROVED') throw new AppError(409, 'An approved item can’t be rejected; edit it, or merge it into another one', 'MASTER_APPROVED');
    await pool.query("UPDATE master_products SET status = 'REJECTED', reject_reason = :reason, reviewed_by = :adminId, reviewed_at = now() WHERE id = :id", { id, reason, adminId });
    return toMaster((await find(id))!);
  },

  /**
   * Admin: a suggestion is a duplicate of an approved item. Shops that used the suggestion are moved to the approved
   * item (and take its names); a shop that already had the approved item keeps its product, just unlinked.
   */
  async merge(id: number, intoId: number) {
    const [row, into] = [await find(id), await find(intoId)];
    if (!row || !into) throw new AppError(404, 'Item not found', 'MASTER_NOT_FOUND');
    if (id === intoId) throw new AppError(400, 'Pick a different item to merge into', 'SAME_ITEM');
    if (into.status !== 'APPROVED') throw new AppError(400, 'Merge into an approved item', 'MERGE_TARGET_NOT_APPROVED');
    if (row.status === 'APPROVED') throw new AppError(409, 'Only suggestions (not yet approved) can be merged away', 'MASTER_APPROVED');
    await withTransaction(async (conn) => {
      await conn.query(
        `UPDATE products p SET master_product_id = NULL
         WHERE p.master_product_id = :id AND EXISTS (SELECT 1 FROM products q WHERE q.shop_id = p.shop_id AND q.master_product_id = :intoId AND q.deleted_at IS NULL)`,
        { id, intoId }
      );
      await conn.query('UPDATE products SET master_product_id = :intoId WHERE master_product_id = :id', { id, intoId });
      await conn.query('UPDATE master_products SET size_of = :intoId WHERE size_of = :id', { id, intoId });
      await conn.query('DELETE FROM master_products WHERE id = :id', { id });
    });
    await syncToShops(intoId);
    return toMaster((await find(intoId))!);
  },

  async adminRemove(id: number) {
    const row = await find(id);
    if (!row) throw new AppError(404, 'Item not found', 'MASTER_NOT_FOUND');
    const [[used]] = await pool.query<RowDataPacket[]>(
      'SELECT (SELECT COUNT(*) FROM products WHERE master_product_id = :id) + (SELECT COUNT(*) FROM master_products WHERE size_of = :id) AS n',
      { id }
    );
    if (used.n > 0) throw new AppError(409, 'Shops use this item (or it has sizes). Edit it, or merge a duplicate into it, instead of removing it.', 'IN_USE');
    await pool.query('DELETE FROM master_products WHERE id = :id', { id });
  },

  find,
};

export { SHARED };
