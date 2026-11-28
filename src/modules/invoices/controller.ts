import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { invoicesService } from './service';

export const invoicesController = {
  async getOne(req: Request, res: Response) {
    res.json(await invoicesService.getOne(requireContext(req), parseId(req.params.orderId, 'orderId')));
  },
};
