import { pool, RowDataPacket } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { addMoney, money, subtractMoney } from '../../utils/decimal';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { notificationsService } from '../notifications/service';
import { BillInput, ExpenseInput, PayBillInput } from './validation';

/**
 * Shop expenses: what the shop spends to run (electricity, rent, WiFi…), apart from buying stock (that is the cost
 * of goods, in the profit report already) and salaries (on the Salaries page). Owner and managers.
 *
 * Monthly bills: a bill that comes every month on a day (rent on the 5th). Each month it shows as due until paid;
 * paying it records an ordinary expense linked to that bill and month (once per month). A bill counts from the
 * month it was added if its day hadn't passed yet, otherwise from the next month (this month's was probably paid
 * already, outside the app).
 */

const monthStart = (month: string) => `${month}-01`;

async function currentMonth(): Promise<string> {
  const [[r]] = (await pool.query("SELECT to_char(CURRENT_DATE, 'YYYY-MM') AS m")) as unknown as [{ m: string }[]];
  return r.m;
}

async function previousMonth(month: string): Promise<string> {
  const [[r]] = (await pool.query("SELECT to_char((CAST(:start AS DATE) - INTERVAL '1 month'), 'YYYY-MM') AS m", { start: monthStart(month) })) as unknown as [
    { m: string }[],
  ];
  return r.m;
}

const toExpense = (r: RowDataPacket) => ({
  id: r.id as number,
  category: r.category as string,
  amount: r.amount as string,
  paidOn: r.paid_on as string,
  method: r.method as 'CASH' | 'UPI' | 'BANK',
  note: r.note as string | null,
  billId: (r.recurring_bill_id as number | null) ?? null,
  billMonth: r.bill_month ? String(r.bill_month).slice(0, 7) : null,
  recordedBy: (r.recorded_by as string | null) ?? null,
  createdAt: r.created_at,
});

const toBill = (r: RowDataPacket) => ({
  id: r.id as number,
  name: r.name as string,
  category: r.category as string,
  amount: (r.amount as string | null) ?? null,
  dayOfMonth: Number(r.day_of_month),
  method: (r.method as 'CASH' | 'UPI' | 'BANK' | null) ?? null,
  active: !!r.active,
});

// The first month a bill counts for (see above), as a DATE expression.
const FIRST_MONTH = `(date_trunc('month', b.created_at::date)
  + CASE WHEN EXTRACT(DAY FROM b.created_at::date) > b.day_of_month THEN INTERVAL '1 month' ELSE INTERVAL '0' END)::date`;

/** Monthly bills not yet paid for this month, with whether the day has passed. */
async function dueBills(shopId: number, month: string) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT b.*, (CAST(:start AS DATE) + (b.day_of_month - 1)) AS due_on,
            (SELECT e.amount FROM expenses e WHERE e.recurring_bill_id = b.id AND e.deleted_at IS NULL ORDER BY e.bill_month DESC LIMIT 1) AS last_paid
     FROM recurring_bills b
     WHERE b.shop_id = :shopId AND b.active AND ${FIRST_MONTH} <= CAST(:start AS DATE)
       AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.recurring_bill_id = b.id AND e.bill_month = CAST(:start AS DATE) AND e.deleted_at IS NULL)
     ORDER BY b.day_of_month, b.name`,
    { shopId, start: monthStart(month) }
  );
  const [[today]] = (await pool.query('SELECT CURRENT_DATE AS d')) as unknown as [{ d: string }[]];
  return rows.map((r) => ({
    ...toBill(r),
    dueOn: r.due_on as string,
    // late: the day has passed · today · upcoming
    state: (r.due_on < today.d ? 'LATE' : r.due_on === today.d ? 'TODAY' : 'UPCOMING') as 'LATE' | 'TODAY' | 'UPCOMING',
    lastPaid: (r.last_paid as string | null) ?? null, // a hint for bills whose amount changes
  }));
}

async function sumByCategory(shopId: number, month: string) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT category, SUM(amount) AS total, COUNT(*) AS n FROM expenses
     WHERE shop_id = :shopId AND deleted_at IS NULL
       AND paid_on >= CAST(:start AS DATE) AND paid_on < (CAST(:start AS DATE) + INTERVAL '1 month')
     GROUP BY category`,
    { shopId, start: monthStart(month) }
  );
  return new Map(rows.map((r) => [r.category as string, { total: money(String(r.total)), count: Number(r.n) }]));
}

/** Total spent in a date range (for the profit report and dashboard). Dates are the shop's calendar days. */
export async function expensesBetween(shopId: number, from: Date | string | undefined, to: Date | string | undefined): Promise<string> {
  const where = ['shop_id = :shopId', 'deleted_at IS NULL'];
  if (from) where.push('paid_on >= CAST(:from AS TIMESTAMPTZ)::date');
  if (to) where.push('paid_on <= CAST(:to AS TIMESTAMPTZ)::date');
  const [[r]] = (await pool.query(`SELECT COALESCE(SUM(amount), 0) AS t FROM expenses WHERE ${where.join(' AND ')}`, { shopId, from, to })) as unknown as [
    { t: string }[],
  ];
  return money(String(r.t));
}

/** Money paid out to the team in a date range: salary, advances and bonuses (a deduction is not money paid). */
export async function salariesPaidBetween(shopId: number, from: Date | string | undefined, to: Date | string | undefined): Promise<string> {
  const where = ['shop_id = :shopId', "kind IN ('SALARY', 'ADVANCE', 'BONUS')"];
  if (from) where.push('paid_on >= CAST(:from AS TIMESTAMPTZ)::date');
  if (to) where.push('paid_on <= CAST(:to AS TIMESTAMPTZ)::date');
  const [[r]] = (await pool.query(`SELECT COALESCE(SUM(amount), 0) AS t FROM salary_payments WHERE ${where.join(' AND ')}`, { shopId, from, to })) as unknown as [
    { t: string }[],
  ];
  return money(String(r.t));
}

async function assertNotFuture(date: string | undefined) {
  if (!date) return;
  const [[r]] = (await pool.query('SELECT CAST(:d AS DATE) > CURRENT_DATE AS future', { d: date })) as unknown as [{ future: boolean }[]];
  if (r.future) throw new AppError(400, 'The date can\'t be in the future', 'FUTURE_DATE');
}

export const expensesService = {
  /** One month: every expense, totals by category against last month, and the monthly bills still due. */
  async month(ctx: Ctx, month?: string) {
    const m = month ?? (await currentMonth());
    const last = await previousMonth(m);
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT e.*, u.name AS recorded_by FROM expenses e LEFT JOIN users u ON u.id = e.created_by
       WHERE e.shop_id = :shopId AND e.deleted_at IS NULL
         AND e.paid_on >= CAST(:start AS DATE) AND e.paid_on < (CAST(:start AS DATE) + INTERVAL '1 month')
       ORDER BY e.paid_on DESC, e.id DESC`,
      { shopId: ctx.shopId, start: monthStart(m) }
    );
    const now = await sumByCategory(ctx.shopId, m);
    const before = await sumByCategory(ctx.shopId, last);
    const categories = [...new Set([...now.keys(), ...before.keys()])];
    const byCategory = categories
      .map((c) => ({ category: c, total: now.get(c)?.total ?? '0.00', count: now.get(c)?.count ?? 0, lastMonth: before.get(c)?.total ?? '0.00' }))
      .sort((a, b) => Number(b.total) - Number(a.total) || Number(b.lastMonth) - Number(a.lastMonth));
    const total = [...now.values()].reduce((s, v) => addMoney(s, v.total), '0.00');
    const lastMonthTotal = [...before.values()].reduce((s, v) => addMoney(s, v.total), '0.00');
    return {
      month: m,
      total,
      lastMonthTotal,
      change: subtractMoney(total, lastMonthTotal),
      byCategory,
      expenses: rows.map(toExpense),
      due: await dueBills(ctx.shopId, m),
    };
  },

  async create(ctx: Ctx, input: ExpenseInput) {
    await assertNotFuture(input.paidOn);
    const [[r]] = (await pool.query(
      `INSERT INTO expenses (shop_id, category, amount, paid_on, method, note, created_by)
       VALUES (:shopId, :category, :amount, COALESCE(CAST(:paidOn AS DATE), CURRENT_DATE), :method, :note, :userId) RETURNING *`,
      { shopId: ctx.shopId, ...input, paidOn: input.paidOn ?? null, note: input.note ?? null, userId: ctx.userId }
    )) as unknown as [RowDataPacket[]];
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'EXPENSE_ADDED', entityType: 'EXPENSE', entityId: r.id, newValues: input });
    return toExpense(r);
  },

  async update(ctx: Ctx, id: number, input: Partial<ExpenseInput>) {
    await assertNotFuture(input.paidOn);
    const [found] = await pool.query<RowDataPacket[]>('SELECT * FROM expenses WHERE id = :id AND shop_id = :shopId AND deleted_at IS NULL', { id, shopId: ctx.shopId });
    if (found.length === 0) throw new AppError(404, 'Expense not found', 'NOT_FOUND');
    const sets: string[] = [];
    const COLUMN = { category: 'category', amount: 'amount', paidOn: 'paid_on', method: 'method', note: 'note' } as const;
    for (const k of Object.keys(COLUMN) as (keyof typeof COLUMN)[]) if (input[k] !== undefined) sets.push(`${COLUMN[k]} = :${k}`);
    if (sets.length === 0) return toExpense(found[0]);
    const [[r]] = (await pool.query(`UPDATE expenses SET ${sets.join(', ')}, updated_at = now() WHERE id = :id AND shop_id = :shopId RETURNING *`, {
      ...input,
      id,
      shopId: ctx.shopId,
    })) as unknown as [RowDataPacket[]];
    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'EXPENSE_UPDATED',
      entityType: 'EXPENSE',
      entityId: id,
      oldValues: { category: found[0].category, amount: found[0].amount, paidOn: found[0].paid_on, method: found[0].method, note: found[0].note },
      newValues: input,
    });
    return toExpense(r);
  },

  /** Removed, not erased (it stays in the audit trail). A monthly bill's payment removed makes that bill due again. */
  async remove(ctx: Ctx, id: number) {
    const [r] = await pool.query<RowDataPacket[]>(
      'UPDATE expenses SET deleted_at = now() WHERE id = :id AND shop_id = :shopId AND deleted_at IS NULL RETURNING category, amount, paid_on',
      { id, shopId: ctx.shopId }
    );
    if (r.length === 0) throw new AppError(404, 'Expense not found', 'NOT_FOUND');
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'EXPENSE_REMOVED', entityType: 'EXPENSE', entityId: id, oldValues: r[0] });
  },

  async listBills(ctx: Ctx) {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM recurring_bills WHERE shop_id = :shopId ORDER BY active DESC, day_of_month, name', {
      shopId: ctx.shopId,
    });
    return rows.map(toBill);
  },

  async createBill(ctx: Ctx, input: BillInput) {
    const [[r]] = (await pool.query(
      `INSERT INTO recurring_bills (shop_id, name, category, amount, day_of_month, method, created_by)
       VALUES (:shopId, :name, :category, :amount, :dayOfMonth, :method, :userId) RETURNING *`,
      { shopId: ctx.shopId, ...input, amount: input.amount ?? null, method: input.method ?? null, userId: ctx.userId }
    )) as unknown as [RowDataPacket[]];
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'MONTHLY_BILL_ADDED', entityType: 'MONTHLY_BILL', entityId: r.id, newValues: input });
    return toBill(r);
  },

  async updateBill(ctx: Ctx, id: number, input: Partial<BillInput> & { active?: boolean }) {
    const COLUMN = { name: 'name', category: 'category', amount: 'amount', dayOfMonth: 'day_of_month', method: 'method', active: 'active' } as const;
    const sets = (Object.keys(COLUMN) as (keyof typeof COLUMN)[]).filter((k) => input[k] !== undefined).map((k) => `${COLUMN[k]} = :${k}`);
    const [r] = await pool.query<RowDataPacket[]>(
      `UPDATE recurring_bills SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = :id AND shop_id = :shopId RETURNING *`,
      { ...input, id, shopId: ctx.shopId }
    );
    if (r.length === 0) throw new AppError(404, 'Monthly bill not found', 'NOT_FOUND');
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'MONTHLY_BILL_UPDATED', entityType: 'MONTHLY_BILL', entityId: id, newValues: input });
    return toBill(r[0]);
  },

  /** Pays a monthly bill for a month: an expense in its category, once per month. */
  async payBill(ctx: Ctx, billId: number, input: PayBillInput) {
    await assertNotFuture(input.paidOn);
    const [b] = await pool.query<RowDataPacket[]>('SELECT * FROM recurring_bills WHERE id = :billId AND shop_id = :shopId', { billId, shopId: ctx.shopId });
    if (b.length === 0) throw new AppError(404, 'Monthly bill not found', 'NOT_FOUND');
    try {
      const [[r]] = (await pool.query(
        `INSERT INTO expenses (shop_id, category, amount, paid_on, method, note, recurring_bill_id, bill_month, created_by)
         VALUES (:shopId, :category, :amount, COALESCE(CAST(:paidOn AS DATE), CURRENT_DATE), :method, :note, :billId, CAST(:billMonth AS DATE), :userId)
         RETURNING *`,
        {
          shopId: ctx.shopId,
          category: b[0].category,
          amount: input.amount,
          paidOn: input.paidOn ?? null,
          method: input.method,
          note: input.note ?? b[0].name,
          billId,
          billMonth: monthStart(input.month),
          userId: ctx.userId,
        }
      )) as unknown as [RowDataPacket[]];
      await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'MONTHLY_BILL_PAID', entityType: 'EXPENSE', entityId: r.id, newValues: { billId, ...input } });
      return toExpense(r);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new AppError(409, `${b[0].name} is already paid for this month`, 'ALREADY_PAID');
      throw err;
    }
  },
};

/**
 * Reminds the owner and managers on the day a monthly bill is due (or the first check after), once a month.
 * Run every hour by the server; safe to run as often as you like.
 */
export async function remindDueBills(): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `UPDATE recurring_bills b SET last_reminded_on = CURRENT_DATE
     WHERE b.active
       AND EXTRACT(DAY FROM CURRENT_DATE) >= b.day_of_month
       AND ${FIRST_MONTH} <= date_trunc('month', CURRENT_DATE)::date
       AND (b.last_reminded_on IS NULL OR b.last_reminded_on < date_trunc('month', CURRENT_DATE)::date)
       AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.recurring_bill_id = b.id AND e.bill_month = date_trunc('month', CURRENT_DATE)::date AND e.deleted_at IS NULL)
     RETURNING b.id, b.shop_id, b.name, b.amount`
  );
  for (const r of rows) {
    const [team] = await pool.query<RowDataPacket[]>(
      `SELECT su.user_id FROM shop_users su JOIN roles ro ON ro.id = su.role_id
       WHERE su.shop_id = :shopId AND su.status = 'ACTIVE' AND ro.name IN ('SHOP_OWNER', 'SHOP_MANAGER')`,
      { shopId: r.shop_id }
    );
    for (const t of team) {
      notificationsService.notifyTeamMember(
        r.shop_id,
        t.user_id,
        'BILL_DUE',
        'Bill due',
        `${r.name}${r.amount ? ` (₹${r.amount})` : ''} is due. Mark it paid under Expenses.`
      );
    }
  }
  return rows.length;
}
