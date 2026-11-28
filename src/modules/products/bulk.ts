import { Request, Response } from 'express';
import { z } from 'zod';
import { pool, RowDataPacket } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { toUnits } from '../../utils/decimal';
import { parseCsv, toCsv } from '../../utils/csv';
import { Ctx, requireContext } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { categoriesRepository } from '../categories/repository';
import { createProductSchema, updateProductSchema } from './validation';
import { productsService } from './service';

/**
 * Products to and from a spreadsheet (CSV). Export writes every product; import adds new products and updates
 * existing ones matched by product code. Import is always checked first (a preview, nothing saved), and is only
 * saved when every row is fine, so a half-imported file never happens because of a bad row.
 */

export const COLUMNS = [
  { key: 'product_code', label: 'product_code', help: 'Your code for the product. Must be unique in your shop. Existing code = update.' },
  { key: 'name', label: 'name', help: 'Name in English (required)' },
  { key: 'size', label: 'size', help: 'Size or pack, e.g. 100 g, 1 kg, Pack of 4 (optional)' },
  { key: 'size_of', label: 'size_of', help: 'For another size of a product: that product’s product_code (optional). Its name and category are used.' },
  { key: 'name_marathi', label: 'name_marathi', help: 'नाव मराठीत (optional)' },
  { key: 'name_hindi', label: 'name_hindi', help: 'हिंदी में नाम (optional)' },
  { key: 'other_words', label: 'other_words', help: 'Other words customers use, separated by commas (optional)' },
  { key: 'category', label: 'category', help: 'Category name; created if it does not exist (optional)' },
  { key: 'unit', label: 'unit', help: 'KG, GRAM, LITER, ML or PIECE. Cannot change for an existing product.' },
  { key: 'mrp', label: 'mrp', help: 'MRP printed on the pack (optional; leave empty for loose goods)' },
  { key: 'purchase_price', label: 'purchase_price', help: 'What you pay per unit (required for new products)' },
  { key: 'selling_price', label: 'selling_price', help: 'Your price per unit; not more than the MRP' },
  { key: 'min_stock', label: 'min_stock', help: 'Low-stock warning level (optional, default 0)' },
  { key: 'opening_stock', label: 'opening_stock', help: 'New products only; ignored for existing ones (use Inventory for stock)' },
  { key: 'status', label: 'status', help: 'ACTIVE or INACTIVE (optional, default ACTIVE)' },
] as const;
type Key = (typeof COLUMNS)[number]['key'];

const MAX_ROWS = 2000;
const ALIASES: Record<string, Key> = {
  code: 'product_code', product_code: 'product_code', sku: 'product_code',
  name: 'name', name_english: 'name', product_name: 'name',
  name_marathi: 'name_marathi', marathi: 'name_marathi', name_mr: 'name_marathi',
  name_hindi: 'name_hindi', hindi: 'name_hindi', name_hi: 'name_hindi',
  other_words: 'other_words', keywords: 'other_words', search_words: 'other_words',
  category: 'category', unit: 'unit', mrp: 'mrp',
  purchase_price: 'purchase_price', cost: 'purchase_price', cost_price: 'purchase_price',
  selling_price: 'selling_price', price: 'selling_price', sale_price: 'selling_price',
  min_stock: 'min_stock', min_stock_threshold: 'min_stock', minimum_stock: 'min_stock',
  opening_stock: 'opening_stock', stock: 'opening_stock', current_stock: 'current_stock' as Key,
  status: 'status',
  size: 'size', size_label: 'size', pack: 'size', size_of: 'size_of', size_of_code: 'size_of', main_product_code: 'size_of',
};
const norm = (h: string) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
/** "₹1,250.00" → "1250.00"; empty stays empty. */
const cleanNumber = (v: string) => v.replace(/[₹,\s]|rs\.?/gi, '');

export interface ImportRowResult {
  line: number;
  productCode: string;
  name: string;
  action: 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'ERROR';
  changes: string[];
  errors: string[];
  warnings: string[];
}

interface Planned {
  result: ImportRowResult;
  categoryName: string | null;
  create?: z.infer<typeof createProductSchema>;
  sizeOfCode?: string; // a size of this product code (looked up when applying, after new main products exist)
  update?: { id: number; input: z.infer<typeof updateProductSchema> };
}

const zodMessages = (e: z.ZodError) => e.issues.map((i) => `${String(i.path[0] ?? '')}: ${i.message}`.replace(/^: /, ''));
const FIELD_LABEL: Record<string, string> = {
  productCode: 'product_code', name: 'name', nameHi: 'name_hindi', nameMr: 'name_marathi', keywords: 'other_words', unit: 'unit',
  sizeLabel: 'size', mrp: 'mrp', purchasePrice: 'purchase_price', sellingPrice: 'selling_price', minStockThreshold: 'min_stock', openingStock: 'opening_stock', status: 'status',
};
const relabel = (msgs: string[]) => msgs.map((m) => m.replace(/^(\w+):/, (_, f) => `${FIELD_LABEL[f] ?? f}:`));

async function plan(ctx: Ctx, csv: string): Promise<{ planned: Planned[]; newCategories: string[]; headerErrors: string[] }> {
  const rows = parseCsv(csv);
  if (rows.length === 0) throw new AppError(400, 'The file is empty', 'EMPTY_FILE');
  const header = rows[0].map((h) => ALIASES[norm(h)] ?? null);
  const headerErrors: string[] = [];
  for (const need of ['product_code', 'name', 'unit', 'selling_price'] as Key[]) {
    if (!header.includes(need)) headerErrors.push(`Missing column "${need}". Download the template to see the columns.`);
  }
  if (rows.length - 1 > MAX_ROWS) headerErrors.push(`At most ${MAX_ROWS} products per file (this one has ${rows.length - 1}). Split it into smaller files.`);
  if (headerErrors.length) return { planned: [], newCategories: [], headerErrors };

  const [existingRows] = await pool.query<RowDataPacket[]>(
    `SELECT p.id, p.product_code, p.name, p.name_hi, p.name_mr, p.keywords, p.unit, p.mrp, p.purchase_price, p.selling_price,
            p.min_stock_threshold, p.status, c.name AS category_name, p.size_label, p.size_of, sm.product_code AS size_of_code
     FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN products sm ON sm.id = p.size_of
     WHERE p.shop_id = :shopId AND p.deleted_at IS NULL`,
    { shopId: ctx.shopId }
  );
  const existing = new Map(existingRows.map((r) => [String(r.product_code).toLowerCase(), r]));
  const categories = new Map((await categoriesRepository.list(ctx.shopId)).map((c) => [c.name.toLowerCase(), c.name]));
  const newCategories = new Map<string, string>();
  const seenCodes = new Map<string, number>();
  // Sizes in the file: each main product's own size (from the file, or already saved) so sizes can be told apart.
  const fileRows = rows.slice(1);
  const col = (k: Key) => header.indexOf(k);
  const fileSize = new Map<string, string>();
  const fileSizeOf = new Map<string, string>();
  for (const cells of fileRows) {
    const c = (cells[col('product_code')] ?? '').trim().toLowerCase();
    if (!c) continue;
    if (col('size') !== -1 && (cells[col('size')] ?? '').trim()) fileSize.set(c, (cells[col('size')] ?? '').trim());
    if (col('size_of') !== -1 && (cells[col('size_of')] ?? '').trim()) fileSizeOf.set(c, (cells[col('size_of')] ?? '').trim());
  }

  const planned: Planned[] = rows.slice(1).map((cells, i) => {
    const line = i + 2; // line 1 is the header
    const get = (k: Key) => {
      const idx = header.indexOf(k);
      return idx === -1 ? '' : (cells[idx] ?? '').trim();
    };
    const code = get('product_code');
    const result: ImportRowResult = { line, productCode: code, name: get('name'), action: 'ERROR', changes: [], errors: [], warnings: [] };
    const categoryName = get('category') || null;

    if (code) {
      const dup = seenCodes.get(code.toLowerCase());
      if (dup) result.errors.push(`The same product_code is also on line ${dup}`);
      else seenCodes.set(code.toLowerCase(), line);
    }
    if (categoryName && !categories.has(categoryName.toLowerCase())) newCategories.set(categoryName.toLowerCase(), categoryName);

    const unitRaw = get('unit').toUpperCase().replace(/^KGS?$/, 'KG').replace(/^LITRES?$|^LTR?S?$/, 'LITER').replace(/^PCS?$|^PIECES$|^NOS?$/, 'PIECE').replace(/^GMS?$|^GRAMS$|^G$/, 'GRAM');
    const mrp = cleanNumber(get('mrp'));
    const purchase = cleanNumber(get('purchase_price'));
    const selling = cleanNumber(get('selling_price'));
    const minStock = cleanNumber(get('min_stock'));
    const status = get('status').toUpperCase();
    const prev = code ? existing.get(code.toLowerCase()) : undefined;
    const size = get('size');
    const sizeOf = get('size_of');

    // "size_of": another size of a product in your shop or earlier in this file.
    if (sizeOf && !prev) {
      const key = sizeOf.toLowerCase();
      const mainSaved = existing.get(key);
      const inFile = seenCodes.has(key) || fileSize.has(key) || fileRows.some((r) => (r[col('product_code')] ?? '').trim().toLowerCase() === key);
      if (!mainSaved && !inFile) result.errors.push(`size_of: no product with code ${sizeOf} in your shop or in this file`);
      else if (mainSaved?.size_of || fileSizeOf.has(key)) result.errors.push(`size_of: ${sizeOf} is itself a size; use its main product's code`);
      else if (!(mainSaved?.size_label || fileSize.get(key))) result.errors.push(`size_of: give ${sizeOf} its own size too (e.g. 100 g) so customers can tell them apart`);
      if (!size) result.errors.push('size: enter the size of this one, e.g. 200 g or Pack of 4');
      if (sizeOf.toLowerCase() === code.toLowerCase()) result.errors.push('size_of: a product can’t be a size of itself');
    }
    if (prev && sizeOf && sizeOf.toLowerCase() !== String(prev.size_of_code ?? '').toLowerCase()) {
      result.warnings.push('size_of is ignored for an existing product (add the size again as a new product to move it)');
    }

    if (!prev) {
      const parsed = createProductSchema.safeParse({
        productCode: code,
        sizeLabel: size || undefined,
        name: get('name') || (sizeOf ? sizeOf : ''),
        nameMr: get('name_marathi') || undefined,
        nameHi: get('name_hindi') || undefined,
        keywords: get('other_words') || undefined,
        unit: unitRaw,
        mrp: mrp || null,
        purchasePrice: purchase,
        sellingPrice: selling,
        minStockThreshold: minStock || '0',
        openingStock: cleanNumber(get('opening_stock')) || '0',
        status: status || 'ACTIVE',
      });
      if (!parsed.success) result.errors.push(...relabel(zodMessages(parsed.error)));
      else if (parsed.data.mrp && toUnits(parsed.data.sellingPrice, 2) > toUnits(parsed.data.mrp, 2)) result.errors.push('selling_price is more than the MRP');
      if (result.errors.length) return { result, categoryName };
      result.action = 'CREATE';
      return { result, categoryName, create: parsed.data!, sizeOfCode: sizeOf || undefined };
    }

    // Existing product: only the cells that are filled in change anything.
    if (unitRaw && unitRaw !== prev.unit) result.errors.push(`unit can't change for an existing product (it is ${prev.unit})`);
    if (get('opening_stock')) result.warnings.push('opening_stock is ignored for an existing product; use Inventory to change stock');
    const candidate: Record<string, unknown> = {};
    const setIf = (field: string, v: string | null | undefined) => {
      if (v !== undefined && v !== '') candidate[field] = v;
    };
    setIf('name', get('name'));
    setIf('sizeLabel', size);
    setIf('nameMr', get('name_marathi'));
    setIf('nameHi', get('name_hindi'));
    setIf('keywords', get('other_words'));
    setIf('mrp', mrp);
    setIf('purchasePrice', purchase);
    setIf('sellingPrice', selling);
    setIf('minStockThreshold', minStock);
    setIf('status', status);
    const parsed = updateProductSchema.safeParse(candidate);
    if (!parsed.success) result.errors.push(...relabel(zodMessages(parsed.error)));
    const input = parsed.success ? parsed.data : {};
    const effMrp = input.mrp ?? prev.mrp;
    const effSelling = input.sellingPrice ?? prev.selling_price;
    if (effMrp && effSelling && /^\d+(\.\d{1,2})?$/.test(effSelling) && toUnits(effSelling, 2) > toUnits(effMrp, 2)) result.errors.push('selling_price is more than the MRP');
    if (result.errors.length) return { result, categoryName };

    // Work out what really changes, so re-importing the same file says "unchanged".
    const same = (a: unknown, b: unknown, scale?: 2 | 3) =>
      scale && a !== null && b !== null && a !== undefined && b !== undefined ? toUnits(String(a), scale) === toUnits(String(b), scale) : (a ?? null) === (b ?? null);
    const diff: Record<string, unknown> = {};
    const cmp: [keyof typeof input, unknown, (2 | 3)?][] = [
      ['name', prev.name], ['sizeLabel', prev.size_label], ['nameMr', prev.name_mr], ['nameHi', prev.name_hi], ['keywords', prev.keywords],
      ['mrp', prev.mrp, 2], ['purchasePrice', prev.purchase_price, 2], ['sellingPrice', prev.selling_price, 2],
      ['minStockThreshold', prev.min_stock_threshold, 3], ['status', prev.status],
    ];
    for (const [k, old, scale] of cmp) if (input[k] !== undefined && !same(input[k], old, scale)) diff[k] = input[k];
    if (categoryName && categoryName.toLowerCase() !== String(prev.category_name ?? '').toLowerCase()) result.changes.push('category');
    result.changes.push(...Object.keys(diff).map((k) => FIELD_LABEL[k] ?? k));
    result.action = result.changes.length ? 'UPDATE' : 'UNCHANGED';
    return { result, categoryName, update: { id: prev.id, input: diff as z.infer<typeof updateProductSchema> } };
  });

  return { planned, newCategories: [...newCategories.values()], headerErrors };
}

export const productsBulkService = {
  async importCsv(ctx: Ctx, csv: string, apply: boolean) {
    const { planned, newCategories, headerErrors } = await plan(ctx, csv);
    const rows = planned.map((p) => p.result);
    const summary = {
      rows: rows.length,
      create: rows.filter((r) => r.action === 'CREATE').length,
      update: rows.filter((r) => r.action === 'UPDATE').length,
      unchanged: rows.filter((r) => r.action === 'UNCHANGED').length,
      errors: rows.filter((r) => r.action === 'ERROR').length,
      newCategories,
    };
    const ok = headerErrors.length === 0 && summary.errors === 0;
    if (!apply || !ok) return { applied: false, ok, headerErrors, summary, rows };

    // Everything checked: create the missing categories, then each product through the normal rules (audit included).
    const categoryIds = new Map((await categoriesRepository.list(ctx.shopId)).map((c) => [c.name.toLowerCase(), c.id]));
    for (const name of newCategories) categoryIds.set(name.toLowerCase(), await categoriesRepository.insert(ctx.shopId, name));
    const catId = (n: string | null) => (n ? categoryIds.get(n.toLowerCase()) ?? null : undefined);

    // Main products first, so their sizes can point at them.
    const ordered = [...planned.filter((p) => !p.sizeOfCode), ...planned.filter((p) => p.sizeOfCode)];
    for (const p of ordered) {
      if (p.create && p.sizeOfCode) {
        const [[main]] = (await pool.query('SELECT id FROM products WHERE shop_id = :shopId AND lower(product_code) = lower(:code) AND deleted_at IS NULL', {
          shopId: ctx.shopId,
          code: p.sizeOfCode,
        })) as unknown as [{ id: number }[]];
        await productsService.create(ctx, { ...p.create, sizeOf: main.id });
      } else if (p.create) await productsService.create(ctx, { ...p.create, categoryId: catId(p.categoryName) ?? null });
      else if (p.update && p.result.action === 'UPDATE') {
        const categoryId = catId(p.categoryName);
        await productsService.update(ctx, p.update.id, { ...p.update.input, ...(categoryId !== undefined && p.result.changes.includes('category') ? { categoryId } : {}) });
      }
    }
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'PRODUCTS_IMPORTED', entityType: 'PRODUCT', entityId: null, newValues: summary });
    return { applied: true, ok, headerErrors, summary, rows };
  },

  async exportCsv(ctx: Ctx, template: boolean) {
    const head = [...COLUMNS.map((c) => c.label), 'current_stock'];
    if (template) {
      return toCsv([
        COLUMNS.map((c) => c.label),
        ['SUGAR-1KG', 'Sugar', '', '', 'साखर', 'चीनी', 'cheeni, sakhar, शक्कर', 'Grocery', 'KG', '', '40.00', '46.00', '10', '50', 'ACTIVE'],
        ['LUX-100', 'Lux Soap', '100 g', '', 'लक्स साबण', 'लक्स साबुन', 'soap, साबण', 'Personal Care', 'PIECE', '35.00', '28.00', '33.00', '5', '24', 'ACTIVE'],
        ['LUX-200', '', '200 g', 'LUX-100', '', '', '', '', 'PIECE', '65.00', '54.00', '62.00', '3', '12', 'ACTIVE'],
        ['LUX-4PK', '', 'Pack of 4', 'LUX-100', '', '', '', '', 'PIECE', '135.00', '110.00', '125.00', '2', '6', 'ACTIVE'],
      ]);
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.product_code, p.name, p.size_label, sm.product_code AS size_of_code, p.name_mr, p.name_hi, p.keywords, c.name AS category, p.unit, p.mrp, p.purchase_price,
              p.selling_price, p.min_stock_threshold, p.status, i.current_stock
       FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN inventory i ON i.product_id = p.id AND i.shop_id = p.shop_id
       LEFT JOIN products sm ON sm.id = p.size_of
       WHERE p.shop_id = :shopId AND p.deleted_at IS NULL ORDER BY c.name, p.name, COALESCE(p.size_of, p.id), p.size_of IS NOT NULL, p.id`,
      { shopId: ctx.shopId }
    );
    return toCsv([
      head,
      ...rows.map((r) => [
        r.product_code, r.name, r.size_label, r.size_of_code, r.name_mr, r.name_hi, r.keywords, r.category, r.unit, r.mrp, r.purchase_price, r.selling_price,
        r.min_stock_threshold, '', r.status, r.current_stock ?? '0.000',
      ]),
    ]);
  },
};

const importBody = z.object({ csv: z.string().min(1, 'The file is empty').max(1_000_000, 'The file is too big (1 MB at most)'), apply: z.boolean().default(false) });

export const productsBulkController = {
  async importCsv(req: Request, res: Response) {
    const { csv, apply } = importBody.parse(req.body);
    res.json(await productsBulkService.importCsv(requireContext(req), csv, apply));
  },
  async exportCsv(req: Request, res: Response) {
    const template = req.query.template === '1';
    const csv = await productsBulkService.exportCsv(requireContext(req), template);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${template ? 'products-template' : `products-${new Date().toISOString().slice(0, 10)}`}.csv"`);
    res.send(csv);
  },
};
