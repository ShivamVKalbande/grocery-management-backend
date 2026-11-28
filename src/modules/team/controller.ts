import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { teamService } from './service';
import { createMemberSchema, updateMemberSchema } from './validation';

export const teamController = {
  async list(req: Request, res: Response) {
    res.json(await teamService.list(requireContext(req)));
  },
  async add(req: Request, res: Response) {
    res.status(201).json(await teamService.add(requireContext(req), createMemberSchema.parse(req.body)));
  },
  async newTempPassword(req: Request, res: Response) {
    res.json(await teamService.newTempPassword(requireContext(req), parseId(req.params.userId, 'userId')));
  },
  async update(req: Request, res: Response) {
    res.json(await teamService.update(requireContext(req), parseId(req.params.userId, 'userId'), updateMemberSchema.parse(req.body)));
  },
};
