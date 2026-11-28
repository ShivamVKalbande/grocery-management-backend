import { Request, Response } from 'express';
import { z } from 'zod';
import { pool, ResultSetHeader, RowDataPacket } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { toUnits } from '../../utils/decimal';
import { Ctx, parseId, requireContext } from '../../utils/params';
import { moneyString } from '../../utils/validators';
import { writeAuditLog } from '../audit/service';
import { ANONYMOUS_CUSTOMER_NAME } from './repository';

/**
 * Discounts the shop gives ONE customer: either a percentage off everything, or a percentage / ₹ per unit off one
 * product. They apply wherever that customer is priced (their app, a counter sale billed to them) and nowhere else.
 * At checkout the customer gets the single best of these and the product's own offers; they never add up.
 */

export const createCustomerDiscountSchema = z
  .object({
    productId: z.number().int().positive().nullable().optional(), // null / absent = every product
    discountType: z.enum(['PERCENT', 'FLAT']),
    value: moneyString,
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    note: z.string().trim().max(150).optional(),
  })
  .superRefine((v, c) => {
    if (!/^\d+(\.\d{1,2})?$/.test(v.value)) return; // bad format: already reported by the field's own check
    const units = toUnits(v.value, 2);
    if (units <= 0n) c.addIssue({ code: 'custom', path: ['value'], message: 'Discount must be greater than 0' });
    if (v.discountType === 'PERCENT' && units > 10000n) c.addIssue({ code: 'custom', path: ['value'], message: 'Percent discount cannot exceed 100' });
    if (!v.productId && v.discountType === 'FLAT') {
      c.addIssue({ code: 'custom', path: ['discountType'], message: 'A discount on every product must be a percentage (₹ off only makes sense for one product)' });
    }
    if (v.startsAt && v.endsAt && v.endsAt < v.startsAt) c.addIssue({ code: 'custom', path: ['endsAt'], message: 'Ends before it starts' });
  });
type CreateInput = z.infer<typeof createCustomerDiscountSchema>;

interface Row extends RowDataPacket {
  id: number;
  product_id: number | null;
  product_name: string | null;
  product_unit: string | null;
  discount_type: 'PERCENT' | 'FLAT';
  value: string;
  starts_at: Date | null;
  ends_at: Date | null;
  note: string | null;
  created_at: Date;
  is_active: number;
}

const SELECT = `SELECT d.id, d.product_id, CONCAT_WS(' ', p.name, p.size_label) AS product_name, p.unit AS product_unit, d.discount_type, d.value, d.starts_at, d.ends_at,
                       d.note, d.created_at,
                       ((d.starts_at IS NULL OR d.starts_at <= NOW()) AND (d.ends_at IS NULL OR d.ends_at >= NOW()) AND (p.id IS NULL OR p.deleted_at IS NULL)) AS is_active
                FROM customer_discounts d LEFT JOIN products p ON p.id = d.product_id AND p.shop_id = d.shop_id`;

const toPublic = (r: Row, forCustomer = false) => ({
  id: r.id,
  product: r.product_id ? { id: r.product_id, name: r.product_name, unit: r.product_unit } : null,
  discountType: r.discount_type,
  value: r.value,
  startsAt: r.starts_at,
  endsAt: r.ends_at,
  isActive: !!r.is_active,
  // The shop's private note ("regular since 2019") is for staff only.
  ...(forCustomer ? {} : { note: r.note, createdAt: r.created_at }),
});

async function findCustomer(shopId: number, customerId: number) {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT id, name, user_id, mobile FROM customers WHERE id = :customerId AND shop_id = :shopId LIMIT 1', { shopId, customerId });
  if (!rows[0]) throw new AppError(404, 'Customer not found', 'CUSTOMER_NOT_FOUND');
  return rows[0];
}

export const customerDiscountsService = {
  async list(ctx: Ctx, customerId: number) {
    await findCustomer(ctx.shopId, customerId);
    const [rows] = await pool.query<Row[]>(`${SELECT} WHERE d.shop_id = :shopId AND d.customer_id = :customerId ORDER BY d.id DESC`, { shopId: ctx.shopId, customerId });
    return { data: rows.map((r) => toPublic(r)) };
  },

  async add(ctx: Ctx, customerId: number, input: CreateInput) {
    const customer = await findCustomer(ctx.shopId, customerId);
    if (customer.user_id === null && customer.mobile === null && customer.name === ANONYMOUS_CUSTOMER_NAME) {
      throw new AppError(409, 'The shared "Walk-in customer" is everyone you don\'t take details for, so it can\'t have its own discount. Add the person as a customer first.', 'WALK_IN_NO_DISCOUNT');
    }
    if (input.productId) {
      const [p] = await pool.query<RowDataPacket[]>('SELECT id FROM products WHERE id = :id AND shop_id = :shopId AND deleted_at IS NULL LIMIT 1', { id: input.productId, shopId: ctx.shopId });
      if (!p[0]) throw new AppError(404, 'Product not found', 'PRODUCT_NOT_FOUND');
    }
    const [res] = await pool.query<ResultSetHeader>(
      `INSERT INTO customer_discounts (shop_id, customer_id, product_id, discount_type, value, starts_at, ends_at, note, created_by)
       VALUES (:shopId, :customerId, :productId, :discountType, :value, :startsAt, :endsAt, :note, :userId)`,
      {
        shopId: ctx.shopId,
        customerId,
        productId: input.productId ?? null,
        discountType: input.discountType,
        value: input.value,
        startsAt: input.startsAt ?? null,
        endsAt: input.endsAt ?? null,
        note: input.note || null,
        userId: ctx.userId,
      }
    );
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'CUSTOMER_DISCOUNT_ADDED', entityType: 'CUSTOMER', entityId: customerId, newValues: { discountId: res.insertId, ...input } });
    const [rows] = await pool.query<Row[]>(`${SELECT} WHERE d.id = :id`, { id: res.insertId });
    return toPublic(rows[0]);
  },

  async remove(ctx: Ctx, customerId: number, discountId: number) {
    const [rows] = await pool.query<Row[]>(`${SELECT} WHERE d.shop_id = :shopId AND d.customer_id = :customerId AND d.id = :discountId`, { shopId: ctx.shopId, customerId, discountId });
    if (!rows[0]) throw new AppError(404, 'Discount not found', 'DISCOUNT_NOT_FOUND');
    await pool.query('DELETE FROM customer_discounts WHERE id = :discountId AND shop_id = :shopId', { discountId, shopId: ctx.shopId });
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'CUSTOMER_DISCOUNT_REMOVED', entityType: 'CUSTOMER', entityId: customerId, oldValues: toPublic(rows[0]) });
  },

  /** The signed-in customer's own discounts that are in force now (no staff note). */
  async mine(ctx: Ctx) {
    const [rows] = await pool.query<Row[]>(`${SELECT} WHERE d.shop_id = :shopId AND d.customer_id = :customerId ORDER BY d.product_id IS NOT NULL, p.name`, { shopId: ctx.shopId, customerId: ctx.customerId ?? 0 });
    return { data: rows.filter((r) => r.is_active).map((r) => toPublic(r, true)) };
  },
};

export const customerDiscountsController = {
  async list(req: Request, res: Response) {
    res.json(await customerDiscountsService.list(requireContext(req), parseId(req.params.id)));
  },
  async add(req: Request, res: Response) {
    res.status(201).json(await customerDiscountsService.add(requireContext(req), parseId(req.params.id), createCustomerDiscountSchema.parse(req.body)));
  },
  async remove(req: Request, res: Response) {
    await customerDiscountsService.remove(requireContext(req), parseId(req.params.id), parseId(req.params.discountId, 'discountId'));
    res.status(204).end();
  },
  async mine(req: Request, res: Response) {
    res.json(await customerDiscountsService.mine(requireContext(req)));
  },
};
