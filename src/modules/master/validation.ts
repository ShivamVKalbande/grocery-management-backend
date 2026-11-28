import { z } from 'zod';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v));

/** Product details only — a master item never has an MRP, price or stock. */
export const masterItemSchema = z.object({
  name: z.string().trim().min(1, 'Enter the name').max(150),
  nameHi: optionalText(150),
  nameMr: optionalText(150),
  brand: optionalText(80),
  categoryName: optionalText(100),
  unit: z.enum(['KG', 'LITER', 'PIECE', 'GRAM', 'ML']),
  sizeLabel: optionalText(40),
  // Another size of an existing master item (its id). The name and other details then follow that item.
  sizeOf: z.number().int().positive().nullable().optional(),
  keywords: optionalText(500),
  description: optionalText(2000),
});
export type MasterItemInput = z.infer<typeof masterItemSchema>;
export const masterItemUpdateSchema = masterItemSchema.partial();
export type MasterItemUpdate = z.infer<typeof masterItemUpdateSchema>;

export const listMasterQuery = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().trim().max(100).optional(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListMasterQuery = z.infer<typeof listMasterQuery>;

export const rejectSchema = z.object({ reason: z.string().trim().min(1, 'Say why, so the shop can fix it').max(255) });
export const mergeSchema = z.object({ intoId: z.number().int().positive() });
export const importMasterSchema = z.object({ csv: z.string().min(1).max(2_000_000), apply: z.boolean().default(false) });

const money = z.string().trim().regex(/^\d{1,8}(\.\d{1,2})?$/, 'An amount like 45 or 45.50');
const qty = z.string().trim().regex(/^\d{1,9}(\.\d{1,3})?$/, 'A quantity like 10 or 2.500');

/** A shop picking master items: its own code (optional), prices and stock for each. */
export const addFromMasterSchema = z.object({
  items: z
    .array(
      z.object({
        masterProductId: z.number().int().positive(),
        productCode: z.string().trim().min(1).max(50).optional(),
        categoryId: z.number().int().positive().nullable().optional(),
        mrp: money.nullable().optional(),
        purchasePrice: money.optional(), // staff who may not see costs leave it out
        sellingPrice: money,
        openingStock: qty.default('0'),
        minStockThreshold: qty.default('0'),
      })
    )
    .min(1, 'Pick at least one item')
    .max(100)
    .refine((items) => new Set(items.map((i) => i.masterProductId)).size === items.length, 'Each item only once'),
});
export type AddFromMasterInput = z.infer<typeof addFromMasterSchema>;
