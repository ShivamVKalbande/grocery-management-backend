import { canSeeCosts } from '../shops/costAccess';
import { notifyMissingCost } from './missingCosts';
import { startWaitingPriceIfDue } from '../products/waitingPrice';
import { pool } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { notificationsService } from '../notifications/service';
import { productsService } from '../products/service';
import { listBatchesOnHand } from './batches';
import { inventoryRepository } from './repository';
import { AdjustStockInput, CountStockInput } from './validation';

const AUDIT_ACTION: Record<string, string> = {
  PURCHASE: 'STOCK_PURCHASE',
  SALE: 'STOCK_SALE',
  ADJUSTMENT: 'STOCK_ADJUSTMENT',
  DAMAGE: 'STOCK_DAMAGE',
  EXPIRY: 'STOCK_EXPIRY',
  RETURN: 'STOCK_RETURN',
  MANUAL_ADD: 'STOCK_MANUAL_ADD',
  MANUAL_REMOVE: 'STOCK_MANUAL_REMOVE',
};

export const inventoryService = {
  async getForProduct(ctx: Ctx, productId: number) {
    const row = await inventoryRepository.getForProduct(ctx.shopId, productId);
    if (!row) throw new AppError(404, 'Product not found or has no inventory record', 'PRODUCT_NOT_FOUND');
    return {
      productId: row.product_id,
      name: row.name,
      currentStock: row.current_stock,
      minStockThreshold: row.min_stock_threshold,
      isLowStock: Number(row.current_stock) <= Number(row.min_stock_threshold),
      // What's on the shelf, by the price it was bought at; the first one is sold next.
      // Staff who may not see costs get the quantities only.
      batches: (await canSeeCosts(ctx))
        ? await listBatchesOnHand(ctx.shopId, productId)
        : (await listBatchesOnHand(ctx.shopId, productId)).map((b) => ({ ...b, purchasePrice: null })),
      costsHidden: !(await canSeeCosts(ctx)),
    };
  },

  async listLowStock(ctx: Ctx) {
    const rows = await inventoryRepository.listLowStock(ctx.shopId);
    return rows.map((r) => ({
      productId: r.product_id,
      name: r.name,
      currentStock: r.current_stock,
      minStockThreshold: r.min_stock_threshold,
    }));
  },

  async adjust(ctx: Ctx, productId: number, input: AdjustStockInput) {
    // Staff who may not see costs: anything they send as a cost is ignored, and a delivery they record
    // is saved with its cost "not entered yet" for the owner or a manager to fill in.
    const costs = await canSeeCosts(ctx);
    const costWaits = !costs && input.type === 'PURCHASE';
    if (!costs) input = { ...input, purchasePrice: undefined };
    try {
      // Prices first: if a new price is refused (e.g. above the MRP), no stock is added either.
      // New stock at new prices: the product's purchase price (and selling price / MRP, if given) change from now on.
      // Stock already on the shelf keeps the price it was bought at, so profit on it stays right.
      const before = await inventoryRepository.getForProduct(ctx.shopId, productId);
      if (!before) throw Object.assign(new Error('no row'), { code: 'NO_INVENTORY_ROW' });
      // "Start the new price when the old stock is sold out" only means something if there is old stock.
      const waits =
        input.type === 'PURCHASE' &&
        input.priceStarts === 'AFTER_OLD_STOCK' &&
        (input.sellingPrice !== undefined || input.mrp !== undefined) &&
        Number(before.current_stock) > 0;

      if (waits) {
        const product = await productsService.getOne(ctx, productId);
        const nextSelling = input.sellingPrice ?? product.sellingPrice;
        const nextMrp = input.mrp ?? product.mrp;
        if (nextMrp && Number(nextSelling) > Number(nextMrp)) {
          throw new AppError(400, `The new selling price ₹${nextSelling} is more than the MRP ₹${nextMrp}`, 'PRICE_ABOVE_MRP');
        }
        // What this delivery cost changes now (for profit); the selling price waits.
        if (input.purchasePrice !== undefined) {
          await productsService.update(ctx, productId, { purchasePrice: input.purchasePrice }, { fillUnknownCost: false, keepWaitingPrice: true });
        }
      } else {
        const priceChanges = { purchasePrice: input.purchasePrice, sellingPrice: input.sellingPrice, mrp: input.mrp };
        if (Object.values(priceChanges).some((v) => v !== undefined)) {
          // A delivery's price says nothing about older stock of unknown cost, so that stays unknown.
          await productsService.update(ctx, productId, JSON.parse(JSON.stringify(priceChanges)), { fillUnknownCost: false });
        }
      }

      const { balanceAfter } = await inventoryRepository.applyAdjustment(
        ctx.shopId,
        productId,
        input.type,
        input.quantity,
        input.reason,
        ctx.userId,
        input.type === 'ADJUSTMENT' ? input.direction : undefined,
        costWaits ? null : input.purchasePrice
      );
      if (costWaits) {
        const [[info]] = (await pool.query(
          `SELECT p.name, p.size_label, p.unit, u.name AS by_name FROM products p LEFT JOIN users u ON u.id = :userId
           WHERE p.id = :productId AND p.shop_id = :shopId`,
          { productId, shopId: ctx.shopId, userId: ctx.userId }
        )) as unknown as [{ name: string; size_label: string | null; unit: string; by_name: string | null }[]];
        await notifyMissingCost(ctx.shopId, info.size_label ? `${info.name} ${info.size_label}` : info.name, input.quantity, info.unit, info.by_name);
      }

      if (waits) {
        // The delivery just added is the first stock at the new price.
        const [[batch]] = (await pool.query(
          'SELECT MAX(id) AS id FROM stock_batches WHERE shop_id = :shopId AND product_id = :productId',
          { shopId: ctx.shopId, productId }
        )) as unknown as [{ id: number }[]];
        await pool.query(
          `UPDATE products SET next_selling_price = :sp, next_mrp = :mrp, next_price_batch_id = :batchId WHERE id = :productId AND shop_id = :shopId`,
          { sp: input.sellingPrice ?? null, mrp: input.mrp ?? null, batchId: batch.id, productId, shopId: ctx.shopId }
        );
      } else if (input.type !== 'PURCHASE') {
        await startWaitingPriceIfDue(ctx.shopId, productId); // stock went out: maybe the old stock is gone now
      }

      await writeAuditLog({
        shopId: ctx.shopId,
        userId: ctx.userId,
        action: AUDIT_ACTION[input.type],
        entityType: 'PRODUCT',
        entityId: productId,
        newValues: { ...input, balanceAfter },
      });

      const current = await this.getForProduct(ctx, productId);
      if (current.isLowStock) {
        notificationsService.notifyVendor(
          ctx.shopId,
          'LOW_STOCK',
          'Low stock warning',
          `${current.name}: ${current.currentStock} remaining (minimum ${current.minStockThreshold})`
        );
      }
      return current;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'NO_INVENTORY_ROW') throw new AppError(404, 'Product not found or has no inventory record', 'PRODUCT_NOT_FOUND');
      if (code === 'INSUFFICIENT_STOCK') throw new AppError(409, 'This adjustment would make stock negative', 'INSUFFICIENT_STOCK');
      throw err;
    }
  },

  /**
   * Stock adjustment: the shop types what is really on the shelf; each product with a difference gets one
   * ADJUSTMENT (e.g. sugar given a few grams over, a broken packet nobody logged). Products already right are skipped.
   */
  async countStock(ctx: Ctx, input: CountStockInput) {
    const reason = input.reason?.trim() || 'Stock adjustment';
    // Check every product first, so a wrong id changes nothing.
    const names = new Map<number, string>();
    for (const item of input.items) {
      const row = await inventoryRepository.getForProduct(ctx.shopId, item.productId);
      if (!row) throw new AppError(404, `Product ${item.productId} not found`, 'PRODUCT_NOT_FOUND');
      names.set(item.productId, row.name as string);
    }
    const changed: { productId: number; name: string; before: string; after: string; change: string }[] = [];
    for (const item of input.items) {
      const result = await inventoryRepository.setCountedStock(ctx.shopId, item.productId, item.countedStock, reason, ctx.userId);
      if (result) await startWaitingPriceIfDue(ctx.shopId, item.productId);
      if (result) changed.push({ productId: item.productId, name: names.get(item.productId)!, ...result });
    }
    if (changed.length > 0) {
      await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'STOCK_COUNT', entityType: 'SHOP', entityId: ctx.shopId, newValues: { reason, changed } });
      const low = await inventoryRepository.listLowStock(ctx.shopId);
      for (const r of low.filter((l) => changed.some((c) => c.productId === l.product_id))) {
        notificationsService.notifyVendor(ctx.shopId, 'LOW_STOCK', 'Low stock warning', `${r.name}: ${r.current_stock} remaining (minimum ${r.min_stock_threshold})`);
      }
    }
    return { changed, unchanged: input.items.length - changed.length };
  },

  async listTransactions(ctx: Ctx, productId: number, page: number, limit: number) {
    const { rows, total } = await inventoryRepository.listTransactions(ctx.shopId, productId, page, limit);
    return {
      data: rows.map((r) => ({
        id: r.id,
        type: r.type,
        quantity: r.quantity,
        balanceAfter: r.balance_after,
        reason: r.reason,
        createdBy: r.created_by,
        createdAt: r.created_at,
      })),
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  },
};
