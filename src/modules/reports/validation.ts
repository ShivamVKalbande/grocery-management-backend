import { z } from 'zod';

export const dateRangeQuery = z.object({
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
});
export type DateRangeQuery = z.infer<typeof dateRangeQuery>;

export const salesReportQuery = dateRangeQuery.extend({
  groupBy: z.enum(['day', 'month']).default('day'),
});
export type SalesReportQuery = z.infer<typeof salesReportQuery>;

export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
