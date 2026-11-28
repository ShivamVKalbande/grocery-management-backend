import { NextFunction, Request, Response } from 'express';
import { pool, RowDataPacket } from '../config/database';
import { AppError } from './error.middleware';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** The ONLY value repositories should ever use for shop scoping. */
      context?: { shopId: number; userId: number; role: string; customerId?: number };
    }
  }
}

const shopInactive = () =>
  new AppError(401, 'This shop is currently switched off on the platform. Please contact the shop or the platform administrator.', 'SHOP_INACTIVE');

async function resolveContext(req: Request): Promise<void> {
  if (!req.auth) {
    throw new AppError(401, 'Not authenticated', 'UNAUTHENTICATED');
  }
  if (req.auth.role === 'PLATFORM_ADMIN' || req.auth.shopId === null) {
    throw new AppError(403, 'This route requires a shop-scoped account', 'FORBIDDEN_NOT_SHOP_SCOPED');
  }

  let role: string = req.auth.role;

  if (req.auth.role !== 'CUSTOMER') {
    // A token lives for 15 minutes, but a team member can be deactivated or demoted sooner than that.
    // For anyone who works in the shop, the shop's own records are the source of truth on every request:
    // a deactivated person is refused immediately, and a demoted one immediately loses the old role's rights.
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.name AS role_name, s.status AS shop_status
       FROM shop_users su JOIN roles r ON r.id = su.role_id JOIN shops s ON s.id = su.shop_id
       WHERE su.shop_id = :shopId AND su.user_id = :userId AND su.status = 'ACTIVE' LIMIT 1`,
      { shopId: req.auth.shopId, userId: req.auth.userId }
    );
    if (!rows[0]) {
      throw new AppError(401, 'Your access to this shop has been removed. Please contact the shop owner.', 'ACCOUNT_DISABLED');
    }
    if (rows[0].shop_status !== 'ACTIVE') throw shopInactive();
    role = rows[0].role_name as string;
  } else {
    // Customers: the platform admin can switch a whole shop off, which must lock its customers out at once too.
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT c.status AS customer_status, s.status AS shop_status
       FROM customers c JOIN shops s ON s.id = c.shop_id
       WHERE c.id = :customerId AND c.shop_id = :shopId LIMIT 1`,
      { customerId: req.auth.customerId ?? 0, shopId: req.auth.shopId }
    );
    if (!rows[0] || rows[0].customer_status !== 'ACTIVE') {
      throw new AppError(401, 'This account is no longer active. Please contact the shop.', 'ACCOUNT_DISABLED');
    }
    if (rows[0].shop_status !== 'ACTIVE') throw shopInactive();
  }

  req.context = { shopId: req.auth.shopId, userId: req.auth.userId, role, customerId: req.auth.customerId };
}

/**
 * Must run after authMiddleware. Derives shopId from the verified JWT — never from req.params,
 * req.query, or req.body. Platform admins have no shopId and must use platformAdminOnly instead.
 */
export function shopAuthMiddleware(req: Request, _res: Response, next: NextFunction): void {
  resolveContext(req).then(() => next(), next);
}

export function platformAdminOnly(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.role !== 'PLATFORM_ADMIN') {
    throw new AppError(403, 'Platform admin access required', 'FORBIDDEN');
  }
  next();
}

/**
 * Role gate for shop-scoped routes, e.g. requireRole('SHOP_OWNER', 'SHOP_MANAGER').
 * Run after shopAuthMiddleware.
 */
export function requireRole(...allowed: string[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.context || !allowed.includes(req.context.role)) {
      throw new AppError(403, 'Insufficient permissions for this action', 'FORBIDDEN');
    }
    next();
  };
}
