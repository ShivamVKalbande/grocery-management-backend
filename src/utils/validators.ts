import { z } from 'zod';
import { toUnits } from './decimal';

const asString = z.union([z.string(), z.number()]).transform((v) => String(v).trim());

// DECIMAL(10,2) money and DECIMAL(12,3) quantities, validated as strings (never floats).
export const moneyString = asString.pipe(
  z.string().regex(/^\d{1,8}(\.\d{1,2})?$/, 'Must be a non-negative amount with at most 2 decimals')
);
export const quantityString = asString.pipe(
  z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Must be a non-negative quantity with at most 3 decimals')
);
export const positiveQuantity = quantityString.refine((v) => toUnits(v, 3) > 0n, 'Must be greater than 0');

export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export function pageMeta(page: number, limit: number, total: number) {
  return { page, limit, total, totalPages: Math.ceil(total / limit) };
}
