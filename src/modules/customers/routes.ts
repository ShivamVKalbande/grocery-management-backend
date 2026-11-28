import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { customersController as c } from './controller';
import { customerDiscountsController as d } from './discounts';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

router.get('/me', requireRole('CUSTOMER'), asyncHandler(c.me)); // a customer's own profile + their one shop
router.get('/me/discounts', requireRole('CUSTOMER'), asyncHandler(d.mine)); // the discounts the shop has given this customer
const VENDOR = requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF');
router.get('/lookup', VENDOR, asyncHandler(c.lookup)); // find a customer to bill (a few matches, never the full list)
router.get('/', requireRole('SHOP_OWNER', 'SHOP_MANAGER'), asyncHandler(c.list)); // the shop's customer list with spend
router.post('/', VENDOR, asyncHandler(c.create)); // add a customer who has no phone/account

// Discounts for one customer: owner and manager (the same people who see the customer list and spend).
const MANAGE = requireRole('SHOP_OWNER', 'SHOP_MANAGER');
router.get('/:id/discounts', MANAGE, asyncHandler(d.list));
router.post('/:id/discounts', MANAGE, asyncHandler(d.add));
router.delete('/:id/discounts/:discountId', MANAGE, asyncHandler(d.remove));
// A temporary password for this customer (first sign-in, or they forgot theirs). Owner and manager.
router.post('/:id/temp-password', MANAGE, asyncHandler(c.giveLogin));

export default router;
