import { pool, RowDataPacket } from '../../config/database';

export interface PaymentsSummaryRow extends RowDataPacket {
  method: 'CASH' | 'ONLINE';
  status: 'PENDING' | 'PAID' | 'FAILED';
  count: number;
  total: string;
}

export interface SalesPointRow extends RowDataPacket {
  period: string;
  orderCount: number;
  sales: string;
}

export interface OrderStatusCountRow extends RowDataPacket {
  status: string;
  count: number;
}

const ACTIVE_ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'];

export interface ProfitRow extends RowDataPacket {
  period?: string;
  product_name?: string;
  order_count?: number;
  quantity?: string;
  sales: string;
  costed_sales: string;
  cost: string;
  uncosted_lines: number;
}

// Cost per line = the purchase price recorded at the moment of sale x quantity, rounded to 2dp the same way
// the sale line itself is. Lines sold before a purchase price was known (cost_price NULL) are left out of
// cost and profit and counted separately, so profit is never silently overstated.
const COSTED_SALES = 'COALESCE(SUM(CASE WHEN oi.cost_price IS NOT NULL THEN oi.line_total END), 0)';
// cost_total = the exact cost from the stock batches the sale used (oldest first); older lines only have cost_price.
// packing_cost = what weighing out a little more (or less) than ordered cost the shop.
const COST = 'COALESCE(SUM(CASE WHEN oi.cost_price IS NOT NULL THEN COALESCE(oi.cost_total, ROUND(oi.cost_price * oi.quantity, 2)) + COALESCE(oi.packing_cost, 0) END), 0)';
const UNCOSTED = 'COALESCE(SUM(CASE WHEN oi.cost_price IS NULL THEN 1 ELSE 0 END), 0)';

export const reportsRepository = {
  async profitReport(shopId: number, dateFrom: Date | undefined, dateTo: Date | undefined, groupBy: 'day' | 'month') {
    const where: string[] = ['o.shop_id = :shopId', "o.status <> 'CANCELLED'"];
    const params: Record<string, unknown> = { shopId };
    if (dateFrom) {
      where.push('o.created_at >= :dateFrom');
      params.dateFrom = dateFrom;
    }
    if (dateTo) {
      where.push('o.created_at <= :dateTo');
      params.dateTo = dateTo;
    }
    const whereSql = where.join(' AND ');
    const periodExpr = groupBy === 'month' ? "to_char(o.created_at, 'YYYY-MM')" : "to_char(o.created_at, 'YYYY-MM-DD')";

    const [points] = await pool.query<ProfitRow[]>(
      `SELECT ${periodExpr} AS period, COUNT(DISTINCT o.id) AS order_count,
              COALESCE(SUM(oi.line_total), 0) AS sales, ${COSTED_SALES} AS costed_sales, ${COST} AS cost, ${UNCOSTED} AS uncosted_lines
       FROM orders o JOIN order_items oi ON oi.order_id = o.id
       WHERE ${whereSql} GROUP BY period ORDER BY period`,
      params as never
    );
    const [top] = await pool.query<ProfitRow[]>(
      `SELECT CONCAT_WS(' ', p.name, p.size_label) AS product_name, SUM(oi.quantity) AS quantity,
              COALESCE(SUM(oi.line_total), 0) AS sales, ${COSTED_SALES} AS costed_sales, ${COST} AS cost, ${UNCOSTED} AS uncosted_lines
       FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN products p ON p.id = oi.product_id
       WHERE ${whereSql} GROUP BY oi.product_id, p.name, p.size_label
       ORDER BY (${COSTED_SALES} - ${COST}) DESC, p.name LIMIT 10`,
      params as never
    );
    return { points, top };
  },

  async todaysProfit(shopId: number) {
    const [[row]] = await pool.query<RowDataPacket[]>(
      `SELECT ${COSTED_SALES} AS costed_sales, ${COST} AS cost, ${UNCOSTED} AS uncosted_lines
       FROM orders o JOIN order_items oi ON oi.order_id = o.id
       WHERE o.shop_id = :shopId AND o.created_at::date = CURRENT_DATE AND o.status <> 'CANCELLED'`,
      { shopId }
    );
    return row as { costed_sales: string; cost: string; uncosted_lines: number };
  },

  async paymentsSummary(shopId: number, dateFrom?: Date, dateTo?: Date): Promise<PaymentsSummaryRow[]> {
    const where: string[] = ['shop_id = :shopId'];
    const params: Record<string, unknown> = { shopId };
    if (dateFrom) {
      where.push('created_at >= :dateFrom');
      params.dateFrom = dateFrom;
    }
    if (dateTo) {
      where.push('created_at <= :dateTo');
      params.dateTo = dateTo;
    }
    const [rows] = await pool.query<PaymentsSummaryRow[]>(
      `SELECT method, status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
       FROM payments WHERE ${where.join(' AND ')}
       GROUP BY method, status`,
      params as never
    );
    return rows;
  },

  async dashboardStats(shopId: number) {
    const [[todaySales]] = await pool.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(grand_total), 0) AS sales, COUNT(*) AS "orderCount"
       FROM orders WHERE shop_id = :shopId AND created_at::date = CURRENT_DATE AND status <> 'CANCELLED'`,
      { shopId }
    );
    const [[pending]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM orders WHERE shop_id = :shopId AND status IN (${ACTIVE_ORDER_STATUSES.map((s) => `'${s}'`).join(',')})`,
      { shopId }
    );
    const [[completedToday]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM orders WHERE shop_id = :shopId AND status = 'COMPLETED' AND created_at::date = CURRENT_DATE`,
      { shopId }
    );
    const [[lowStock]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM inventory i JOIN products p ON p.id = i.product_id
       WHERE i.shop_id = :shopId AND p.deleted_at IS NULL AND i.current_stock <= p.min_stock_threshold`,
      { shopId }
    );
    const [[totalProducts]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM products WHERE shop_id = :shopId AND deleted_at IS NULL`,
      { shopId }
    );
    const [[totalCustomers]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM customers WHERE shop_id = :shopId AND status = 'ACTIVE'`,
      { shopId }
    );

    return {
      todaysSales: todaySales.sales as string,
      ...(await reportsRepository.todaysProfit(shopId).then((p) => ({ todaysCostedSales: p.costed_sales, todaysCost: p.cost, todaysUncostedLines: Number(p.uncosted_lines) }))),
      todaysOrders: Number(todaySales.orderCount),
      pendingOrders: Number(pending.n),
      completedOrdersToday: Number(completedToday.n),
      lowStockProducts: Number(lowStock.n),
      totalProducts: Number(totalProducts.n),
      totalCustomers: Number(totalCustomers.n),
    };
  },

  async salesReport(shopId: number, dateFrom: Date | undefined, dateTo: Date | undefined, groupBy: 'day' | 'month'): Promise<SalesPointRow[]> {
    const where: string[] = ['shop_id = :shopId', "status <> 'CANCELLED'"];
    const params: Record<string, unknown> = { shopId };
    if (dateFrom) {
      where.push('created_at >= :dateFrom');
      params.dateFrom = dateFrom;
    }
    if (dateTo) {
      where.push('created_at <= :dateTo');
      params.dateTo = dateTo;
    }
    // Always a plain string label — a bare DATE(...) comes back as a JS Date and serialises as a timestamp that can show the wrong day.
    const periodExpr = groupBy === 'month' ? "to_char(created_at, 'YYYY-MM')" : "to_char(created_at, 'YYYY-MM-DD')";
    const [rows] = await pool.query<SalesPointRow[]>(
      `SELECT ${periodExpr} AS period, COUNT(*) AS "orderCount", COALESCE(SUM(grand_total), 0) AS sales
       FROM orders WHERE ${where.join(' AND ')}
       GROUP BY period ORDER BY period`,
      params as never
    );
    return rows;
  },

  async orderStatusCounts(shopId: number, dateFrom?: Date, dateTo?: Date): Promise<OrderStatusCountRow[]> {
    const where: string[] = ['shop_id = :shopId'];
    const params: Record<string, unknown> = { shopId };
    if (dateFrom) {
      where.push('created_at >= :dateFrom');
      params.dateFrom = dateFrom;
    }
    if (dateTo) {
      where.push('created_at <= :dateTo');
      params.dateTo = dateTo;
    }
    const [rows] = await pool.query<OrderStatusCountRow[]>(
      `SELECT status, COUNT(*) AS count FROM orders WHERE ${where.join(' AND ')} GROUP BY status`,
      params as never
    );
    return rows;
  },

  async recentStockTransactions(shopId: number, page: number, limit: number) {
    const [countRows] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM inventory_transactions WHERE shop_id = :shopId', { shopId });
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT it.id, it.type, it.quantity, it.balance_after, it.reason, it.created_at, CONCAT_WS(' ', p.name, p.size_label) AS product_name
       FROM inventory_transactions it JOIN products p ON p.id = it.product_id
       WHERE it.shop_id = :shopId ORDER BY it.created_at DESC, it.id DESC LIMIT :limit OFFSET :offset`,
      { shopId, limit, offset: (page - 1) * limit }
    );
    return { rows, total: Number(countRows[0].n) };
  },
};
