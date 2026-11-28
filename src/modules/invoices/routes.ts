import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { invoicesController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

// Customers can fetch their own order's invoice; staff/owner/manager can fetch any in the shop
// (service layer enforces the "own order" check for customers).
router.get('/:orderId', asyncHandler(c.getOne));

export default router;
