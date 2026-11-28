import { Request, Response } from 'express';
import { pool, RowDataPacket } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { requireContext } from '../../utils/params';
import { findVisibleToShop, MasterRow } from '../master/service';
import { addFromMasterSchema, AddFromMasterInput } from '../master/validation';
import { productsService } from './service';

/** "Tata Salt" + "1 kg" → "TATA-SALT-1-KG", made unique in the shop with -2, -3… */
async function freeCode(shopId: number, m: MasterRow, taken: Set<string>): Promise<string> {
  const base = `${m.name} ${m.size_label ?? ''}`.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || `ITEM-${m.id}`;
  for (let n = 1; n < 1000; n++) {
    const code = n === 1 ? base : `${base}-${n}`;
    if (taken.has(code.toLowerCase())) continue;
    const [[hit]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM products WHERE shop_id = :shopId AND lower(product_code) = lower(:code) AND deleted_at IS NULL', { shopId, code });
    if (hit.n === 0) return code;
  }
  return `M${m.id}-${Date.now()}`;
}

/** The shop's category for a master item's category name; created the first time it's needed. */
async function categoryFor(shopId: number, name: string | null): Promise<number | null> {
  if (!name) return null;
  const [found] = await pool.query<RowDataPacket[]>('SELECT id FROM categories WHERE shop_id = :shopId AND lower(name) = lower(:name)', { shopId, name });
  if (found[0]) return found[0].id as number;
  const [[created]] = await pool.query<RowDataPacket[]>(
    'INSERT INTO categories (shop_id, name) VALUES (:shopId, :name) ON CONFLICT DO NOTHING RETURNING id',
    { shopId, name }
  );
  if (created) return created.id as number;
  const [again] = await pool.query<RowDataPacket[]>('SELECT id FROM categories WHERE shop_id = :shopId AND lower(name) = lower(:name)', { shopId, name });
  return (again[0]?.id as number) ?? null;
}

/**
 * Add master items to the shop with the shop's own MRP, prices and stock. Everything is checked first, so nothing is
 * added unless every row is right. A size whose main item the shop already sells (or adds now) goes under it.
 */
export async function addFromMaster(ctx: Ctx, input: AddFromMasterInput) {
  const problems: { masterProductId: number; message: string }[] = [];
  const masters = new Map<number, MasterRow>();
  for (const item of input.items) {
    const m = await findVisibleToShop(ctx.shopId, item.masterProductId);
    if (!m) problems.push({ masterProductId: item.masterProductId, message: 'Not found in the master list' });
    else if (m.status === 'REJECTED') problems.push({ masterProductId: m.id, message: `${m.name}: this suggestion was not approved (${m.reject_reason ?? 'no reason given'}). Fix it first.` });
    else masters.set(m.id, m);
    if (item.mrp && Number(item.sellingPrice) > Number(item.mrp)) {
      problems.push({ masterProductId: item.masterProductId, message: `${m?.name ?? 'Item'}: the selling price ₹${item.sellingPrice} is more than the MRP ₹${item.mrp}` });
    }
  }
  const [already] = await pool.query<RowDataPacket[]>(
    'SELECT master_product_id, name, size_label FROM products WHERE shop_id = :shopId AND master_product_id IN (:ids) AND deleted_at IS NULL',
    { shopId: ctx.shopId, ids: input.items.map((i) => i.masterProductId) }
  );
  for (const a of already) problems.push({ masterProductId: a.master_product_id, message: `${a.name}${a.size_label ? ` ${a.size_label}` : ''} is already in your shop` });
  if (problems.length) throw new AppError(400, problems.map((p) => p.message).join(' · '), 'CANNOT_ADD', { problems });

  // Main items before their sizes.
  const ordered = [...input.items].sort((a, b) => Number(masters.get(a.masterProductId)!.size_of !== null) - Number(masters.get(b.masterProductId)!.size_of !== null));
  const takenCodes = new Set(input.items.filter((i) => i.productCode).map((i) => i.productCode!.toLowerCase()));
  const created = [];
  for (const item of ordered) {
    const m = masters.get(item.masterProductId)!;
    // Under the shop's own product for the main item, if it has one (and it isn't itself a size).
    let sizeOf: number | undefined;
    if (m.size_of !== null) {
      const [main] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM products WHERE shop_id = :shopId AND master_product_id = :mainId AND size_of IS NULL AND deleted_at IS NULL',
        { shopId: ctx.shopId, mainId: m.size_of }
      );
      sizeOf = main[0]?.id as number | undefined;
    }
    const productCode = item.productCode ?? (await freeCode(ctx.shopId, m, takenCodes));
    takenCodes.add(productCode.toLowerCase());
    created.push(
      await productsService.create(ctx, {
        masterProductId: m.id,
        sizeOf,
        sizeLabel: m.size_label,
        productCode,
        name: m.name,
        nameHi: m.name_hi,
        nameMr: m.name_mr,
        keywords: m.keywords,
        description: m.description,
        categoryId: item.categoryId ?? (await categoryFor(ctx.shopId, m.category_name)),
        unit: m.unit as 'KG',
        mrp: item.mrp ?? null,
        purchasePrice: item.purchasePrice,
        sellingPrice: item.sellingPrice,
        openingStock: item.openingStock,
        minStockThreshold: item.minStockThreshold,
        status: 'ACTIVE',
        isAvailable: true,
      })
    );
  }
  return { data: created };
}

export const fromMasterController = {
  async add(req: Request, res: Response) {
    res.status(201).json(await addFromMaster(requireContext(req), addFromMasterSchema.parse(req.body)));
  },
};
