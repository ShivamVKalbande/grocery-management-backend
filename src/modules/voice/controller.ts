import { Request, Response } from 'express';
import { requireContext } from '../../utils/params';
import { voiceService } from './service';
import { voiceCommandSchema, voiceConfirmSchema } from './validation';

export const voiceController = {
  async command(req: Request, res: Response) {
    const input = voiceCommandSchema.parse(req.body);
    res.json(await voiceService.interpretVendorCommand(requireContext(req), input.text));
  },
  async confirm(req: Request, res: Response) {
    const input = voiceConfirmSchema.parse(req.body);
    res.json(await voiceService.confirm(requireContext(req), input.confirmationToken));
  },
  async search(req: Request, res: Response) {
    const input = voiceCommandSchema.parse(req.body);
    res.json(await voiceService.customerSearch(requireContext(req), input.text));
  },
};
