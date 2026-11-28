import { z } from 'zod';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const money = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,2})?$/, 'An amount like 1500 or 1500.50')
  .refine((v) => Number(v) > 0, 'More than 0');
const method = z.enum(['CASH', 'UPI', 'BANK']);
// The English of a ready-made category ("Electricity bill") or the shop's own words ("Diwali decoration").
const category = z.string().trim().min(1, 'What was it for?').max(100);
const note = z.string().trim().max(200).nullable().optional().transform((v) => (v === '' ? null : v));

export const monthQuery = z.object({ month: z.string().regex(MONTH, 'A month like 2026-11').optional() });

export const expenseSchema = z.object({
  category,
  amount: money,
  paidOn: z.string().regex(DATE, 'A date like 2026-11-27').optional(), // default: today
  method,
  note,
});
export type ExpenseInput = z.infer<typeof expenseSchema>;
export const expenseUpdateSchema = expenseSchema.partial().strict();

export const billSchema = z.object({
  name: z.string().trim().min(1, 'A name, like "Shop rent"').max(100),
  category,
  amount: money.nullable().optional(), // leave empty when it changes every month (electricity)
  dayOfMonth: z.coerce.number().int().min(1).max(28, 'Up to the 28th, so every month has that day'),
  method: method.nullable().optional(),
});
export type BillInput = z.infer<typeof billSchema>;
export const billUpdateSchema = billSchema.partial().extend({ active: z.boolean().optional() }).strict();

export const payBillSchema = z.object({
  month: z.string().regex(MONTH, 'The month this pays, like 2026-11'),
  amount: money,
  paidOn: z.string().regex(DATE).optional(),
  method,
  note,
});
export type PayBillInput = z.infer<typeof payBillSchema>;
