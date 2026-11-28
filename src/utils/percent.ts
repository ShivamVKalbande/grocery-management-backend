import { z } from 'zod';
import { toUnits } from './decimal';

/** A percentage from 0 to 100 with up to 2 decimals. Accepts "5", "7.5", 7.5. */
export const percentString = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .pipe(
    z
      .string()
      .regex(/^\d{1,3}(\.\d{1,2})?$/, 'Enter a percentage with up to 2 decimals')
      .refine((v) => toUnits(v, 2) <= 10000n, 'A percentage cannot exceed 100')
  );
