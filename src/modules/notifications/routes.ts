import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { notificationsController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

// Every shop-scoped role (including customers) reads its own scope only — enforced in the service.
router.get('/', asyncHandler(c.list));
router.patch('/read-all', asyncHandler(c.markAllRead));
router.patch('/:id/read', asyncHandler(c.markRead));

export default router;
