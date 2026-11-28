import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ordersController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

// No role gate here by design: customers place/view/cancel their own orders,
// staff/owner/manager view and progress all of the shop's orders — the
// service layer enforces exactly who can do what to which order.
router.post('/quote', asyncHandler(c.quote)); // price a cart exactly as checkout would; writes nothing
router.post('/', asyncHandler(c.checkout));
router.post('/counter', requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF'), asyncHandler(c.counterSale)); // staff entering an order for a customer
const TEAM = requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF');
router.get('/workload', TEAM, asyncHandler(c.workload)); // open orders per team member, least busy first
router.get('/', asyncHandler(c.list));
router.get('/:id', asyncHandler(c.getOne));
router.patch('/:id/status', asyncHandler(c.updateStatus));
router.patch('/:id/assign', TEAM, asyncHandler(c.assign)); // owner/manager: anyone; staff: take an unassigned one
router.put('/:id/packing', TEAM, asyncHandler(c.packing)); // actual weights packed (stock only; the bill is unchanged)

export default router;
