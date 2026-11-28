import jwt from 'jsonwebtoken';
import { env } from '../../config/env';

interface VoiceCommandTokenPayload<T> {
  purpose: 'voice_command';
  shopId: number;
  userId: number;
  command: T;
}

/**
 * The "Confirmation" step between parsing and execution is stateless: rather
 * than persisting a pending-command row, the parsed (and, where applicable,
 * product-resolved) command is signed into a short-lived token and handed
 * back to the client, which displays it as a confirmation prompt and POSTs
 * the token back to /voice/confirm to execute it. Reuses the JWT access
 * secret but tags the payload with a `purpose` so this can never be mistaken
 * for, or substituted by, a real access token.
 */
export function signCommandToken<T>(shopId: number, userId: number, command: T): string {
  const payload: VoiceCommandTokenPayload<T> = { purpose: 'voice_command', shopId, userId, command };
  return jwt.sign(payload, env.jwt.accessSecret, { expiresIn: '5m' });
}

export function verifyCommandToken<T>(token: string, shopId: number, userId: number): T {
  let decoded: VoiceCommandTokenPayload<T>;
  try {
    decoded = jwt.verify(token, env.jwt.accessSecret) as VoiceCommandTokenPayload<T>;
  } catch {
    throw new Error('EXPIRED_OR_INVALID');
  }
  if (decoded.purpose !== 'voice_command' || decoded.shopId !== shopId || decoded.userId !== userId) {
    throw new Error('TOKEN_MISMATCH');
  }
  return decoded.command;
}
