import { z } from 'zod';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v === undefined ? undefined : v === null || v === '' ? null : v));

const phone = z
  .string()
  .trim()
  .regex(/^[0-9+\-\s]{6,20}$/, 'Use digits only (spaces, + and - are fine)')
  .optional()
  .nullable()
  .or(z.literal(''))
  .transform((v) => (v === undefined ? undefined : v === null || v === '' ? null : v));

export const createShopSchema = z.object({
  shopName: z.string().trim().min(2).max(150),
  shopCode: z.string().trim().min(3).max(30).regex(/^[A-Z0-9]+$/, 'Use uppercase letters/digits, e.g. SHIV001'),
  address: optionalText(255),
  phone,
  ownerName: z.string().trim().min(2).max(150),
  ownerMobile: z.string().trim().min(10).max(15),
  // No password: the owner gets a temporary one, shown once to the admin, and chooses their own on first sign-in.
});

/** name@handle — letters, digits, dot, dash, underscore before the @; letters and digits after it. */
export const UPI_ID = /^[a-z0-9][a-z0-9._-]{1,99}@[a-z][a-z0-9]{1,49}$/;

export const NAME_LANGUAGE = z.enum(['en', 'hi', 'mr']);
export const SECOND_NAME_LANGUAGE = z.enum(['en', 'hi', 'mr', 'none']);

/** A person's own choice of name languages, or back to the shop's default. */
export const myNamesSchema = z.union([
  z.object({ followShop: z.literal(true) }).strict(),
  z
    .object({ main: NAME_LANGUAGE, second: SECOND_NAME_LANGUAGE })
    .strict()
    .refine((v) => v.main !== v.second, { message: 'Choose a different language for the second name, or none', path: ['second'] }),
]);

/** What the shop owner can change about their own shop. The shop code is fixed: it's in every QR code and order number. */
const percent = z.string().trim().regex(/^\d{1,2}(\.\d{1,2})?$/, 'A percentage like 1 or 0.5').refine((v) => Number(v) <= 20, 'At most 20%');

export const updateMyShopSchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    address: optionalText(255),
    phone,
    // Weighed goods: how far the packed weight may be from the ordered one, in % (e.g. 1 = 10 g per kg).
    weighTolerancePercent: percent.optional(),
    // Give each new customer order to the least busy staff member.
    autoAssignOrders: z.boolean().optional(),
    // Let staff see and enter purchase prices (owner and managers always can).
    staffCanSeeCosts: z.boolean().optional(),
    // Online payment by UPI straight to the shop (e.g. shivgrocery@okaxis). Empty removes it.
    upiId: z
      .string()
      .trim()
      .toLowerCase()
      .max(100)
      .regex(UPI_ID, 'A UPI ID looks like name@bank, e.g. shivgrocery@okaxis')
      .optional()
      .nullable()
      .or(z.literal(''))
      .transform((v) => (v === undefined ? undefined : v === null || v === '' ? null : v)),
    // The name the customer's UPI app shows before they pay. Defaults to the shop name.
    upiPayeeName: optionalText(100),
    // Product names: the main language and the smaller second name ('none' = no second name).
    nameLanguage: NAME_LANGUAGE.optional(),
    secondNameLanguage: SECOND_NAME_LANGUAGE.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

/** Platform admin: the same details plus switching the whole shop on or off. */
export const adminUpdateShopSchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    address: optionalText(255),
    phone,
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

export const adminListShopsSchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});


export type CreateShopInput = z.infer<typeof createShopSchema>;
export type UpdateMyShopInput = z.infer<typeof updateMyShopSchema>;
export type AdminUpdateShopInput = z.infer<typeof adminUpdateShopSchema>;
