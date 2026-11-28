import { randomInt } from 'crypto';
import jwt from 'jsonwebtoken';
import { Db, pool } from '../../config/database';
import { env } from '../../config/env';
import { hashPassword } from '../../utils/password';

/**
 * Temporary passwords for accounts someone else creates (a customer added by the shop, a staff member,
 * a shop owner created by the platform admin):
 *   - random and different for every person, never a shared default like 123456
 *   - shown once to whoever made it; only the hash is stored
 *   - signing in with it gives no access to the shop: only a short-lived token to choose a new password
 *   - stops working after TEMP_PASSWORD_DAYS if unused; a new one can be made any time
 */
export const TEMP_PASSWORD_DAYS = 7;

// No look-alikes (0/O, 1/l/I), so it can be read out over the phone.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';

export function generateTempPassword(length = 8): string {
  let s = '';
  for (let i = 0; i < length; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  // At least one digit, so it never reads as a word.
  return /\d/.test(s) ? s : s.slice(0, -1) + String(randomInt(2, 10));
}

export interface IssuedTempPassword {
  tempPassword: string;
  tempPasswordExpiresAt: string;
}

/** Gives the user a new temporary password (replacing their current one) and returns it, once. */
export async function issueTempPassword(userId: number, db: Db = pool): Promise<IssuedTempPassword> {
  const tempPassword = generateTempPassword();
  const expires = new Date(Date.now() + TEMP_PASSWORD_DAYS * 24 * 60 * 60 * 1000);
  await db.query(
    'UPDATE users SET password_hash = :hash, must_change_password = TRUE, temp_password_expires_at = :expires WHERE id = :userId',
    { hash: await hashPassword(tempPassword), expires, userId }
  );
  return { tempPassword, tempPasswordExpiresAt: expires.toISOString() };
}

/** Hash + expiry for a new account's first temporary password, for code that inserts the user row itself. */
export async function newTempPassword(): Promise<IssuedTempPassword & { hash: string; expires: Date }> {
  const tempPassword = generateTempPassword();
  const expires = new Date(Date.now() + TEMP_PASSWORD_DAYS * 24 * 60 * 60 * 1000);
  return { tempPassword, tempPasswordExpiresAt: expires.toISOString(), hash: await hashPassword(tempPassword), expires };
}

// The "choose your new password" token: signed with the access secret but tagged with a purpose,
// so it can never be used as an access token (verifyAccessToken refuses anything with a purpose).
const PURPOSE = 'set_password';
export function signSetPasswordToken(userId: number): string {
  return jwt.sign({ purpose: PURPOSE, userId }, env.jwt.accessSecret, { expiresIn: '15m' });
}
export function verifySetPasswordToken(token: string): number | null {
  try {
    const p = jwt.verify(token, env.jwt.accessSecret) as { purpose?: string; userId?: number };
    return p.purpose === PURPOSE && typeof p.userId === 'number' ? p.userId : null;
  } catch {
    return null;
  }
}
