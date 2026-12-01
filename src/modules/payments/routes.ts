import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { paymentsController as c } from './controller';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

// UPI straight to the shop. Only the owner or a manager confirms money arrived: they're the ones who can
// see the shop's UPI app. Staff can still take cash at the counter (mark-cash-paid).
const CHECKS_UPI = requireRole('SHOP_OWNER', 'SHOP_MANAGER');
router.get('/upi-waiting', CHECKS_UPI, asyncHandler(c.upiWaiting));
router.get('/:orderId/upi', asyncHandler(c.upiDetails)); // customer-only, enforced in the service
router.post('/:orderId/upi-paid', asyncHandler(c.customerSaysPaid)); // customer-only, enforced in the service
router.post('/:orderId/confirm-upi', CHECKS_UPI, asyncHandler(c.confirmUpi));
router.post('/:orderId/upi-not-received', CHECKS_UPI, asyncHandler(c.upiNotReceived));

router.post('/:orderId/initiate', asyncHandler(c.initiate)); // customer-only, enforced in the service
router.post('/:orderId/mark-cash-paid', requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF'), asyncHandler(c.markCashPaid));

export default router;
