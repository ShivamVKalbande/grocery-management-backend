import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { paymentsController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

router.post('/:orderId/initiate', asyncHandler(c.initiate)); // customer-only, enforced in the service
router.post('/:orderId/mark-cash-paid', requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF'), asyncHandler(c.markCashPaid));

export default router;
