import { z } from 'zod';
import { moneyString, paginationQuery, quantityString } from '../../utils/validators';
import { toUnits } from '../../utils/decimal';

const unit = z.enum(['KG', 'GRAM', 'LITER', 'ML', 'PIECE']);
const status = z.enum(['ACTIVE', 'INACTIVE']);

// Optional names in Hindi / Marathi and extra search words ("cheeni, शक्कर, साखर"). Empty = none.
const optionalName = z.string().trim().max(150).nullable().optional().transform((v) => (v ? v : v === undefined ? undefined : null));
const keywords = z
  .string()
  .max(500)
  .nullable()
  .optional()
  // Stored tidy: one comma between words, no blanks or repeats.
  .transform((v) => {
    if (v === undefined) return undefined;
    const words = [...new Set((v ?? '').split(/[,،\n]/).map((w) => w.trim()).filter(Boolean))];
    return words.length ? words.join(', ') : null;
  });

// This product's own allowed weighing difference in % (empty = the shop's default).
const tolerance = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'A percentage like 1 or 0.5')
  .refine((v) => Number(v) <= 20, 'At most 20%')
  .nullable()
  .optional();

// "100 g", "200 g", "Pack of 4". Shown on the size buttons and after the name on bills.
const sizeLabel = z.string().trim().min(1, 'Enter the size, e.g. 100 g or Pack of 4').max(40);

export const createProductSchema = z.object({
  // Adding a size of an existing product: its id. Name, other names, search words, description and category
  // then come from that product, and sizeLabel is required.
  sizeOf: z.number().int().positive().optional(),
  sizeLabel: sizeLabel.nullable().optional(),
  // Only when the main product has no size yet: what size it is (e.g. "100 g").
  mainSizeLabel: sizeLabel.optional(),
  weighTolerancePercent: tolerance,
  // Set by "Add from master list" only (the item's names then follow the master list).
  masterProductId: z.number().int().positive().optional(),
  productCode: z.string().trim().min(1).max(50),
  name: z.string().trim().min(1).max(150),
  nameHi: optionalName,
  nameMr: optionalName,
  keywords,
  categoryId: z.number().int().positive().nullable().optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  unit,
  mrp: moneyString.nullable().optional(),
  // Required from the owner/managers (it's how profit is worked out). Staff who may not see costs leave it out:
  // the stock waits in "Costs to fill in".
  purchasePrice: moneyString.optional(),
  sellingPrice: moneyString,
  minStockThreshold: quantityString.default('0'),
  openingStock: quantityString.default('0'),
  status: status.default('ACTIVE'),
  isAvailable: z.boolean().default(true),
});
export type CreateProductInput = z.infer<typeof createProductSchema>;

// unit and productCode are fixed after creation (changing a unit would silently reinterpret existing stock).
export const updateProductSchema = z
  .object({
    weighTolerancePercent: tolerance,
    sizeLabel: sizeLabel.nullable(),
    name: z.string().trim().min(1).max(150),
    nameHi: optionalName,
    nameMr: optionalName,
    keywords,
    categoryId: z.number().int().positive().nullable(),
    description: z.string().trim().max(2000).nullable(),
    mrp: moneyString.nullable(),
    purchasePrice: moneyString, // can be corrected but never cleared
    sellingPrice: moneyString,
    minStockThreshold: quantityString,
    status,
    isAvailable: z.boolean(),
  })
  .partial()
  .strict();
export type UpdateProductInput = z.infer<typeof updateProductSchema>;

export const listProductsQuery = paginationQuery.extend({
  categoryId: z.coerce.number().int().positive().optional(),
  q: z.string().trim().max(100).optional(),
  status: status.optional(),
  lowStock: z.enum(['true', 'false']).optional(),
  // offers: products on offer first (for the customer home page). Customers always get in-stock before out-of-stock.
  sort: z.enum(['name', 'offers']).optional(),
});
export type ListProductsQuery = z.infer<typeof listProductsQuery>;

export const createDiscountSchema = z
  .object({
    discountType: z.enum(['PERCENT', 'FLAT']),
    value: moneyString,
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
  })
  .superRefine((v, c) => {
    if (!/^\d+(\.\d{1,2})?$/.test(v.value)) return; // bad format: already reported by the field's own check
    const units = toUnits(v.value, 2);
    if (units <= 0n) c.addIssue({ code: 'custom', path: ['value'], message: 'Discount must be greater than 0' });
    if (v.discountType === 'PERCENT' && units > 10000n) {
      c.addIssue({ code: 'custom', path: ['value'], message: 'Percent discount cannot exceed 100' });
    }
    if (v.startsAt && v.endsAt && v.endsAt <= v.startsAt) {
      c.addIssue({ code: 'custom', path: ['endsAt'], message: 'endsAt must be after startsAt' });
    }
  });
export type CreateDiscountInput = z.infer<typeof createDiscountSchema>;

// Quantity price slabs: the whole set for a product, replaced in one go ([] removes them all).
export const priceTiersSchema = z.object({
  tiers: z
    .array(z.object({ minQuantity: quantityString, unitPrice: moneyString }))
    .max(10, 'At most 10 price slabs per product')
    .superRefine((tiers, c) => {
      const seen = new Set<string>();
      tiers.forEach((t, i) => {
        // Zod still runs this when an item already failed its format check; those items are already reported.
        if (!/^\d+(\.\d{1,3})?$/.test(t.minQuantity) || !/^\d+(\.\d{1,2})?$/.test(t.unitPrice)) return;
        const q = toUnits(t.minQuantity, 3);
        if (q <= 0n) c.addIssue({ code: 'custom', path: [i, 'minQuantity'], message: 'Quantity must be greater than 0' });
        if (toUnits(t.unitPrice, 2) <= 0n) c.addIssue({ code: 'custom', path: [i, 'unitPrice'], message: 'Price must be greater than 0' });
        const key = q.toString();
        if (seen.has(key)) c.addIssue({ code: 'custom', path: [i, 'minQuantity'], message: 'Two slabs start at the same quantity' });
        seen.add(key);
      });
    }),
});
export type PriceTiersInput = z.infer<typeof priceTiersSchema>;
