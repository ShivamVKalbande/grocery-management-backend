import { Request, Response } from 'express';
import { AppError } from '../../middleware/error.middleware';
import { parseId, requireContext } from '../../utils/params';
import { canSeeCosts } from './costAccess';
import { shopsService } from './service';
import { adminListShopsSchema, adminUpdateShopSchema, createShopSchema, myNamesSchema, updateMyShopSchema } from './validation';

const adminId = (req: Request) => {
  if (!req.auth) throw new AppError(401, 'Not authenticated', 'UNAUTHENTICATED');
  return req.auth.userId;
};

type MyShop = NonNullable<Awaited<ReturnType<typeof shopsService.getMyShop>>>;

/**
 * The shop as the signed-in person may see it: the UPI ID only for owner and managers, whether purchase prices
 * show for them, and the languages product names show in for them.
 */
async function forPerson(ctx: ReturnType<typeof requireContext>, shop: MyShop) {
  const seesUpi = ctx.role === 'SHOP_OWNER' || ctx.role === 'SHOP_MANAGER';
  const { upiId, upiPayeeName, ...rest } = shop;
  return { ...rest, ...(seesUpi ? { upiId, upiPayeeName } : {}), youCanSeeCosts: await canSeeCosts(ctx), names: await shopsService.namesFor(ctx, shop) };
}

export const shopsController = {
  async create(req: Request, res: Response) {
    const input = createShopSchema.parse(req.body);
    const result = await shopsService.createShop(input, adminId(req));
    res.status(201).json(result);
  },

  async getMine(req: Request, res: Response) {
    const ctx = requireContext(req);
    const shop = await shopsService.getMyShop(ctx.shopId);
    res.json(shop ? await forPerson(ctx, shop) : shop);
  },

  async updateMine(req: Request, res: Response) {
    const ctx = requireContext(req);
    res.json(await forPerson(ctx, await shopsService.updateMyShop(ctx, updateMyShopSchema.parse(req.body))));
  },

  /** Anyone in the shop, customers too: their own product-name languages, or back to the shop's. */
  async setMyNames(req: Request, res: Response) {
    res.json(await shopsService.setMyNames(requireContext(req), myNamesSchema.parse(req.body)));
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
