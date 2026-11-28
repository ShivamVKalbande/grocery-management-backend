import { Request, Response } from 'express';
import { requireContext } from '../../utils/params';
import { settingsService } from './service';
import { updateSettingsSchema } from './validation';

export const settingsController = {
  async get(req: Request, res: Response) {
    res.json(await settingsService.get(requireContext(req)));
  },
  async update(req: Request, res: Response) {
    res.json(await settingsService.update(requireContext(req), updateSettingsSchema.parse(req.body)));
  },
};
