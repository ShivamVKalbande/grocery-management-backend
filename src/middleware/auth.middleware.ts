import { NextFunction, Request, Response } from 'express';
import { AccessTokenPayload, verifyAccessToken } from '../utils/jwt';
import { AppError } from './error.middleware';

// Augment Express's Request so downstream handlers get typed access to req.auth.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AccessTokenPayload;
    }
  }
}

/**
 * Verifies the JWT and attaches the decoded payload to req.auth.
 * Does NOT do any shop scoping — that's shopAuth.middleware.ts's job.
 * Keeping these separate means routes that are legitimately shop-agnostic
 * (e.g. platform admin routes) can use authMiddleware alone.
 */
export function authMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new AppError(401, 'Missing or malformed Authorization header', 'UNAUTHENTICATED');
  }

  const token = header.slice('Bearer '.length);
  try {
    req.auth = verifyAccessToken(token);
    next();
  } catch {
    throw new AppError(401, 'Invalid or expired token', 'UNAUTHENTICATED');
  }
}
