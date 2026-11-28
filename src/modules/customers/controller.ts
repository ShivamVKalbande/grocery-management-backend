import { Request, Response } from 'express';
import { parseId, requireContext } from '../../utils/params';
import { customersService } from './service';
import { createCustomerSchema, listCustomersQuery, lookupQuery } from './validation';

export const customersController = {
  async me(req: Request, res: Response) {
    res.json(await customersService.me(requireContext(req)));
  },
  async giveLogin(req: Request, res: Response) {
    res.json(await customersService.giveLogin(requireContext(req), parseId(req.params.id)));
  },

  async create(req: Request, res: Response) {
    res.status(201).json(await customersService.addWalkIn(requireContext(req), createCustomerSchema.parse(req.body)));
  },
  async lookup(req: Request, res: Response) {
    res.json(await customersService.lookup(requireContext(req), lookupQuery.parse(req.query).q));
  },
  async list(req: Request, res: Response) {
    res.json(await customersService.list(requireContext(req), listCustomersQuery.parse(req.query)));
  },
};
