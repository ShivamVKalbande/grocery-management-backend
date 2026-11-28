import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { ordersService } from './service';
import { assignSchema, checkoutSchema, counterSaleSchema, listOrdersQuery, packingSchema, quoteSchema, updateStatusSchema } from './validation';
import { assignmentService } from './assignment';
import { recordPacking } from './packing';
import { pool, RowDataPacket } from '../../config/database';

export const ordersController = {
  async checkout(req: Request, res: Response) {
    const input = checkoutSchema.parse(req.body);
    res.status(201).json(await ordersService.checkout(requireContext(req), input));
  },
  async counterSale(req: Request, res: Response) {
    res.status(201).json(await ordersService.createCounterSale(requireContext(req), counterSaleSchema.parse(req.body)));
  },
  async workload(req: Request, res: Response) {
    res.json(await assignmentService.workload(requireContext(req)));
  },
  async assign(req: Request, res: Response) {
    const ctx = requireContext(req);
    const { userId } = assignSchema.parse(req.body);
    const [me] = await pool.query<RowDataPacket[]>('SELECT name FROM users WHERE id = :id', { id: ctx.userId });
    const orderId = parseId(req.params.id);
    await assignmentService.assign(ctx, orderId, userId, (me[0]?.name as string) ?? null);
    res.json(await ordersService.getOne(ctx, orderId));
  },
  async packing(req: Request, res: Response) {
    const ctx = requireContext(req);
    const orderId = parseId(req.params.id);
    await recordPacking(ctx, orderId, packingSchema.parse(req.body));
    res.json(await ordersService.getOne(ctx, orderId));
  },
  async quote(req: Request, res: Response) {
    res.json(await ordersService.quote(requireContext(req), quoteSchema.parse(req.body)));
  },
  async list(req: Request, res: Response) {
    const query = listOrdersQuery.parse(req.query);
    res.json(await ordersService.list(requireContext(req), query));
  },
  async getOne(req: Request, res: Response) {
    res.json(await ordersService.getOne(requireContext(req), parseId(req.params.id)));
  },
  async updateStatus(req: Request, res: Response) {
    const input = updateStatusSchema.parse(req.body);
    res.json(await ordersService.updateStatus(requireContext(req), parseId(req.params.id), input));
  },
};
