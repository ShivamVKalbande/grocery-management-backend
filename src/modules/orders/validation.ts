import { z } from 'zod';
import { positiveQuantity } from '../../utils/validators';

export const checkoutItemSchema = z.object({
  productId: z.number().int().positive(),
  quantity: positiveQuantity,
});

export const checkoutSchema = z.object({
  items: z.array(checkoutItemSchema).min(1, 'Cart cannot be empty'),
  paymentMethod: z.enum(['CASH', 'ONLINE']),
});
export type CheckoutInput = z.infer<typeof checkoutSchema>;

// Workflow per the spec: PLACED -> ACCEPTED -> PREPARING -> READY_FOR_PICKUP -> COMPLETED, or CANCELLED.
// Shop staff entering an order themselves. customerId omitted = an anonymous walk-in. Prices are never accepted.
export const counterSaleSchema = z.object({
  customerId: z.number().int().positive().optional(),
  items: z.array(checkoutItemSchema).min(1, 'Add at least one product'),
  paidNow: z.boolean().default(false),
});
export type CounterSaleInput = z.infer<typeof counterSaleSchema>;

// Price a cart without placing it. customerId is only honoured for shop staff (a customer is always priced as themselves).
export const quoteSchema = z.object({
  customerId: z.number().int().positive().optional(),
  items: z.array(checkoutItemSchema).min(1).max(200),
});
export type QuoteInput = z.infer<typeof quoteSchema>;

export const orderStatusSchema = z.enum([
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'READY_FOR_PICKUP',
  'COMPLETED',
  'CANCELLED',
]);

export const updateStatusSchema = z.object({
  status: orderStatusSchema,
  note: z.string().trim().max(255).optional(),
});
export type UpdateStatusInput = z.infer<typeof updateStatusSchema>;

export const listOrdersQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: orderStatusSchema.optional(),
  // Shop staff: "me" = assigned to me, "none" = nobody yet, or a team member's user id.
  assigned: z.union([z.enum(['me', 'none']), z.coerce.number().int().positive()]).optional(),
});
export type ListOrdersQuery = z.infer<typeof listOrdersQuery>;

export const assignSchema = z.object({ userId: z.number().int().positive().nullable() });

// What was actually weighed out, per product. The bill keeps the ordered quantity.
export const packingSchema = z.object({
  items: z.array(z.object({ productId: z.number().int().positive(), packedQuantity: positiveQuantity })).min(1).max(200),
  approveOverLimit: z.boolean().optional(), // owner / manager only: accept a difference beyond the allowed one
});
export type PackingInput = z.infer<typeof packingSchema>;
