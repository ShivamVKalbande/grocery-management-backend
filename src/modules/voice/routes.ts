import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { voiceController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

const vendor = requireRole('SHOP_OWNER', 'SHOP_MANAGER'); // price/product-creation voice ops; staff is read-only (stock query only, still routed through /command)
router.post('/command', vendor, asyncHandler(c.command));
router.post('/confirm', vendor, asyncHandler(c.confirm));

// Spoken product search ("show me sugar", "मला साखर दाखवा"): customers and the whole shop team. Read-only, shop-scoped,
// and through the normal product list, so staff still get no purchase prices.
router.post('/search', requireRole('CUSTOMER', 'SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF'), asyncHandler(c.search));

export default router;
