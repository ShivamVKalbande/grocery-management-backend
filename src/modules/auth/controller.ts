import { Request, Response } from 'express';
import { authService } from './service';
import { customerRegisterSchema, loginSchema, refreshSchema, setPasswordSchema } from './validation';

export const authController = {
  async login(req: Request, res: Response) {
    const input = loginSchema.parse(req.body);
    const tokens = await authService.login(input);
    res.json(tokens);
  },

  async setPassword(req: Request, res: Response) {
    res.json(await authService.setPassword(setPasswordSchema.parse(req.body)));
  },

  async registerCustomer(req: Request, res: Response) {
    const input = customerRegisterSchema.parse(req.body);
    const tokens = await authService.registerCustomer(input);
    res.status(201).json(tokens);
  },

  async refresh(req: Request, res: Response) {
    const input = refreshSchema.parse(req.body);
    const result = await authService.refresh(input.refreshToken);
    res.json(result);
  },
};
