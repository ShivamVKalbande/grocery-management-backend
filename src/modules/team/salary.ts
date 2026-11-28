import { Request, Response } from 'express';
import { z } from 'zod';
import { pool, RowDataPacket, ResultSetHeader } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { Ctx, parseId, requireContext } from '../../utils/params';
import { writeAuditLog } from '../audit/service';

/**
 * Staff details and salary — the owner's only. For each manager / staff member:
 *   - details: joining date, address, emergency contact, ID proof
 *   - salary: a monthly amount from a month onwards (a raise is a new amount from its month; older months keep theirs)
 *   - payments for a salary month: SALARY and ADVANCE paid out, BONUS added, DEDUCTION held back
 * For a month:  due = salary + bonuses − deductions;  paid = salary paid + advances;  balance = due − paid
 * (a positive balance is still to pay; negative means more was paid than due).
 */

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const money = z.string().trim().regex(/^\d{1,8}(\.\d{1,2})?$/, 'An amount like 12000 or 12000.50');
const text = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v === '' ? null : v));

export const profileSchema = z.object({
  joiningDate: z.string().regex(DATE, 'A date like 2026-04-01').nullable().optional(),
  address: text(255),
  emergencyContactName: text(100),
  emergencyContactPhone: z.string().trim().regex(/^(\d{10})?$/, '10 digits').nullable().optional().transform((v) => (v === '' ? null : v)),
  idProofType: text(40),
  idProofNumber: text(40),
  notes: text(500),
});
export const salarySchema = z.object({
  monthlyAmount: money,
  effectiveFrom: z.string().regex(MONTH, 'A month like 2026-04'),
  note: text(200),
});
export const paymentSchema = z
  .object({
    month: z.string().regex(MONTH, 'The salary month, like 2026-04'),
    kind: z.enum(['SALARY', 'ADVANCE', 'BONUS', 'DEDUCTION']),
    amount: money.refine((v) => Number(v) > 0, 'More than 0'),
    paidOn: z.string().regex(DATE, 'A date like 2026-05-01'),
    method: z.enum(['CASH', 'UPI', 'BANK']).nullable().optional(),
    note: text(200),
  })
  .refine((p) => p.kind === 'DEDUCTION' || !!p.method, { message: 'How was it paid: cash, UPI or bank?', path: ['method'] });
const monthQuery = z.object({ month: z.string().regex(MONTH, 'A month like 2026-04').optional() });

const firstOf = (month: string) => `${month}-01`;
const thisMonth = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 7); // India time

/** Only managers and staff of this shop (not the owner, not anyone from another shop). */
async function member(shopId: number, userId: number) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT u.id, u.name, u.mobile, r.name AS role, su.status FROM shop_users su JOIN users u ON u.id = su.user_id JOIN roles r ON r.id = su.role_id
     WHERE su.shop_id = :shopId AND su.user_id = :userId`,
    { shopId, userId }
  );
  const m = rows[0];
  if (!m || m.role === 'SHOP_OWNER') throw new AppError(404, 'Team member not found', 'MEMBER_NOT_FOUND');
  return m;
}

/** One row per member for a month: salary, bonuses, deductions, paid, balance. */
async function monthSummary(shopId: number, month: string, userId?: number) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT u.id AS user_id, u.name, r.name AS role, su.status,
       (SELECT s.monthly_amount FROM staff_salaries s WHERE s.shop_id = su.shop_id AND s.user_id = u.id AND s.effective_from <= :m::date
          ORDER BY s.effective_from DESC LIMIT 1) AS salary,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'BONUS'), 0) AS bonus,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'DEDUCTION'), 0) AS deduction,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'SALARY'), 0) AS salary_paid,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'ADVANCE'), 0) AS advances
     FROM shop_users su
     JOIN users u ON u.id = su.user_id JOIN roles r ON r.id = su.role_id
     LEFT JOIN salary_payments p ON p.shop_id = su.shop_id AND p.user_id = u.id AND p.month = :m::date
     WHERE su.shop_id = :shopId AND r.name <> 'SHOP_OWNER' ${userId ? 'AND u.id = :userId' : ''}
     GROUP BY u.id, u.name, r.name, r.id, su.status, su.shop_id
     ORDER BY su.status, r.id, u.name`,
    { shopId, m: firstOf(month), ...(userId ? { userId } : {}) }
  );
  const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
  const rupees = (c: number) => (c / 100).toFixed(2);
  return rows
    // A member who has left shows only if something happened that month.
    .filter((r) => r.status === 'ACTIVE' || cents(r.bonus) + cents(r.deduction) + cents(r.salary_paid) + cents(r.advances) > 0)
    .map((r) => {
      const due = cents(r.salary) + cents(r.bonus) - cents(r.deduction);
      const paid = cents(r.salary_paid) + cents(r.advances);
      return {
        userId: r.user_id as number,
        name: r.name as string,
        role: r.role as string,
        status: r.status as string,
        salary: r.salary as string | null, // null = no salary set yet
        bonus: rupees(cents(r.bonus)),
        deductions: rupees(cents(r.deduction)),
        salaryPaid: rupees(cents(r.salary_paid)),
        advances: rupees(cents(r.advances)),
        due: rupees(due),
        paid: rupees(paid),
        balance: rupees(due - paid),
      };
    });
}

const profileOut = (p: RowDataPacket | undefined) => ({
  joiningDate: p?.joining_date ?? null,
  address: p?.address ?? null,
  emergencyContactName: p?.emergency_contact_name ?? null,
  emergencyContactPhone: p?.emergency_contact_phone ?? null,
  idProofType: p?.id_proof_type ?? null,
  idProofNumber: p?.id_proof_number ?? null,
  notes: p?.notes ?? null,
});

export const salaryService = {
  async details(ctx: Ctx, userId: number) {
    const m = await member(ctx.shopId, userId);
    const [[profile]] = await pool.query<RowDataPacket[]>('SELECT * FROM staff_profiles WHERE shop_id = :shopId AND user_id = :userId', { shopId: ctx.shopId, userId });
    const [history] = await pool.query<RowDataPacket[]>(
      `SELECT id, monthly_amount, to_char(effective_from, 'YYYY-MM') AS effective_from, note, created_at FROM staff_salaries
       WHERE shop_id = :shopId AND user_id = :userId ORDER BY effective_from DESC`,
      { shopId: ctx.shopId, userId }
    );
    const now = thisMonth();
    const current = history.find((h) => (h.effective_from as string) <= now);
    return {
      member: { userId: m.id, name: m.name, mobile: m.mobile, role: m.role, status: m.status },
      profile: profileOut(profile),
      currentSalary: current?.monthly_amount ?? null,
      salaryHistory: history.map((h) => ({ id: h.id, monthlyAmount: h.monthly_amount, effectiveFrom: h.effective_from, note: h.note, createdAt: h.created_at })),
    };
  },

  async saveProfile(ctx: Ctx, userId: number, input: z.infer<typeof profileSchema>) {
    await member(ctx.shopId, userId);
    await pool.query(
      `INSERT INTO staff_profiles (shop_id, user_id, joining_date, address, emergency_contact_name, emergency_contact_phone, id_proof_type, id_proof_number, notes)
       VALUES (:shopId, :userId, :joiningDate, :address, :ecName, :ecPhone, :idType, :idNumber, :notes)
       ON CONFLICT (shop_id, user_id) DO UPDATE SET joining_date = EXCLUDED.joining_date, address = EXCLUDED.address,
         emergency_contact_name = EXCLUDED.emergency_contact_name, emergency_contact_phone = EXCLUDED.emergency_contact_phone,
         id_proof_type = EXCLUDED.id_proof_type, id_proof_number = EXCLUDED.id_proof_number, notes = EXCLUDED.notes`,
      {
        shopId: ctx.shopId, userId, joiningDate: input.joiningDate ?? null, address: input.address ?? null, ecName: input.emergencyContactName ?? null,
        ecPhone: input.emergencyContactPhone ?? null, idType: input.idProofType ?? null, idNumber: input.idProofNumber ?? null, notes: input.notes ?? null,
      }
    );
    return this.details(ctx, userId);
  },

  /** A salary from a month onwards. The same month again replaces that amount. */
  async setSalary(ctx: Ctx, userId: number, input: z.infer<typeof salarySchema>) {
    await member(ctx.shopId, userId);
    const before = (await this.details(ctx, userId)).currentSalary;
    await pool.query(
      `INSERT INTO staff_salaries (shop_id, user_id, monthly_amount, effective_from, note, created_by)
       VALUES (:shopId, :userId, :amount, :from::date, :note, :by)
       ON CONFLICT (shop_id, user_id, effective_from) DO UPDATE SET monthly_amount = EXCLUDED.monthly_amount, note = EXCLUDED.note`,
      { shopId: ctx.shopId, userId, amount: input.monthlyAmount, from: firstOf(input.effectiveFrom), note: input.note ?? null, by: ctx.userId }
    );
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'SET_SALARY', entityType: 'USER', entityId: userId, oldValues: { currentSalary: before }, newValues: input });
    return this.details(ctx, userId);
  },

  async removeSalary(ctx: Ctx, userId: number, id: number) {
    await member(ctx.shopId, userId);
    const [res] = await pool.query<ResultSetHeader>('DELETE FROM staff_salaries WHERE id = :id AND shop_id = :shopId AND user_id = :userId', { id, shopId: ctx.shopId, userId });
    if (res.affectedRows === 0) throw new AppError(404, 'Salary entry not found', 'NOT_FOUND');
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'REMOVE_SALARY', entityType: 'USER', entityId: userId, newValues: { salaryEntryId: id } });
    return this.details(ctx, userId);
  },

  async payments(ctx: Ctx, userId: number, month: string) {
    await member(ctx.shopId, userId);
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, kind, amount, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, method, note, created_at FROM salary_payments
       WHERE shop_id = :shopId AND user_id = :userId AND month = :m::date ORDER BY paid_on, id`,
      { shopId: ctx.shopId, userId, m: firstOf(month) }
    );
    const [summary] = await monthSummary(ctx.shopId, month, userId);
    return {
      month,
      summary: summary ?? null,
      data: rows.map((r) => ({ id: r.id, kind: r.kind, amount: r.amount, paidOn: r.paid_on, method: r.method, note: r.note, createdAt: r.created_at })),
    };
  },

  async addPayment(ctx: Ctx, userId: number, input: z.infer<typeof paymentSchema>) {
    await member(ctx.shopId, userId);
    const [res] = await pool.query<ResultSetHeader>(
      `INSERT INTO salary_payments (shop_id, user_id, month, kind, amount, paid_on, method, note, created_by)
       VALUES (:shopId, :userId, :m::date, :kind, :amount, :paidOn::date, :method, :note, :by)`,
      {
        shopId: ctx.shopId, userId, m: firstOf(input.month), kind: input.kind, amount: input.amount, paidOn: input.paidOn,
        method: input.kind === 'DEDUCTION' ? null : input.method ?? null, note: input.note ?? null, by: ctx.userId,
      }
    );
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'SALARY_PAYMENT', entityType: 'USER', entityId: userId, newValues: { paymentId: res.insertId, ...input } });
    return this.payments(ctx, userId, input.month);
  },

  async removePayment(ctx: Ctx, userId: number, id: number) {
    await member(ctx.shopId, userId);
    const [[row]] = await pool.query<RowDataPacket[]>(
      "SELECT kind, amount, to_char(month, 'YYYY-MM') AS month FROM salary_payments WHERE id = :id AND shop_id = :shopId AND user_id = :userId",
      { id, shopId: ctx.shopId, userId }
    );
    if (!row) throw new AppError(404, 'Payment not found', 'NOT_FOUND');
    await pool.query('DELETE FROM salary_payments WHERE id = :id', { id });
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'REMOVE_SALARY_PAYMENT', entityType: 'USER', entityId: userId, oldValues: { paymentId: id, ...row } });
    return this.payments(ctx, userId, row.month as string);
  },

  async summary(ctx: Ctx, month: string) {
    const data = await monthSummary(ctx.shopId, month);
    const sum = (k: 'due' | 'paid' | 'balance') => (data.reduce((a, r) => a + Math.round(Number(r[k]) * 100), 0) / 100).toFixed(2);
    return { month, data, totals: { due: sum('due'), paid: sum('paid'), balance: sum('balance') } };
  },
};

const uid = (req: Request) => parseId(req.params.userId, 'userId');
export const salaryController = {
  async summary(req: Request, res: Response) {
    res.json(await salaryService.summary(requireContext(req), monthQuery.parse(req.query).month ?? thisMonth()));
  },
  async details(req: Request, res: Response) {
    res.json(await salaryService.details(requireContext(req), uid(req)));
  },
  async saveProfile(req: Request, res: Response) {
    res.json(await salaryService.saveProfile(requireContext(req), uid(req), profileSchema.parse(req.body)));
  },
  async setSalary(req: Request, res: Response) {
    res.json(await salaryService.setSalary(requireContext(req), uid(req), salarySchema.parse(req.body)));
  },
  async removeSalary(req: Request, res: Response) {
    res.json(await salaryService.removeSalary(requireContext(req), uid(req), parseId(req.params.id)));
  },
  async payments(req: Request, res: Response) {
    res.json(await salaryService.payments(requireContext(req), uid(req), monthQuery.parse(req.query).month ?? thisMonth()));
  },
  async addPayment(req: Request, res: Response) {
    res.status(201).json(await salaryService.addPayment(requireContext(req), uid(req), paymentSchema.parse(req.body)));
  },
  async removePayment(req: Request, res: Response) {
    res.json(await salaryService.removePayment(requireContext(req), uid(req), parseId(req.params.id)));
  },
};
