import { Request, Response, Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { platformAdminOnly, requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { parseId, requireContext } from '../../utils/params';
import { asyncHandler } from '../../utils/asyncHandler';
import { masterBulkService } from './bulk';
import { masterService } from './service';
import { importMasterSchema, listMasterQuery, masterItemSchema, masterItemUpdateSchema, mergeSchema, rejectSchema } from './validation';

const router = Router();
// Anyone who builds the shop's catalogue may browse the master list and suggest items; customers never see it.
const SHOP = [authMiddleware, shopAuthMiddleware, requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF')];
const ADMIN = [authMiddleware, platformAdminOnly];
const id = (req: Request) => parseId(req.params.id);
const adminId = (req: Request) => req.auth!.userId;

// ── Platform admin (before '/:id') ──
router.get('/admin', ...ADMIN, asyncHandler(async (req: Request, res: Response) => res.json(await masterService.adminList(listMasterQuery.parse(req.query)))));
router.post('/admin', ...ADMIN, asyncHandler(async (req, res) => res.status(201).json(await masterService.adminCreate(adminId(req), masterItemSchema.parse(req.body)))));
router.get('/admin/template', ...ADMIN, asyncHandler(async (_req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="master-products-template.csv"');
  res.send('﻿' + masterBulkService.template());
}));
router.post('/admin/import', ...ADMIN, asyncHandler(async (req, res) => {
  const { csv, apply } = importMasterSchema.parse(req.body);
  res.json(await masterBulkService.import(adminId(req), csv, apply));
}));
router.put('/admin/:id', ...ADMIN, asyncHandler(async (req, res) => res.json(await masterService.adminUpdate(id(req), masterItemUpdateSchema.parse(req.body)))));
router.post('/admin/:id/approve', ...ADMIN, asyncHandler(async (req, res) => res.json(await masterService.approve(adminId(req), id(req)))));
router.post('/admin/:id/reject', ...ADMIN, asyncHandler(async (req, res) => res.json(await masterService.reject(adminId(req), id(req), rejectSchema.parse(req.body).reason))));
router.post('/admin/:id/merge', ...ADMIN, asyncHandler(async (req, res) => res.json(await masterService.merge(id(req), mergeSchema.parse(req.body).intoId))));
router.delete('/admin/:id', ...ADMIN, asyncHandler(async (req, res) => {
  await masterService.adminRemove(id(req));
  res.status(204).end();
}));

// ── Shop team ──
router.get('/', ...SHOP, asyncHandler(async (req, res) => res.json(await masterService.listForShop(requireContext(req).shopId, listMasterQuery.parse(req.query)))));
router.post('/', ...SHOP, asyncHandler(async (req, res) => {
  const ctx = requireContext(req);
  res.status(201).json(await masterService.suggest(ctx.shopId, ctx.userId, masterItemSchema.parse(req.body)));
}));
router.put('/:id', ...SHOP, asyncHandler(async (req, res) => res.json(await masterService.updateOwn(requireContext(req).shopId, id(req), masterItemUpdateSchema.parse(req.body)))));

export default router;
