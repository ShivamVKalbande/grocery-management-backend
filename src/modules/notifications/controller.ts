import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { notificationsService } from './service';
import { listNotificationsQuery } from './validation';

export const notificationsController = {
  async list(req: Request, res: Response) {
    const query = listNotificationsQuery.parse(req.query);
    res.json(await notificationsService.list(requireContext(req), query));
  },
  async markRead(req: Request, res: Response) {
    await notificationsService.markRead(requireContext(req), parseId(req.params.id));
    res.status(204).end();
  },
  async markAllRead(req: Request, res: Response) {
    await notificationsService.markAllRead(requireContext(req));
    res.status(204).end();
  },
};
