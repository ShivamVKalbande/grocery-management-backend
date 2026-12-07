import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { platformAdminOnly, requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { shopsController as c } from './controller';

const router = Router();
const ADMIN = [authMiddleware, platformAdminOnly];

// Public — the shop behind a registration link, QR code or typed shop code. No auth (pre-login by definition);
// only name/code/address/phone are returned. There is deliberately no public list of all shops: customers
// never pick a shop, and a list would hand every competitor's name to anyone who asks.
router.get('/public/:shopCode', asyncHandler(c.getPublic));

// Any shop-scoped user (owner/manager/staff/customer) reading their own shop's info; only the owner edits it.
router.get('/me', authMiddleware, shopAuthMiddleware, asyncHandler(c.getMine));
router.put('/me/names', authMiddleware, shopAuthMiddleware, asyncHandler(c.setMyNames)); // everyone, customers too
router.patch('/me', authMiddleware, shopAuthMiddleware, requireRole('SHOP_OWNER'), asyncHandler(c.updateMine));

// Platform admin only.
router.get('/stats', ...ADMIN, asyncHandler(c.platformStats));
router.get('/', ...ADMIN, asyncHandler(c.adminList));
router.post('/', ...ADMIN, asyncHandler(c.create));
router.get('/:id', ...ADMIN, asyncHandler(c.adminGet));
router.patch('/:id', ...ADMIN, asyncHandler(c.adminUpdate));
router.post('/:id/owner-password', ...ADMIN, asyncHandler(c.adminResetOwnerPassword));

export default router;
