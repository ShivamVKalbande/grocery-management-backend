import { fromUnits, toUnits } from '../../utils/decimal';

export interface ActiveDiscount {
  id: number;
  discount_type: 'PERCENT' | 'FLAT';
  value: string;
}

// Discount in paise for a price in paise. Percent discounts round half up.
// Phase 4 (orders) reuses this so checkout totals match what the shelf shows.
export function discountAmountUnits(priceUnits: bigint, d: Pick<ActiveDiscount, 'discount_type' | 'value'>): bigint {
  const v = toUnits(d.value, 2);
  const raw = d.discount_type === 'PERCENT' ? (priceUnits * v + 5000n) / 10000n : v;
  return raw > priceUnits ? priceUnits : raw;
}

export function computeEffectivePrice(sellingPrice: string, discounts: ActiveDiscount[]) {
  const price = toUnits(sellingPrice, 2);
  let best: ActiveDiscount | null = null;
  let bestAmount = 0n;
  // If several discounts overlap, the customer gets the single best one (they don't stack).
  for (const d of discounts) {
    const amount = discountAmountUnits(price, d);
    if (amount > bestAmount) {
      best = d;
      bestAmount = amount;
    }
  }
  return {
    effectivePrice: fromUnits(price - bestAmount, 2),
    discountAmount: fromUnits(bestAmount, 2),
    appliedDiscount: best ? { id: best.id, type: best.discount_type, value: best.value } : null,
  };
}
