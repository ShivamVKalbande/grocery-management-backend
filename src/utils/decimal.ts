// Fixed-point helpers. PostgreSQL NUMERIC values arrive as strings; money and stock
// are never handled as JS floats. Amounts are converted to scaled BigInts
// (paise for scale 2, milli-units for scale 3), computed, and converted back.

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

export function toUnits(value: string | number, scale: number): bigint {
  const s = (typeof value === 'number' ? String(value) : value).trim();
  if (!DECIMAL_RE.test(s)) throw new Error(`Invalid decimal: ${s}`);
  const negative = s.startsWith('-');
  const [intPart, frac = ''] = s.replace('-', '').split('.');
  if (frac.length > scale) throw new Error(`Too many decimal places: ${s}`);
  const units = BigInt(intPart + frac.padEnd(scale, '0'));
  return negative ? -units : units;
}

export function fromUnits(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const intPart = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale);
  return `${negative ? '-' : ''}${intPart}${scale > 0 ? '.' + frac : ''}`;
}

export const money = (v: string): string => fromUnits(toUnits(v, 2), 2);
export const qty = (v: string): string => fromUnits(toUnits(v, 3), 3);

/** part / whole as a percentage with one decimal ("25.0"), half-up; null when whole is zero or negative. */
export function percentOf(part: string, whole: string): string | null {
  const w = toUnits(whole, 2);
  if (w <= 0n) return null;
  const p = toUnits(part, 2);
  const negative = p < 0n;
  const tenths = ((negative ? -p : p) * 1000n + w / 2n) / w;
  return fromUnits(negative ? -tenths : tenths, 1);
}

export function addMoney(a: string, b: string): string {
  return fromUnits(toUnits(a, 2) + toUnits(b, 2), 2);
}

export function subtractMoney(a: string, b: string): string {
  return fromUnits(toUnits(a, 2) - toUnits(b, 2), 2);
}

/** money (scale 2) x quantity (scale 3), rounded half-up back to scale 2. Never done as JS floats. */
export function multiplyMoneyByQuantity(moneyStr: string, quantityStr: string): string {
  const moneyUnits = toUnits(moneyStr, 2);
  const qtyUnits = toUnits(quantityStr, 3);
  const product = moneyUnits * qtyUnits; // implicit scale 5
  const divisor = 1000n; // scale 5 -> scale 2
  const half = divisor / 2n;
  const rounded = product >= 0n ? (product + half) / divisor : -((-product + half) / divisor);
  return fromUnits(rounded, 2);
}

/** money ÷ quantity, rounded half-up to the paisa (e.g. a line's total cost ÷ its quantity = cost per unit). */
export function divideMoney(moneyStr: string, quantityStr: string): string {
  const m = toUnits(moneyStr, 2) * 1000n; // paise, scaled by the quantity's 3 decimals
  const q = toUnits(quantityStr, 3);
  if (q === 0n) return '0.00';
  return fromUnits((m * 2n + q) / (2n * q), 2);
}
