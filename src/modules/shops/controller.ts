import { Request, Response } from 'express';
import { AppError } from '../../middleware/error.middleware';
import { parseId, requireContext } from '../../utils/params';
import { canSeeCosts } from './costAccess';
import { shopsService } from './service';
import { adminListShopsSchema, adminUpdateShopSchema, createShopSchema, updateMyShopSchema } from './validation';

const adminId = (req: Request) => {
  if (!req.auth) throw new AppError(401, 'Not authenticated', 'UNAUTHENTICATED');
  return req.auth.userId;
};

export const shopsController = {
  async create(req: Request, res: Response) {
    const input = createShopSchema.parse(req.body);
    const result = await shopsService.createShop(input, adminId(req));
    res.status(201).json(result);
  },

  async getMine(req: Request, res: Response) {
    const ctx = requireContext(req);
    const shop = await shopsService.getMyShop(ctx.shopId);
    // Tells the screens whether to show purchase prices to the person signed in.
    if (!shop) return res.json(shop);
    const seesUpi = ctx.role === 'SHOP_OWNER' || ctx.role === 'SHOP_MANAGER';
    const { upiId, upiPayeeName, ...rest } = shop;
    res.json({ ...rest, ...(seesUpi ? { upiId, upiPayeeName } : {}), youCanSeeCosts: await canSeeCosts(ctx) });
  },

  async updateMine(req: Request, res: Response) {
    const ctx = requireContext(req);
    res.json(await shopsService.updateMyShop(ctx, updateMyShopSchema.parse(req.body)));
  },

  async getPublic(req: Request, res: Response) {
    res.json(await shopsService.getPublicByCode(String(req.params.shopCode ?? '')));
  },

  async adminList(req: Request, res: Response) {
    res.json(await shopsService.adminList(adminListShopsSchema.parse(req.query)));
  },

  async adminGet(req: Request, res: Response) {
    res.json(await shopsService.adminGet(parseId(req.params.id)));
  },

  async adminUpdate(req: Request, res: Response) {
    res.json(await shopsService.adminUpdate(parseId(req.params.id), adminId(req), adminUpdateShopSchema.parse(req.body)));
  },

  async adminResetOwnerPassword(req: Request, res: Response) {
    res.json(await shopsService.adminResetOwnerPassword(parseId(req.params.id), adminId(req)));
  },

  async platformStats(_req: Request, res: Response) {
    res.json(await shopsService.platformStats());
  },
};
