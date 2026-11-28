import { AppError } from '../../middleware/error.middleware';
import { pool } from '../../config/database';
import { money, percentOf, qty, subtractMoney, toUnits } from '../../utils/decimal';
import { clearWaitingPrice, oldStockLeft, startWaitingPriceNow } from './waitingPrice';
import { canSeeCosts } from '../shops/costAccess';
import { notifyMissingCost } from '../inventory/missingCosts';
import { bestDiscount } from '../pricing/engine';
import { loadPricingInputs, PricingInputs } from '../pricing/repository';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { productsRepository, ProductRow } from './repository';
import { CreateDiscountInput, CreateProductInput, ListProductsQuery, PriceTiersInput, UpdateProductInput } from './validation';

const notFound = () => new AppError(404, 'Product not found', 'PRODUCT_NOT_FOUND');

type Pricing = PricingInputs;

const tiersOut = (p: Pricing) => p.tiers.map((t) => ({ minQuantity: t.minQuantity, unitPrice: t.unitPrice }));

/** The shelf price for one unit: the selling price less the best discount that applies to whoever is looking. */
function shelfPrice(row: ProductRow, p: Pricing) {
  const { discountPerUnit, applied } = bestDiscount(row.selling_price, p.candidates);
  return {
    effectivePrice: subtractMoney(row.selling_price, discountPerUnit),
    discountAmount: discountPerUnit,
    appliedDiscount: applied ? { id: applied.id, source: applied.source, type: applied.discountType, value: applied.value } : null,
  };
}

function toStaffShape(row: ProductRow, p: Pricing) {
  const pricing = shelfPrice(row, p);
  const currentStock = row.current_stock ?? '0.000';
  // Profit on what you actually charge today (after any discount). Null for older products with no purchase price.
  const profitPerUnit = row.purchase_price === null ? null : subtractMoney(pricing.effectivePrice, row.purchase_price);
  return {
    id: row.id,
    categoryId: row.category_id,
    productCode: row.product_code,
    name: row.name,
    nameHi: row.name_hi,
    nameMr: row.name_mr,
    sizeLabel: row.size_label, // "100 g"; null = no size given
    sizeOf: row.size_of, // the main product's id when this is one of its sizes
    masterProductId: row.master_product_id, // picked from the master list (names can't be changed here)
    keywords: row.keywords,
    weighTolerancePercent: row.weigh_tolerance_percent, // null = the shop's default
    description: row.description,
    unit: row.unit,
    mrp: row.mrp,
    purchasePrice: row.purchase_price,
    sellingPrice: row.selling_price,
    ...pricing,
    priceTiers: tiersOut(p),
    profitPerUnit,
    marginPercent: profitPerUnit === null ? null : percentOf(profitPerUnit, pricing.effectivePrice),
    minStockThreshold: row.min_stock_threshold,
    currentStock,
    isLowStock: Number(currentStock) <= Number(row.min_stock_threshold),
    status: row.status,
    isAvailable: !!row.is_available,
  };
}

/**
 * What a CUSTOMER may see. Deliberately omits cost price, thresholds, product code and
 * internal status. Stock is shown as "how much is left", rounded down (whole pieces;
 * one decimal for KG/litre etc.), so a customer never sees 9.998 KG. Prices include this customer's own discounts (and nobody else's), so what they
 * see on the shelf is what they pay. (The one place a quantity surfaces is the checkout
 * error when an order asks for more than is available, "available X, requested Y".)
 */
function toCustomerShape(row: ProductRow, p: Pricing) {
  return {
    id: row.id,
    categoryId: row.category_id,
    name: row.name,
    sizeLabel: row.size_label,
    nameHi: row.name_hi,
    nameMr: row.name_mr,
    description: row.description,
    unit: row.unit,
    mrp: row.mrp,
    sellingPrice: row.selling_price,
    ...shelfPrice(row, p),
    priceTiers: tiersOut(p),
    inStock: Number(row.current_stock ?? '0') > 0,
    stockLeft: stockLeft(row.current_stock ?? '0', row.unit),
    fewLeft: Number(row.current_stock ?? '0') > 0 && Number(row.current_stock ?? '0') <= Number(row.min_stock_threshold),
  };
}

/** Rounded down so we never promise more than is there: 10.999 pieces → "10", 9.998 KG → "9.9". */
export function stockLeft(current: string, unit: string): string {
  const [whole, frac = ''] = current.split('.');
  if (unit === 'PIECE') return String(Number(whole));
  const tenth = frac.charAt(0) || '0';
  return tenth === '0' ? String(Number(whole)) : `${Number(whole)}.${tenth}`;
}

/** Staff who may not see costs get products without purchase price, profit or margin. */
const withoutCosts = <T extends Record<string, unknown>>(p: T) => ({ ...p, purchasePrice: null, profitPerUnit: null, marginPercent: null, costsHidden: true });

async function shapeAll(ctx: Ctx, rows: ProductRow[]) {
  const isCustomer = ctx.role === 'CUSTOMER';
  const costs = isCustomer ? false : await canSeeCosts(ctx);
  const pricingFor = await loadPricingInputs(ctx.shopId, rows.map((r) => r.id), isCustomer ? ctx.customerId ?? null : null);
  if (isCustomer) return rows.map((r) => toCustomerShape(r, pricingFor(r.id)));
  return Promise.all(
    rows.map(async (r) => {
      const full = toStaffShape(r, pricingFor(r.id));
      const shape = costs ? full : withoutCosts(full);
      if (r.next_selling_price === null && r.next_mrp === null) return { ...shape, waitingPrice: null };
      // A new price waiting for the older stock to sell out (staff only; customers just see today's price).
      return {
        ...shape,
        waitingPrice: {
          sellingPrice: r.next_selling_price,
          mrp: r.next_mrp,
          oldStockLeft: r.next_price_batch_id ? await oldStockLeft(ctx.shopId, r.id, r.next_price_batch_id) : '0.000',
        },
      };
    })
  );
}

/**
 * In India a packed product can't be sold above the MRP printed on it, so when a product has an MRP the selling
 * price and every quantity price must be at or below it. Loose goods (sugar from a sack) simply have no MRP.
 */
function assertWithinMrp(mrp: string | null | undefined, selling: string, tiers: { unitPrice: string }[] = []) {
  if (mrp === null || mrp === undefined) return;
  if (toUnits(mrp, 2) <= 0n) throw new AppError(400, 'MRP must be more than ₹0 (leave it empty for loose goods)', 'INVALID_MRP');
  if (toUnits(selling, 2) > toUnits(mrp, 2)) {
    throw new AppError(400, `The selling price ₹${money(selling)} is more than the MRP ₹${money(mrp)}. You can't charge more than the MRP printed on the pack.`, 'SELLING_ABOVE_MRP');
  }
  const over = tiers.find((t) => toUnits(t.unitPrice, 2) > toUnits(mrp, 2));
  if (over) throw new AppError(400, `A quantity price (₹${money(over.unitPrice)}) is more than the MRP ₹${money(mrp)}.`, 'SELLING_ABOVE_MRP');
}

/** Adding a size: checks the main product, and takes its shared details. */
async function asSizeOf(ctx: Ctx, input: CreateProductInput): Promise<CreateProductInput> {
  let main = await productsRepository.findByIdRaw(ctx.shopId, input.sizeOf!);
  if (!main) throw new AppError(404, 'The product you are adding a size to was not found', 'PRODUCT_NOT_FOUND');
  if (main.size_of !== null) main = (await productsRepository.findByIdRaw(ctx.shopId, main.size_of))!; // a size of a size → the main one
  if (!input.sizeLabel) throw new AppError(400, 'Enter the size, e.g. 200 g or Pack of 4', 'SIZE_REQUIRED');
  if (!main.size_label) {
    if (!input.mainSizeLabel) {
      throw new AppError(400, `First say what size ${main.name} itself is (e.g. 100 g), so customers can tell the sizes apart.`, 'MAIN_NEEDS_SIZE');
    }
    await assertSizeLabelFree(ctx.shopId, main, input.mainSizeLabel);
    await productsRepository.update(ctx.shopId, main.id, { sizeLabel: input.mainSizeLabel });
    main = (await productsRepository.findByIdRaw(ctx.shopId, main.id))!;
  }
  await assertSizeLabelFree(ctx.shopId, main, input.sizeLabel, true);
  const { mainSizeLabel: _ignored, ...rest } = input;
  return {
    ...rest,
    sizeOf: main.id,
    name: main.name,
    nameHi: main.name_hi,
    nameMr: main.name_mr,
    keywords: main.keywords,
    description: main.description,
    categoryId: main.category_id,
  };
}

/** Two sizes of one product can't have the same label ("100 g" twice). */
async function assertSizeLabelFree(shopId: number, row: ProductRow, label: string | null, adding = false) {
  const mainId = row.size_of ?? row.id;
  const sizes = await productsRepository.allSizesOf(shopId, mainId);
  if (label === null) {
    if (!adding && sizes.length > 1) throw new AppError(400, 'A product with several sizes needs a size on each one', 'SIZE_REQUIRED');
    return;
  }
  const clash = sizes.find((s) => (adding || s.id !== row.id) && s.size_label?.trim().toLowerCase() === label.trim().toLowerCase());
  if (clash) throw new AppError(409, `${row.name} already has a size “${clash.size_label}”`, 'SIZE_EXISTS');
}

/**
 * Customers: one entry per product. A product with several sizes is one entry, showing its first size in stock,
 * with `sizes` listing each size the customer can buy (own id, price, MRP, offer, stock).
 */
async function listForCustomer(ctx: Ctx, query: ListProductsQuery) {
  const { rows, total } = await productsRepository.list(
    ctx.shopId,
    { categoryId: query.categoryId, q: query.q, offersFirst: query.sort === 'offers', inStockFirst: true, customerId: ctx.customerId ?? null, asGroups: true },
    query.page,
    query.limit
  );
  const members = await productsRepository.visibleSizesOf(ctx.shopId, rows.map((r) => r.id));
  const shaped = (await shapeAll(ctx, members)) as ReturnType<typeof toCustomerShape>[];
  const byMain = new Map<number, ReturnType<typeof toCustomerShape>[]>();
  members.forEach((m, i) => {
    const key = m.size_of ?? m.id;
    byMain.set(key, [...(byMain.get(key) ?? []), shaped[i]]);
  });
  const data = rows.flatMap((main) => {
    const sizes = byMain.get(main.id) ?? [];
    if (sizes.length === 0) return [];
    if (sizes.length === 1) return [sizes[0]];
    const first = sizes.find((s) => s.inStock) ?? sizes[0];
    return [{ ...first, groupId: main.id, sizes }];
  });
  return { data, page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) };
}

export const productsService = {
  async list(ctx: Ctx, query: ListProductsQuery) {
    const isCustomer = ctx.role === 'CUSTOMER';
    if (isCustomer) return listForCustomer(ctx, query);
    const { rows, total } = await productsRepository.list(
      ctx.shopId,
      {
        categoryId: query.categoryId,
        q: query.q,
        // Customers only ever see sellable products, and can't use the low-stock filter (it would leak stock levels).
        status: isCustomer ? 'ACTIVE' : query.status,
        onlyAvailable: isCustomer,
        lowStock: !isCustomer && query.lowStock === 'true',
        offersFirst: query.sort === 'offers',
        inStockFirst: isCustomer,
        customerId: isCustomer ? ctx.customerId ?? null : null,
      },
      query.page,
      query.limit
    );
    const data = await shapeAll(ctx, rows);
    return { data, page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) };
  },

  async getOne(ctx: Ctx, id: number) {
    const row = await productsRepository.findByIdRaw(ctx.shopId, id);
    if (!row) throw notFound();
    if (ctx.role === 'CUSTOMER' && (row.status !== 'ACTIVE' || !row.is_available)) throw notFound();
    return (await shapeAll(ctx, [row]))[0];
  },

  async create(ctx: Ctx, input: CreateProductInput) {
    const costs = await canSeeCosts(ctx);
    if (!costs) input = { ...input, purchasePrice: undefined }; // never trust a cost from someone who may not see costs
    else if (input.purchasePrice === undefined) throw new AppError(400, 'Enter the purchase price (what you pay for one)', 'PURCHASE_PRICE_REQUIRED', { field: 'purchasePrice' });
    if (input.sizeOf !== undefined) input = await asSizeOf(ctx, input);
    if (await productsRepository.existsByCode(ctx.shopId, input.productCode)) {
      throw new AppError(409, 'A product with this code already exists in your shop', 'PRODUCT_CODE_EXISTS');
    }
    if (input.categoryId && !(await productsRepository.categoryBelongsToShop(ctx.shopId, input.categoryId))) {
      throw new AppError(400, 'categoryId does not belong to your shop', 'INVALID_CATEGORY');
    }
    assertWithinMrp(input.mrp, input.sellingPrice);

    const { productId } = await productsRepository.createWithOpeningStock(ctx.shopId, input);
    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'CREATE_PRODUCT',
      entityType: 'PRODUCT',
      entityId: productId,
      newValues: input,
    });
    if (!costs && Number(input.openingStock ?? 0) > 0) {
      const [[me]] = (await pool.query('SELECT name FROM users WHERE id = :id', { id: ctx.userId })) as unknown as [{ name: string | null }[]];
      await notifyMissingCost(ctx.shopId, input.sizeLabel ? `${input.name} ${input.sizeLabel}` : input.name, input.openingStock!, input.unit, me?.name ?? null);
    }
    return this.getOne(ctx, productId);
  },

  /**
   * A new selling price or MRP set here (product form, voice, import, or new stock "now") is the price from now on,
   * for everything; any price that was waiting for old stock to sell out is dropped.
   * opts.keepWaitingPrice: only the purchase price is changing alongside a waiting price; leave it alone.
   */
  async update(ctx: Ctx, id: number, input: UpdateProductInput, opts: { fillUnknownCost?: boolean; keepWaitingPrice?: boolean } = {}) {
    const existing = await productsRepository.findByIdRaw(ctx.shopId, id);
    if (!existing) throw notFound();
    input = { ...input };
    if (!(await canSeeCosts(ctx))) delete input.purchasePrice;
    if (existing.size_of !== null) {
      // A size takes its name, other names, search words, description and category from the main product.
      for (const k of ['name', 'nameHi', 'nameMr', 'keywords', 'description', 'categoryId'] as const) delete input[k];
    }
    if (existing.master_product_id !== null) {
      // Picked from the master list: names, size and search words follow the master item (the admin fixes them there).
      for (const k of ['name', 'nameHi', 'nameMr', 'keywords', 'description', 'sizeLabel'] as const) delete input[k];
    }
    if (input.sizeLabel !== undefined) await assertSizeLabelFree(ctx.shopId, existing, input.sizeLabel);
    if (input.categoryId && !(await productsRepository.categoryBelongsToShop(ctx.shopId, input.categoryId))) {
      throw new AppError(400, 'categoryId does not belong to your shop', 'INVALID_CATEGORY');
    }
    const tiersNow = (await loadPricingInputs(ctx.shopId, [id], null))(id).tiers;
    assertWithinMrp(input.mrp !== undefined ? input.mrp : existing.mrp, input.sellingPrice ?? existing.selling_price, tiersNow);

    await productsRepository.update(ctx.shopId, id, input);
    if (existing.size_of === null) await productsRepository.copyMainToSizes(ctx.shopId, id);
    // Only a real change of price replaces a waiting price (the edit form sends the price even when renaming).
    const sellingChanged = input.sellingPrice !== undefined && Number(input.sellingPrice) !== Number(existing.selling_price);
    const mrpChanged = input.mrp !== undefined && (input.mrp === null ? existing.mrp !== null : Number(input.mrp) !== Number(existing.mrp));
    if ((sellingChanged || mrpChanged) && !opts.keepWaitingPrice) {
      await clearWaitingPrice(ctx.shopId, id);
    }
    // Stock already on the shelf keeps the price it was bought at (new deliveries get theirs via Receive stock).
    // The one exception: stock whose cost was never known takes this price, so older products start counting profit.
    if (input.purchasePrice !== undefined && opts.fillUnknownCost !== false) await productsRepository.fillUnknownBatchCost(ctx.shopId, id, input.purchasePrice);

    // Price changes specifically are worth their own audit action per the spec's price-change example.
    const action = input.sellingPrice && input.sellingPrice !== existing.selling_price ? 'UPDATE_PRODUCT_PRICE' : 'UPDATE_PRODUCT';
    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action,
      entityType: 'PRODUCT',
      entityId: id,
      oldValues: { sellingPrice: existing.selling_price, status: existing.status },
      newValues: input,
    });

    return this.getOne(ctx, id);
  },

  async remove(ctx: Ctx, id: number) {
    const row = await productsRepository.findByIdRaw(ctx.shopId, id);
    if (row && row.size_of === null && (await productsRepository.allSizesOf(ctx.shopId, id)).length > 1) {
      throw new AppError(409, `${row.name} still has other sizes. Remove those first.`, 'HAS_SIZES');
    }
    const ok = await productsRepository.softDelete(ctx.shopId, id);
    if (!ok) throw notFound();
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'DELETE_PRODUCT', entityType: 'PRODUCT', entityId: id });
  },

  async addDiscount(ctx: Ctx, productId: number, input: CreateDiscountInput) {
    const product = await productsRepository.findByIdRaw(ctx.shopId, productId);
    if (!product) throw notFound();
    const id = await productsRepository.insertDiscount(ctx.shopId, productId, input);
    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'CREATE_DISCOUNT',
      entityType: 'PRODUCT',
      entityId: productId,
      newValues: input,
    });
    return { id, ...input };
  },

  /** Replaces the product's quantity price slabs. An empty list removes them all. */
  /** Owner/manager: start a waiting price now, without waiting for the old stock to sell out. */
  async startWaitingPrice(ctx: Ctx, id: number) {
    const p = await this.getOne(ctx, id);
    if (!('waitingPrice' in p) || !p.waitingPrice) throw new AppError(409, 'No new price is waiting for this product', 'NO_WAITING_PRICE');
    await startWaitingPriceNow(ctx.shopId, id, ctx.userId, 'started by hand');
    return this.getOne(ctx, id);
  },

  /** Owner/manager: drop a waiting price; today's price stays. */
  async cancelWaitingPrice(ctx: Ctx, id: number) {
    const p = await this.getOne(ctx, id);
    if (!('waitingPrice' in p) || !p.waitingPrice) throw new AppError(409, 'No new price is waiting for this product', 'NO_WAITING_PRICE');
    await clearWaitingPrice(ctx.shopId, id);
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'UPDATE_PRODUCT_PRICE', entityType: 'PRODUCT', entityId: id, oldValues: { waitingPrice: p.waitingPrice }, newValues: { waitingPrice: null } });
    return this.getOne(ctx, id);
  },

  async setPriceTiers(ctx: Ctx, productId: number, input: PriceTiersInput) {
    const product = await productsRepository.findByIdRaw(ctx.shopId, productId);
    if (!product) throw notFound();
    const tiers = [...input.tiers]
      .map((t) => ({ minQuantity: qty(t.minQuantity), unitPrice: money(t.unitPrice) }))
      .sort((a, b) => (toUnits(a.minQuantity, 3) < toUnits(b.minQuantity, 3) ? -1 : 1));
    assertWithinMrp(product.mrp, product.selling_price, tiers);
    const before = await loadPricingInputs(ctx.shopId, [productId], null);
    await productsRepository.replacePriceTiers(ctx.shopId, productId, tiers);
    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'UPDATE_PRICE_TIERS',
      entityType: 'PRODUCT',
      entityId: productId,
      oldValues: { tiers: before(productId).tiers },
      newValues: { tiers },
    });
    return this.getOne(ctx, productId);
  },

  async removeDiscount(ctx: Ctx, productId: number, discountId: number) {
    const ok = await productsRepository.removeDiscount(ctx.shopId, productId, discountId);
    if (!ok) throw new AppError(404, 'Discount not found', 'DISCOUNT_NOT_FOUND');
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'REMOVE_DISCOUNT', entityType: 'PRODUCT', entityId: productId });
  },
};
