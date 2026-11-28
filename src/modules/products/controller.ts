import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { productsService } from './service';
import {
  createDiscountSchema,
  createProductSchema,
  listProductsQuery,
  priceTiersSchema,
  updateProductSchema,
} from './validation';

export const productsController = {
  async list(req: Request, res: Response) {
    const query = listProductsQuery.parse(req.query);
    res.json(await productsService.list(requireContext(req), query));
  },
  async getOne(req: Request, res: Response) {
    res.json(await productsService.getOne(requireContext(req), parseId(req.params.id)));
  },
  async create(req: Request, res: Response) {
    const input = createProductSchema.parse(req.body);
    res.status(201).json(await productsService.create(requireContext(req), input));
  },
  async update(req: Request, res: Response) {
    const input = updateProductSchema.parse(req.body);
    res.json(await productsService.update(requireContext(req), parseId(req.params.id), input));
  },
  async remove(req: Request, res: Response) {
    await productsService.remove(requireContext(req), parseId(req.params.id));
    res.status(204).end();
  },
  async addDiscount(req: Request, res: Response) {
    const input = createDiscountSchema.parse(req.body);
    res.status(201).json(await productsService.addDiscount(requireContext(req), parseId(req.params.id), input));
  },
  async startWaitingPrice(req: Request, res: Response) {
    res.json(await productsService.startWaitingPrice(requireContext(req), parseId(req.params.id)));
  },
  async cancelWaitingPrice(req: Request, res: Response) {
    res.json(await productsService.cancelWaitingPrice(requireContext(req), parseId(req.params.id)));
  },
  async setPriceTiers(req: Request, res: Response) {
    res.json(await productsService.setPriceTiers(requireContext(req), parseId(req.params.id), priceTiersSchema.parse(req.body)));
  },
  async removeDiscount(req: Request, res: Response) {
    await productsService.removeDiscount(requireContext(req), parseId(req.params.id), parseId(req.params.discountId, 'discountId'));
    res.status(204).end();
  },
};
