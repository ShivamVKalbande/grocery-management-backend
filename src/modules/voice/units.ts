import { AppError } from '../../middleware/error.middleware';
import { fromUnits, toUnits } from '../../utils/decimal';

// Everything in a family is expressed in its smallest unit so conversion is exact integer maths.
const WEIGHT_IN_GRAMS: Record<string, bigint> = { KG: 1000n, GRAM: 1n };
const VOLUME_IN_ML: Record<string, bigint> = { LITER: 1000n, ML: 1n };
const LABEL: Record<string, string> = { KG: 'kilograms', GRAM: 'grams', LITER: 'litres', ML: 'millilitres', PIECE: 'pieces' };

const familyOf = (unit: string) => (unit in WEIGHT_IN_GRAMS ? WEIGHT_IN_GRAMS : unit in VOLUME_IN_ML ? VOLUME_IN_ML : null);

/**
 * Stock is always stored in the product's own unit. If someone says "500 grams" about a product sold
 * per kilogram, that must be recorded as 0.500 KG — never as 500 KG. If they name no unit, the
 * product's unit is assumed (the confirmation screen shows exactly what will be recorded). Units from
 * different families (grams vs pieces) can't be converted, so that's rejected with an explanation.
 */
export function convertQuantity(quantity: string, spokenUnit: string | undefined, productUnit: string): string {
  if (!spokenUnit || spokenUnit === productUnit) return quantity;

  const from = familyOf(spokenUnit);
  const to = familyOf(productUnit);
  if (!from || !to || from !== to) {
    throw new AppError(
      400,
      `You said ${LABEL[spokenUnit] ?? spokenUnit}, but this product is counted in ${LABEL[productUnit] ?? productUnit}. Please say the amount in ${LABEL[productUnit] ?? productUnit}.`,
      'VOICE_UNIT_MISMATCH'
    );
  }

  const numerator = toUnits(quantity, 3) * from[spokenUnit];
  const denominator = to[productUnit];
  if (numerator % denominator !== 0n) {
    throw new AppError(400, `${quantity} ${LABEL[spokenUnit]} is too precise to record in ${LABEL[productUnit]} (3 decimal places at most).`, 'VOICE_UNIT_TOO_PRECISE');
  }
  return fromUnits(numerator / denominator, 3);
}
