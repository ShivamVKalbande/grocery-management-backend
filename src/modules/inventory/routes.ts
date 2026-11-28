import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { inventoryController as c } from './controller';
import { canSeeCosts } from '../shops/costAccess';
import { missingCosts } from './missingCosts';
import { requireContext, parseId } from '../../utils/params';
import { AppError } from '../../middleware/error.middleware';
import { z } from 'zod';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

const manage = requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF');

router.get('/low-stock', requireRole('SHOP_OWNER', 'SHOP_MANAGER'), asyncHandler(c.listLowStock));
router.post('/count', manage, asyncHandler(c.countStock));

// Costs to fill in: the owner and managers (and staff, if the owner lets staff see costs).
const costsOnly = asyncHandler(async (req, _res, next) => {
  if (!(await canSeeCosts(requireContext(req)))) throw new AppError(403, 'Only the owner or a manager can see purchase prices', 'COSTS_HIDDEN');
  next();
});
const fillSchema = z.object({ purchasePrice: z.string().regex(/^\d{1,8}(\.\d{1,2})?$/, 'Enter a price like 42 or 42.50') });
router.get('/missing-costs', manage, costsOnly, asyncHandler(async (req, res) => {
  res.json({ data: await missingCosts.list(requireContext(req).shopId) });
}));
router.get('/missing-costs/count', manage, asyncHandler(async (req, res) => {
  const ctx = requireContext(req);
  res.json({ count: (await canSeeCosts(ctx)) ? await missingCosts.count(ctx.shopId) : 0 });
}));
router.put('/batches/:batchId/cost', manage, costsOnly, asyncHandler(async (req, res) => {
  const { purchasePrice } = fillSchema.parse(req.body);
  res.json(await missingCosts.fill(requireContext(req), parseId(req.params.batchId, 'batchId'), purchasePrice));
}));
router.get('/:productId', manage, asyncHandler(c.getForProduct));
router.get('/:productId/transactions', manage, asyncHandler(c.listTransactions));
router.post('/:productId/adjust', manage, asyncHandler(c.adjust));

export default router;
