import { z } from 'zod';

const memberRole = z.enum(['SHOP_MANAGER', 'SHOP_STAFF']); // a shop has one owner, created with the shop; it can't be handed out here

export const createMemberSchema = z.object({
  name: z.string().trim().min(2).max(150),
  mobile: z.string().trim().min(10).max(15),
  role: memberRole, // no password: they get a temporary one, shown once to the owner
});
export type CreateMemberInput = z.infer<typeof createMemberSchema>;

export const updateMemberSchema = z
  .object({
    role: memberRole.optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });
export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;
