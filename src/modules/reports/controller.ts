import { Request, Response } from 'express';
import { requireContext } from '../../utils/params';
import { reportsService } from './service';
import { dateRangeQuery, paginationQuery, salesReportQuery } from './validation';

export const reportsController = {
  async dashboard(req: Request, res: Response) {
    res.json(await reportsService.dashboard(requireContext(req)));
  },
  async profit(req: Request, res: Response) {
    res.json(await reportsService.profit(requireContext(req), salesReportQuery.parse(req.query)));
  },
  async payments(req: Request, res: Response) {
    const query = dateRangeQuery.parse(req.query);
    res.json(await reportsService.payments(requireContext(req), query));
  },
  async sales(req: Request, res: Response) {
    const query = salesReportQuery.parse(req.query);
    res.json(await reportsService.sales(requireContext(req), query));
  },
  async orders(req: Request, res: Response) {
    const query = dateRangeQuery.parse(req.query);
    res.json(await reportsService.orders(requireContext(req), query));
  },
  async inventoryTransactions(req: Request, res: Response) {
    const { page, limit } = paginationQuery.parse(req.query);
    res.json(await reportsService.inventoryTransactions(requireContext(req), page, limit));
  },
};
