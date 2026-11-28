import { addMoney, money, percentOf, subtractMoney } from '../../utils/decimal';
import { Ctx } from '../../utils/params';
import { reportsRepository } from './repository';
import { pool } from '../../config/database';
import { expensesBetween, salariesPaidBetween } from '../expenses/service';

/**
 * Net profit = profit on goods (sales − what the stock cost) − expenses − salaries paid.
 * Salaries are the owner's only (Salaries page), so a manager sees "profit after expenses" without them.
 */
async function afterCosts(ctx: Ctx, grossProfit: string, from: Date | undefined, to: Date | undefined) {
  const expenses = await expensesBetween(ctx.shopId, from, to);
  const owner = ctx.role === 'SHOP_OWNER';
  const salaries = owner ? await salariesPaidBetween(ctx.shopId, from, to) : null;
  const afterExpenses = subtractMoney(grossProfit, expenses);
  return {
    expenses,
    salariesPaid: salaries, // null for managers
    profitAfterExpenses: afterExpenses,
    netProfit: salaries === null ? null : subtractMoney(afterExpenses, salaries),
  };
}
import { DateRangeQuery, SalesReportQuery } from './validation';

const ACTIVE_STATUSES = new Set(['PLACED', 'ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP']);

export const reportsService = {
  async dashboard(ctx: Ctx) {
    const { todaysCostedSales, todaysCost, ...rest } = await reportsRepository.dashboardStats(ctx.shopId);
    // This month so far, after expenses (and salaries, for the owner).
    const [[m]] = (await pool.query("SELECT date_trunc('month', now()) AS start")) as unknown as [{ start: Date }[]];
    const { points } = await reportsRepository.profitReport(ctx.shopId, m.start, undefined, 'month');
    const sales = points.reduce((s, r) => addMoney(s, money(String(r.sales))), '0.00');
    const gross = points.reduce((s, r) => addMoney(s, subtractMoney(money(String(r.costed_sales)), money(String(r.cost)))), '0.00');
    return {
      ...rest,
      todaysProfit: subtractMoney(money(String(todaysCostedSales)), money(String(todaysCost))),
      thisMonth: { sales, profit: gross, ...(await afterCosts(ctx, gross, m.start, undefined)) },
    };
  },

  async profit(ctx: Ctx, query: SalesReportQuery) {
    const { points, top } = await reportsRepository.profitReport(ctx.shopId, query.dateFrom, query.dateTo, query.groupBy);
    const sum = (rows: { [k: string]: unknown }[], key: string) => rows.reduce((acc, r) => addMoney(acc, money(String(r[key]))), '0.00');
    const shape = (r: { sales: string; costed_sales: string; cost: string; uncosted_lines: number }) => ({
      sales: money(String(r.sales)),
      cost: money(String(r.cost)),
      profit: subtractMoney(money(String(r.costed_sales)), money(String(r.cost))),
      uncostedLines: Number(r.uncosted_lines),
    });

    const costedSales = sum(points, 'costed_sales');
    const cost = sum(points, 'cost');
    const profit = subtractMoney(costedSales, cost);
    return {
      groupBy: query.groupBy,
      totals: {
        sales: sum(points, 'sales'),
        costedSales,
        cost,
        profit,
        // Profit as a share of the sales that have a known cost; null when there are none.
        marginPercent: percentOf(profit, costedSales),
        orders: points.reduce((n, r) => n + Number(r.order_count), 0),
        uncostedLines: points.reduce((n, r) => n + Number(r.uncosted_lines), 0),
        ...(await afterCosts(ctx, profit, query.dateFrom, query.dateTo)),
      },
      points: points.map((r) => ({ period: r.period as string, orderCount: Number(r.order_count), ...shape(r) })),
      topProducts: top.map((r) => ({ productName: r.product_name as string, quantity: String(r.quantity), ...shape(r) })),
    };
  },

  async payments(ctx: Ctx, query: DateRangeQuery) {
    const rows = await reportsRepository.paymentsSummary(ctx.shopId, query.dateFrom, query.dateTo);

    const summary = { cashSales: '0.00', onlineSales: '0.00', pendingAmount: '0.00', pendingCount: 0, successfulCount: 0 };
    const breakdown = rows.map((r) => ({ method: r.method, status: r.status, count: Number(r.count), total: r.total }));

    for (const r of rows) {
      if (r.status === 'PAID' && r.method === 'CASH') summary.cashSales = r.total;
      if (r.status === 'PAID' && r.method === 'ONLINE') summary.onlineSales = r.total;
      if (r.status === 'PENDING') {
        summary.pendingAmount = r.total;
        summary.pendingCount += Number(r.count);
      }
      if (r.status === 'PAID') summary.successfulCount += Number(r.count);
    }

    return { summary, breakdown };
  },

  async sales(ctx: Ctx, query: SalesReportQuery) {
    const rows = await reportsRepository.salesReport(ctx.shopId, query.dateFrom, query.dateTo, query.groupBy);
    const totalSales = rows.reduce((sum, r) => addMoney(sum, String(r.sales)), '0.00');
    const totalOrders = rows.reduce((sum, r) => sum + Number(r.orderCount), 0);
    return {
      groupBy: query.groupBy,
      totals: { sales: totalSales, orders: totalOrders },
      points: rows.map((r) => ({ period: r.period, orderCount: Number(r.orderCount), sales: r.sales })),
    };
  },

  async orders(ctx: Ctx, query: DateRangeQuery) {
    const rows = await reportsRepository.orderStatusCounts(ctx.shopId, query.dateFrom, query.dateTo);
    let total = 0;
    let completed = 0;
    let cancelled = 0;
    let pending = 0;
    for (const r of rows) {
      const n = Number(r.count);
      total += n;
      if (r.status === 'COMPLETED') completed += n;
      else if (r.status === 'CANCELLED') cancelled += n;
      else if (ACTIVE_STATUSES.has(r.status)) pending += n;
    }
    return { total, completed, cancelled, pending, byStatus: rows.map((r) => ({ status: r.status, count: Number(r.count) })) };
  },

  async inventoryTransactions(ctx: Ctx, page: number, limit: number) {
    const { rows, total } = await reportsRepository.recentStockTransactions(ctx.shopId, page, limit);
    return {
      data: rows.map((r: any) => ({
        id: r.id,
        productName: r.product_name,
        type: r.type,
        quantity: r.quantity,
        balanceAfter: r.balance_after,
        reason: r.reason,
        createdAt: r.created_at,
      })),
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  },
};
