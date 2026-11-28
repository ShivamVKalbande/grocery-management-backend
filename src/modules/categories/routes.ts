import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { categoriesController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware); // every route below is tenant-scoped

// Everyone who works in the shop can build the catalogue customers see; customers cannot.
const manage = requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF');

router.get('/', asyncHandler(c.list)); // any role in the shop, customers included
router.post('/', manage, asyncHandler(c.create));
router.put('/:id', manage, asyncHandler(c.rename));
router.delete('/:id', manage, asyncHandler(c.remove));

export default router;
