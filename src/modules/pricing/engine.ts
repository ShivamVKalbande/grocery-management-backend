import { addMoney, fromUnits, multiplyMoneyByQuantity, subtractMoney, toUnits } from '../../utils/decimal';
import { discountAmountUnits } from '../products/pricing';

/**
 * THE price calculation. Every place that shows or charges a price (catalogue, cart quote, checkout,
 * counter sale) goes through priceLine(), so what the customer is shown is exactly what they pay.
 *
 * 1. Unit price from the quantity: the price slab with the largest minQuantity the quantity reaches,
 *    otherwise the product's selling price.
 * 2. Discount per unit: the single best of the product's offers and this customer's own discounts,
 *    worked out on that unit price (percent rounds half-up to the paisa; never more than the price).
 * 3. Line: unit price x quantity, minus discount per unit x quantity, each rounded half-up to the paisa.
 */

export interface PriceTier {
  minQuantity: string; // DECIMAL(12,3) as string
  unitPrice: string; // DECIMAL(10,2) as string
}

export interface DiscountCandidate {
  id: number;
  source: 'OFFER' | 'CUSTOMER';
  discountType: 'PERCENT' | 'FLAT';
  value: string;
}

export interface PricedLine {
  listPrice: string;
  unitPrice: string;
  tierMinQuantity: string | null;
  discountPerUnit: string;
  appliedDiscount: { id: number; source: 'OFFER' | 'CUSTOMER'; type: 'PERCENT' | 'FLAT'; value: string } | null;
  /** Every discount that could apply and what each would save per unit, so a screen can say why one was chosen. */
  options: { id: number; source: 'OFFER' | 'CUSTOMER'; type: 'PERCENT' | 'FLAT'; value: string; perUnit: string }[];
  subtotal: string;
  discount: string;
  total: string;
}

/** Orders placed while old stock sold at its own price (Nov 2026 versions) may have these; shown on their bills. */
export interface PriceStep {
  quantity: string;
  unitPrice: string;
  discountPerUnit: string;
  total: string;
}

/** The slab that applies to a quantity, or null when the quantity is below every slab. */
export function tierFor(tiers: PriceTier[], quantity: string): PriceTier | null {
  const q = toUnits(quantity, 3);
  let best: PriceTier | null = null;
  for (const t of tiers) {
    if (q >= toUnits(t.minQuantity, 3) && (!best || toUnits(t.minQuantity, 3) > toUnits(best.minQuantity, 3))) best = t;
  }
  return best;
}

export function bestDiscount(unitPrice: string, candidates: DiscountCandidate[]) {
  const price = toUnits(unitPrice, 2);
  let best: DiscountCandidate | null = null;
  let bestAmount = 0n;
  for (const d of candidates) {
    const amount = discountAmountUnits(price, { discount_type: d.discountType, value: d.value });
    // Strictly greater: on a tie the earlier candidate stays (offers are listed before customer discounts).
    if (amount > bestAmount) {
      best = d;
      bestAmount = amount;
    }
  }
  return { discountPerUnit: fromUnits(bestAmount, 2), applied: best };
}

export function priceLine(sellingPrice: string, tiers: PriceTier[], candidates: DiscountCandidate[], quantity: string): PricedLine {
  const tier = tierFor(tiers, quantity);
  const unitPrice = tier ? tier.unitPrice : sellingPrice;
  const { discountPerUnit, applied } = bestDiscount(unitPrice, candidates);
  const subtotal = multiplyMoneyByQuantity(unitPrice, quantity);
  const discount = multiplyMoneyByQuantity(discountPerUnit, quantity);
  return {
    listPrice: sellingPrice,
    unitPrice,
    tierMinQuantity: tier ? tier.minQuantity : null,
    discountPerUnit,
    appliedDiscount: applied ? { id: applied.id, source: applied.source, type: applied.discountType, value: applied.value } : null,
    options: candidates.map((d) => ({
      id: d.id,
      source: d.source,
      type: d.discountType,
      value: d.value,
      perUnit: fromUnits(discountAmountUnits(toUnits(unitPrice, 2), { discount_type: d.discountType, value: d.value }), 2),
    })),
    subtotal,
    discount,
    total: subtractMoney(subtotal, discount),
  };
}

export function sumLines(lines: Pick<PricedLine, 'subtotal' | 'discount' | 'total'>[]) {
  return lines.reduce(
    (acc, l) => ({ subtotal: addMoney(acc.subtotal, l.subtotal), discount: addMoney(acc.discount, l.discount), total: addMoney(acc.total, l.total) }),
    { subtotal: '0.00', discount: '0.00', total: '0.00' }
  );
}

/** How much less than the printed MRP a line costs (0 when it has no MRP, or costs MRP or more). */
export function savedVsMrp(mrp: string | null | undefined, quantity: string, total: string): string {
  if (!mrp) return '0.00';
  const atMrp = multiplyMoneyByQuantity(mrp, quantity);
  return toUnits(atMrp, 2) > toUnits(total, 2) ? subtractMoney(atMrp, total) : '0.00';
}

/** The driver returns JSON columns parsed, but be safe about a string. */
export function stepsOf(v: PriceStep[] | string | null | undefined): PriceStep[] | null {
  if (!v) return null;
  const arr = typeof v === 'string' ? (JSON.parse(v) as PriceStep[]) : v;
  return arr.length > 1 ? arr : null;
}

