import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { parseId, requireContext } from '../../utils/params';
import { expensesService as s } from './service';
import { billSchema, billUpdateSchema, expenseSchema, expenseUpdateSchema, monthQuery, payBillSchema } from './validation';

const router = Router();
// What the shop spends is the owner's business information, like purchase prices: owner and managers.
router.use(authMiddleware, shopAuthMiddleware, requireRole('SHOP_OWNER', 'SHOP_MANAGER'));

router.get('/', asyncHandler(async (req, res) => res.json(await s.month(requireContext(req), monthQuery.parse(req.query).month)))); // ?month=2026-11
router.post('/', asyncHandler(async (req, res) => res.status(201).json(await s.create(requireContext(req), expenseSchema.parse(req.body)))));

// Monthly bills ('/bills' before '/:id').
router.get('/bills', asyncHandler(async (req, res) => res.json({ data: await s.listBills(requireContext(req)) })));
router.post('/bills', asyncHandler(async (req, res) => res.status(201).json(await s.createBill(requireContext(req), billSchema.parse(req.body)))));
router.patch('/bills/:billId', asyncHandler(async (req, res) => res.json(await s.updateBill(requireContext(req), parseId(req.params.billId, 'billId'), billUpdateSchema.parse(req.body)))));
router.post('/bills/:billId/pay', asyncHandler(async (req, res) => res.status(201).json(await s.payBill(requireContext(req), parseId(req.params.billId, 'billId'), payBillSchema.parse(req.body)))));

router.patch('/:id', asyncHandler(async (req, res) => res.json(await s.update(requireContext(req), parseId(req.params.id), expenseUpdateSchema.parse(req.body)))));
router.delete('/:id', asyncHandler(async (req, res) => {
  await s.remove(requireContext(req), parseId(req.params.id));
  res.status(204).end();
}));

export default router;
