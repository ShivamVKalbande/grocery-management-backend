import { z } from 'zod';

export const listCustomersQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  q: z.string().trim().max(100).optional(),
});
export const createCustomerSchema = z.object({
  name: z.string().trim().min(2).max(150),
  mobile: z.string().trim().min(10).max(15).optional(), // many customers have no phone, so this is optional
});
export type CreateCustomerInput = z.infer<typeof createCustomerSchema>;

export const lookupQuery = z.object({ q: z.string().trim().min(2).max(100) });

export type ListCustomersQuery = z.infer<typeof listCustomersQuery>;
