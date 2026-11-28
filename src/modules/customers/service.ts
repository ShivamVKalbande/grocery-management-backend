import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { customersRepository } from './repository';
import { RowDataPacket, withTransaction } from '../../config/database';
import { issueTempPassword, IssuedTempPassword, newTempPassword } from '../auth/tempPassword';
import { CreateCustomerInput, ListCustomersQuery } from './validation';

export const customersService = {
  async me(ctx: Ctx) {
    const r = await customersRepository.findProfile(ctx.shopId, ctx.customerId ?? 0);
    if (!r) throw new AppError(404, 'Customer not found', 'CUSTOMER_NOT_FOUND');
    return { name: r.name, mobile: r.mobile, email: r.email, shop: { name: r.shop_name, address: r.shop_address, phone: r.shop_phone } };
  },

  /** Owner, manager or staff adds a customer who has no phone or app account. */
  async addWalkIn(ctx: Ctx, input: CreateCustomerInput) {
    let id: number;
    try {
      id = await customersRepository.createWalkIn(ctx.shopId, input.name, input.mobile ?? null);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new AppError(409, 'A customer with this mobile number already exists in your shop. Search for them instead of adding them again.', 'CUSTOMER_EXISTS');
      }
      throw err;
    }
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'CUSTOMER_ADDED', entityType: 'CUSTOMER', entityId: id, newValues: { name: input.name, mobile: input.mobile ?? null } });
    // With a mobile number they also get a sign-in, with a temporary password shown once to whoever added them.
    if (input.mobile) {
      const login = await this.giveLogin(ctx, id, { quietIfNumberTaken: true });
      if (login) return { id, name: input.name, mobile: input.mobile, hasAccount: true, loginStatus: 'WAITING' as const, ...login };
      return { id, name: input.name, mobile: input.mobile, hasAccount: false, loginStatus: 'NONE' as const, loginNote: 'This number already has a sign-in elsewhere, so no login was made.' };
    }
    return { id, name: input.name, mobile: null, hasAccount: false, loginStatus: 'NONE' as const };
  },

  /**
   * A temporary password for a customer: makes their sign-in if they have none yet, or replaces their password
   * (they forgot it, lost the phone). Their old sign-ins end, and they choose a new password on first sign-in.
   */
  async giveLogin(ctx: Ctx, customerId: number, opts: { quietIfNumberTaken?: boolean } = {}): Promise<IssuedTempPassword | null> {
    const result = await withTransaction(async (conn) => {
      const c = await customersRepository.findForLogin(conn, ctx.shopId, customerId);
      if (!c) throw new AppError(404, 'Customer not found', 'CUSTOMER_NOT_FOUND');
      if (c.user_id) return { created: false, ...(await issueTempPassword(c.user_id, conn)) };
      if (!c.mobile) throw new AppError(400, 'Add the customer\'s mobile number first — it is what they sign in with', 'MOBILE_REQUIRED');
      const [taken] = await conn.query<RowDataPacket[]>('SELECT 1 FROM users WHERE mobile = :mobile', { mobile: c.mobile });
      if (taken.length > 0) {
        if (opts.quietIfNumberTaken) return null;
        throw new AppError(409, 'This mobile number already has a sign-in (at another shop, or as staff), so it can\'t be used for this customer', 'MOBILE_IN_USE');
      }
      const t = await newTempPassword();
      await customersRepository.createLogin(conn, c.id, { name: c.name, mobile: c.mobile, hash: t.hash, expires: t.expires });
      return { created: true, tempPassword: t.tempPassword, tempPasswordExpiresAt: t.tempPasswordExpiresAt };
    });
    if (!result) return null;
    const { created, ...login } = result;
    // The password itself is never logged.
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: created ? 'CUSTOMER_LOGIN_CREATED' : 'CUSTOMER_TEMP_PASSWORD', entityType: 'CUSTOMER', entityId: customerId, newValues: { expiresAt: login.tempPasswordExpiresAt } });
    return login;
  },

  async lookup(ctx: Ctx, q: string) {
    const rows = await customersRepository.lookup(ctx.shopId, q);
    return { data: rows.map((r) => ({ id: r.id as number, name: r.name as string | null, mobile: r.mobile as string | null, hasAccount: !!r.has_account })) };
  },

  async list(ctx: Ctx, query: ListCustomersQuery) {
    const { rows, total } = await customersRepository.list(ctx.shopId, query.q, query.page, query.limit);
    return {
      data: rows.map((r) => ({
        id: r.id,
        name: r.name,
        mobile: r.mobile,
        email: r.email,
        status: r.status,
        hasAccount: !!r.has_account,
        // NONE: no sign-in · WAITING: has a temporary password, hasn't signed in yet · ACTIVE: uses the app
        loginStatus: !r.has_account ? 'NONE' : r.waiting_first_login ? 'WAITING' : 'ACTIVE',
        joinedAt: r.created_at,
        orderCount: Number(r.order_count),
        totalSpent: r.total_spent,
        lastOrderAt: r.last_order_at,
        activeDiscounts: Number(r.discount_count),
      })),
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    };
  },
};
