import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { inventoryService } from './service';
import { adjustStockSchema, countStockSchema, listTransactionsQuery } from './validation';

export const inventoryController = {
  async getForProduct(req: Request, res: Response) {
    res.json(await inventoryService.getForProduct(requireContext(req), parseId(req.params.productId, 'productId')));
  },
  async listLowStock(req: Request, res: Response) {
    res.json({ data: await inventoryService.listLowStock(requireContext(req)) });
  },
  async adjust(req: Request, res: Response) {
    const input = adjustStockSchema.parse(req.body);
    res.json(await inventoryService.adjust(requireContext(req), parseId(req.params.productId, 'productId'), input));
  },
  async countStock(req: Request, res: Response) {
    res.json(await inventoryService.countStock(requireContext(req), countStockSchema.parse(req.body)));
  },
  async listTransactions(req: Request, res: Response) {
    const { page, limit } = listTransactionsQuery.parse(req.query);
    res.json(await inventoryService.listTransactions(requireContext(req), parseId(req.params.productId, 'productId'), page, limit));
  },
};
