import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { categoriesService } from './service';
import { categorySchema } from './validation';

export const categoriesController = {
  async list(req: Request, res: Response) {
    res.json({ data: await categoriesService.list(requireContext(req)) });
  },
  async create(req: Request, res: Response) {
    const input = categorySchema.parse(req.body);
    res.status(201).json(await categoriesService.create(requireContext(req), input));
  },
  async rename(req: Request, res: Response) {
    const input = categorySchema.parse(req.body);
    res.json(await categoriesService.rename(requireContext(req), parseId(req.params.id), input));
  },
  async remove(req: Request, res: Response) {
    await categoriesService.remove(requireContext(req), parseId(req.params.id));
    res.status(204).end();
  },
};
