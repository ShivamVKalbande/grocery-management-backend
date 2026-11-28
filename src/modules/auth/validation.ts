import { z } from 'zod';

export const loginSchema = z.object({
  mobile: z.string().min(10).max(15),
  password: z.string().min(6),
});

export const customerRegisterSchema = z.object({
  shopCode: z.string().min(3).max(30), // resolves shop_id server-side; client never sends shop_id directly
  name: z.string().min(2).max(150),
  mobile: z.string().min(10).max(15),
  email: z.string().email().optional(),
  password: z.string().min(6),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(10),
});

export const setPasswordSchema = z.object({
  setPasswordToken: z.string().min(10),
  newPassword: z.string().min(6, 'At least 6 characters').max(100),
});
export type SetPasswordInput = z.infer<typeof setPasswordSchema>;

export type LoginInput = z.infer<typeof loginSchema>;
export type CustomerRegisterInput = z.infer<typeof customerRegisterSchema>;
