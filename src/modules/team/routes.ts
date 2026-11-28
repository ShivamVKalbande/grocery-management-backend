import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { teamController as c } from './controller';
import { salaryController as sal } from './salary';

const router = Router();
// Owner only: who works in the shop, and what they may do, is the owner's decision.
router.use(authMiddleware, shopAuthMiddleware, requireRole('SHOP_OWNER'));

router.get('/', asyncHandler(c.list));
// Staff details and salary (owner only, like everything here). '/salaries' before '/:userId'.
router.get('/salaries', asyncHandler(sal.summary)); // ?month=2026-11 — everyone's salary, paid and balance
router.get('/:userId/details', asyncHandler(sal.details));
router.put('/:userId/profile', asyncHandler(sal.saveProfile));
router.post('/:userId/salary', asyncHandler(sal.setSalary));
router.delete('/:userId/salary/:id', asyncHandler(sal.removeSalary));
router.get('/:userId/payments', asyncHandler(sal.payments)); // ?month=2026-11
router.post('/:userId/payments', asyncHandler(sal.addPayment));
router.delete('/:userId/payments/:id', asyncHandler(sal.removePayment));
router.post('/', asyncHandler(c.add));
router.patch('/:userId', asyncHandler(c.update));
router.post('/:userId/temp-password', asyncHandler(c.newTempPassword)); // forgot password: a new temporary one

export default router;
