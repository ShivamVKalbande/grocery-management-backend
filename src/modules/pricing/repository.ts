import { asQ, Db, pool, RowDataPacket } from '../../config/database';
import { DiscountCandidate, PriceTier } from './engine';

const ACTIVE_NOW = '(starts_at IS NULL OR starts_at <= NOW()) AND (ends_at IS NULL OR ends_at >= NOW())';

export interface PricingInputs {
  tiers: PriceTier[];
  candidates: DiscountCandidate[];
}

/**
 * Everything priceLine() needs for a set of products, for one customer (or nobody: staff browsing,
 * walk-in sales). Every query is pinned to the shop; a customer's discounts are only ever loaded for
 * that customer, so one customer's price can never leak into another's.
 */
export async function loadPricingInputs(shopId: number, productIds: number[], customerId: number | null, db: Db = pool): Promise<(productId: number) => PricingInputs> {
  const ids = [...new Set(productIds)];
  const tiers = new Map<number, PriceTier[]>();
  const candidates = new Map<number, DiscountCandidate[]>();
  const everywhere: DiscountCandidate[] = [];
  const push = <T>(m: Map<number, T[]>, k: number, v: T) => m.set(k, [...(m.get(k) ?? []), v]);

  if (ids.length > 0) {
    const [tierRows] = await asQ(db).query<RowDataPacket[]>(
      'SELECT product_id, min_quantity, unit_price FROM product_price_tiers WHERE shop_id = :shopId AND product_id IN (:ids) ORDER BY min_quantity',
      { shopId, ids }
    );
    for (const r of tierRows) push(tiers, r.product_id, { minQuantity: r.min_quantity, unitPrice: r.unit_price });

    const [offerRows] = await asQ(db).query<RowDataPacket[]>(
      `SELECT id, product_id, discount_type, value FROM discounts WHERE shop_id = :shopId AND product_id IN (:ids) AND ${ACTIVE_NOW} ORDER BY id`,
      { shopId, ids }
    );
    for (const r of offerRows) push(candidates, r.product_id, { id: r.id, source: 'OFFER', discountType: r.discount_type, value: r.value });
  }

  if (customerId !== null) {
    const [rows] = await asQ(db).query<RowDataPacket[]>(
      `SELECT id, product_id, discount_type, value FROM customer_discounts
       WHERE shop_id = :shopId AND customer_id = :customerId AND ${ACTIVE_NOW} ORDER BY id`,
      { shopId, customerId }
    );
    for (const r of rows) {
      const c: DiscountCandidate = { id: r.id, source: 'CUSTOMER', discountType: r.discount_type, value: r.value };
      if (r.product_id === null) everywhere.push(c);
      else push(candidates, r.product_id, c);
    }
  }

  return (productId: number) => ({ tiers: tiers.get(productId) ?? [], candidates: [...(candidates.get(productId) ?? []), ...everywhere] });
}
