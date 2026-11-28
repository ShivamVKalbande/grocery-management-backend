import { z } from 'zod';
import { percentString } from '../../utils/percent';

export const updateSettingsSchema = z.object({ staffMaxDiscountPercent: percentString }).strict();
export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;
