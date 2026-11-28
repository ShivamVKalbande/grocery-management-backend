import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { reportsController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware, requireRole('SHOP_OWNER', 'SHOP_MANAGER'));

router.get('/dashboard', asyncHandler(c.dashboard));
router.get('/payments', asyncHandler(c.payments));
router.get('/profit', asyncHandler(c.profit));
router.get('/sales', asyncHandler(c.sales));
router.get('/orders', asyncHandler(c.orders));
router.get('/inventory/transactions', asyncHandler(c.inventoryTransactions));

export default router;
