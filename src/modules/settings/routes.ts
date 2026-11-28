import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { settingsController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

router.get('/', requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF'), asyncHandler(c.get));
router.patch('/', requireRole('SHOP_OWNER'), asyncHandler(c.update)); // how much staff may discount is the owner's decision

export default router;
