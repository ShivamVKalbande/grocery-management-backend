import { Request } from 'express';
import { AppError } from '../middleware/error.middleware';

export type Ctx = NonNullable<Request['context']>;

export function parseId(value: unknown, name = 'id'): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new AppError(400, `Invalid ${name}`, 'VALIDATION_ERROR');
  }
  return n;
}

// The single place controllers read tenant identity from.
export function requireContext(req: Request): Ctx {
  if (!req.context) throw new AppError(403, 'Shop context missing', 'FORBIDDEN');
  return req.context;
}
