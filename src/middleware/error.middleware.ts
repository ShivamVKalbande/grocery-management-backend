import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code: string = 'APP_ERROR',
    /** Extra facts for the client, e.g. { existingId } for a duplicate. */
    public details?: Record<string, unknown>
  ) {
    super(message);
  }
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    return;
  }

  // Bad request bodies/queries: 400 with per-field details instead of a generic 500.
  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request data',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }

  // Database constraint violations map to client errors, not 500s.
  // PostgreSQL error codes: 23505 unique, 23503 foreign key, 23514 check, 22P02/22003 a value of the wrong kind or too big.
  const dbCode = (err as { code?: string } | null)?.code;
  const dbDetail = String((err as { detail?: string } | null)?.detail ?? '');
  if (dbCode === '23505') {
    res.status(409).json({ error: { code: 'DUPLICATE', message: 'A record with the same unique value already exists' } });
    return;
  }
  if (dbCode === '23503' && /is still referenced/.test(dbDetail)) {
    res.status(409).json({ error: { code: 'IN_USE', message: 'This record is referenced by other data and cannot be removed' } });
    return;
  }
  if (dbCode === '23503') {
    res.status(400).json({ error: { code: 'INVALID_REFERENCE', message: 'Referenced record does not exist' } });
    return;
  }
  if (dbCode === '23514' || dbCode === '22P02' || dbCode === '22003') {
    res.status(400).json({ error: { code: 'INVALID_VALUE', message: 'One of the values is not allowed here' } });
    return;
  }

  // eslint-disable-next-line no-console
  console.error('Unhandled error:', err);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
}

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `Route ${req.originalUrl} not found` } });
}
