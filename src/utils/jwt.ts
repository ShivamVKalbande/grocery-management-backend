import jwt from 'jsonwebtoken';
import { env } from '../config/env';

/**
 * shopId is null for platform admins (they are not scoped to a shop).
 * For every other role it MUST be present — this claim is the sole
 * source of tenant scoping used by shopAuth.middleware.ts.
 */
export interface AccessTokenPayload {
  userId: number;
  role: 'PLATFORM_ADMIN' | 'SHOP_OWNER' | 'SHOP_MANAGER' | 'SHOP_STAFF' | 'CUSTOMER';
  shopId: number | null;
  customerId?: number; // present only when role === 'CUSTOMER'
}

export function signAccessToken(payload: AccessTokenPayload): string {
  const options: jwt.SignOptions = { expiresIn: env.jwt.accessExpiresIn as jwt.SignOptions['expiresIn'] };
  return jwt.sign(payload, env.jwt.accessSecret, options);
}

export function signRefreshToken(payload: { userId: number }): string {
  const options: jwt.SignOptions = { expiresIn: env.jwt.refreshExpiresIn as jwt.SignOptions['expiresIn'] };
  return jwt.sign(payload, env.jwt.refreshSecret, options);
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  const p = jwt.verify(token, env.jwt.accessSecret) as AccessTokenPayload & { purpose?: string };
  // Other tokens signed with the same secret (voice confirmations, "choose a new password") carry a purpose
  // and no role: they must never work as a sign-in.
  if (p.purpose !== undefined || typeof p.role !== 'string' || typeof p.userId !== 'number') throw new Error('Not an access token');
  return p;
}

export function verifyRefreshToken(token: string): { userId: number } {
  return jwt.verify(token, env.jwt.refreshSecret) as { userId: number };
}
