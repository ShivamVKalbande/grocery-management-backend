import { z } from 'zod';
import { moneyString, positiveQuantity } from '../../utils/validators';

export const adjustStockSchema = z
  .object({
    type: z.enum(['PURCHASE', 'SALE', 'ADJUSTMENT', 'DAMAGE', 'EXPIRY', 'RETURN', 'MANUAL_ADD', 'MANUAL_REMOVE']),
    quantity: positiveQuantity, // always positive; direction comes from `type` (and `direction` for ADJUSTMENT)
    reason: z.string().trim().max(255).optional(),
    direction: z.enum(['ADD', 'REMOVE']).optional(),
    // New stock only (PURCHASE): what this delivery cost per unit, and optionally a new selling price that starts now.
    purchasePrice: moneyString.optional(),
    sellingPrice: moneyString.optional(),
    mrp: moneyString.optional(),
    // With a new selling price / MRP: NOW = everything sells at it from now on; AFTER_OLD_STOCK = the stock
    // already on the shelf keeps selling at today's price, and the new one starts by itself once it's sold out.
    priceStarts: z.enum(['NOW', 'AFTER_OLD_STOCK']).optional(),
  })
  .superRefine((v, c) => {
    if (v.type === 'ADJUSTMENT' && !v.direction) {
      c.addIssue({ code: 'custom', path: ['direction'], message: 'direction (ADD or REMOVE) is required for type ADJUSTMENT' });
    }
    for (const f of ['purchasePrice', 'sellingPrice', 'mrp'] as const) {
      if (v[f] !== undefined && v.type !== 'PURCHASE') c.addIssue({ code: 'custom', path: [f], message: 'Prices can only be given with new stock (type PURCHASE)' });
      if (v[f] !== undefined && /^\d+(\.\d{1,2})?$/.test(v[f]!) && Number(v[f]) <= 0) c.addIssue({ code: 'custom', path: [f], message: 'Must be more than 0' });
    }
  });
export type AdjustStockInput = z.infer<typeof adjustStockSchema>;

export const listTransactionsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Stock adjustment tab: what is actually on the shelf, for one or many products at once.
export const countStockSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.number().int().positive(),
        countedStock: z.string().trim().regex(/^\d{1,9}(\.\d{1,3})?$/, 'Enter the stock you counted, e.g. 12 or 9.750'),
      })
    )
    .min(1, 'Enter at least one product')
    .max(500)
    .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, 'Each product only once'),
  reason: z.string().trim().max(200).optional(),
});
export type CountStockInput = z.infer<typeof countStockSchema>;
