import { toUnits } from '../../utils/decimal';

/**
 * Bill-level discounts, worked in whole paise (bigint) so nothing ever drifts. "Net" below is the bill total
 * after product discounts, in paise.
 */

export interface BillDiscountRequest {
  type: 'PERCENT' | 'FLAT';
  value: string; // PERCENT: 0-100 with up to 2 decimals. FLAT: rupees.
  note?: string;
}

/** A percentage of the net, in paise, rounded half-up. `percent` has up to 2 decimals ("5", "7.50"). */
export function percentDiscountUnits(netUnits: bigint, percent: string): bigint {
  const hundredths = toUnits(percent, 2); // 7.50 -> 750
  return (netUnits * hundredths + 5000n) / 10000n;
}

/** What a request amounts to in paise. NOT capped: callers decide what to do with a discount larger than the bill. */
export function requestedDiscountUnits(netUnits: bigint, req: BillDiscountRequest): bigint {
  return req.type === 'FLAT' ? toUnits(req.value, 2) : percentDiscountUnits(netUnits, req.value);
}

/**
 * The customer's standing discount and a discount given on this sale never stack: the bigger one applies
 * (the same rule as overlapping product discounts). A tie goes to the standing discount.
 */
export function chooseBillDiscount(netUnits: bigint, standingUnits: bigint, requestedUnits: bigint): { units: bigint; source: 'CUSTOMER' | 'COUNTER' | null } {
  const cap = (u: bigint) => (u > netUnits ? netUnits : u);
  const standing = cap(standingUnits);
  const requested = cap(requestedUnits);
  if (standing > 0n && standing >= requested) return { units: standing, source: 'CUSTOMER' };
  if (requested > 0n) return { units: requested, source: 'COUNTER' };
  return { units: 0n, source: null };
}

/**
 * Spread a discount of `total` paise across lines in proportion to each line's net amount, so that the shares
 * add up to exactly `total` (largest remainder; ties go to the earlier line). No share ever exceeds its line.
 */
export function allocateDiscount(lineNets: bigint[], total: bigint): bigint[] {
  const net = lineNets.reduce((a, b) => a + b, 0n);
  const shares = lineNets.map(() => 0n);
  if (total <= 0n || net <= 0n) return shares;

  const remainders: { i: number; r: bigint }[] = [];
  let given = 0n;
  lineNets.forEach((n, i) => {
    const exact = total * n;
    shares[i] = exact / net;
    given += shares[i];
    remainders.push({ i, r: exact % net });
  });

  let leftover = total - given; // fewer than lineNets.length paise
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of remainders) {
    if (leftover === 0n) break;
    shares[i] += 1n;
    leftover -= 1n;
  }
  return shares;
}
