import { issueTempPassword, newTempPassword } from '../auth/tempPassword';
import { AppError } from '../../middleware/error.middleware';
import { env } from '../../config/env';
import { money } from '../../utils/decimal';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { ShopSummaryRow, shopsRepository } from './repository';
import { AdminUpdateShopInput, CreateShopInput, UpdateMyShopInput } from './validation';

const toAdminShop = (r: ShopSummaryRow) => ({
  id: r.id,
  name: r.name,
  shopCode: r.shop_code,
  address: r.address,
  phone: r.phone,
  status: r.status,
  createdAt: r.created_at,
  owner: r.owner_user_id ? { userId: r.owner_user_id, name: r.owner_name, mobile: r.owner_mobile } : null,
  customerCount: Number(r.customer_count),
  teamCount: Number(r.team_count),
  productCount: Number(r.product_count),
  orderCount: Number(r.order_count),
  salesTotal: money(String(r.sales_total)),
  lastOrderAt: r.last_order_at,
});

/** How this shop takes online payment right now: its own UPI ID first, else the platform gateway if switched on. */
export function onlineChannelOf(r: { upi_id?: unknown }): 'UPI' | 'GATEWAY' | null {
  if (r.upi_id) return 'UPI';
  return env.payments.gatewayEnabled ? 'GATEWAY' : null;
}

const toMyShop = (r: Record<string, unknown>) => ({
  id: r.id,
  name: r.name,
  shop_code: r.shop_code, // kept snake_case: existing screens already read these two
  shopCode: r.shop_code,
  address: r.address,
  phone: r.phone,
  status: r.status,
  weighTolerancePercent: r.weigh_tolerance_percent,
  autoAssignOrders: !!r.auto_assign_orders,
  staffCanSeeCosts: !!r.staff_can_see_costs,
  // Everyone may know whether online payment is offered; the UPI ID itself is for the owner and managers
  // (a customer gets it only on the pay screen of their own order). See shopsController.getMine.
  onlinePayment: onlineChannelOf(r),
  upiId: (r.upi_id as string | null) ?? null,
  upiPayeeName: (r.upi_payee_name as string | null) ?? null,
  nameLanguage: (r.name_language as NameLanguage) ?? 'en',
  secondNameLanguage: (r.second_name_language as SecondNameLanguage) ?? 'mr',
});

export type NameLanguage = 'en' | 'hi' | 'mr';
export type SecondNameLanguage = NameLanguage | 'none';

export const shopsService = {
  // Platform-admin-only: onboards a new tenant + its first owner in one step.
  async createShop(input: CreateShopInput, adminUserId: number) {
    if (await shopsRepository.shopCodeTaken(input.shopCode)) {
      throw new AppError(409, `The shop code ${input.shopCode} is already used by another shop. Choose a different one.`, 'SHOP_CODE_TAKEN');
    }
    if (await shopsRepository.mobileInUse(input.ownerMobile)) {
      throw new AppError(409, 'This mobile number is already registered. A number can belong to only one account, so use a different one for the owner.', 'MOBILE_IN_USE');
    }
    const temp = await newTempPassword();
    const result = await shopsRepository.createShopWithOwner({
      shopName: input.shopName,
      shopCode: input.shopCode,
      address: input.address ?? null,
      phone: input.phone ?? null,
      ownerName: input.ownerName,
      ownerMobile: input.ownerMobile,
      ownerPasswordHash: temp.hash,
      ownerPasswordExpires: temp.expires,
    });
    await writeAuditLog({
      shopId: result.shopId,
      userId: adminUserId,
      action: 'SHOP_CREATED',
      entityType: 'SHOP',
      entityId: result.shopId,
      newValues: { name: input.shopName, shopCode: input.shopCode, ownerName: input.ownerName, ownerMobile: input.ownerMobile },
    });
    return { ...result, tempPassword: temp.tempPassword, tempPasswordExpiresAt: temp.tempPasswordExpiresAt };
  },

  async getMyShop(shopId: number) {
    const shop = await shopsRepository.findById(shopId);
    return shop ? toMyShop(shop) : undefined;
  },

  /** Owner edits the shop's own details (they appear on every bill). Never the code or the status. */
  async updateMyShop(ctx: Ctx, input: UpdateMyShopInput) {
    const before = await shopsRepository.findById(ctx.shopId);
    if (input.nameLanguage !== undefined || input.secondNameLanguage !== undefined) {
      const main = input.nameLanguage ?? before?.name_language;
      const second = input.secondNameLanguage ?? before?.second_name_language;
      if (main === second) throw new AppError(400, 'Choose a different language for the second name, or none', 'SAME_NAME_LANGUAGE');
    }
    await shopsRepository.update(ctx.shopId, input);
    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'SHOP_DETAILS_UPDATED',
      entityType: 'SHOP',
      entityId: ctx.shopId,
      oldValues: { name: before?.name, address: before?.address, phone: before?.phone, weighTolerancePercent: before?.weigh_tolerance_percent, autoAssignOrders: !!before?.auto_assign_orders, staffCanSeeCosts: !!before?.staff_can_see_costs, upiId: before?.upi_id ?? null, upiPayeeName: before?.upi_payee_name ?? null, nameLanguage: before?.name_language, secondNameLanguage: before?.second_name_language },
      newValues: input,
    });
    return toMyShop((await shopsRepository.findById(ctx.shopId))!);
  },

  /**
   * Which languages product names show in for this person: their own choice if they made one, else the shop's.
   */
  async namesFor(ctx: Ctx, shop: { nameLanguage: NameLanguage; secondNameLanguage: SecondNameLanguage }) {
    const own = await shopsRepository.userNameLanguages(ctx.userId);
    const mine = !!own.main;
    return {
      main: (own.main as NameLanguage) ?? shop.nameLanguage,
      second: (own.second as SecondNameLanguage) ?? shop.secondNameLanguage,
      ownChoice: mine,
    };
  },

  async setMyNames(ctx: Ctx, choice: { followShop: true } | { main: NameLanguage; second: SecondNameLanguage }) {
    if ('followShop' in choice) await shopsRepository.setUserNameLanguages(ctx.userId, null, null);
    else await shopsRepository.setUserNameLanguages(ctx.userId, choice.main, choice.second);
    const shop = await this.getMyShop(ctx.shopId);
    return this.namesFor(ctx, shop!);
  },

  /** Public: the shop behind a registration link / QR code. Inactive or unknown codes are simply "not found". */
  async getPublicByCode(shopCode: string) {
    const r = await shopsRepository.findActiveByCode(shopCode.toUpperCase());
    if (!r) throw new AppError(404, 'No active shop has this code', 'SHOP_NOT_FOUND');
    return { name: r.name, shopCode: r.shop_code, address: r.address, phone: r.phone };
  },

  // ---- Platform admin ----

  async adminList(filter: { q?: string; status?: 'ACTIVE' | 'INACTIVE' }) {
    return { data: (await shopsRepository.adminList(filter)).map(toAdminShop) };
  },

  async adminGet(shopId: number) {
    const row = await shopsRepository.adminFind(shopId);
    if (!row) throw new AppError(404, 'Shop not found', 'SHOP_NOT_FOUND');
    return toAdminShop(row);
  },

  /**
   * Deactivating a shop is immediate: everyone in it (owner, team, customers) is refused on their next
   * request, can't sign in, and new customers can't register. Nothing is deleted; reactivating restores it.
   */
  async adminUpdate(shopId: number, adminUserId: number, input: AdminUpdateShopInput) {
    const before = await shopsRepository.adminFind(shopId);
    if (!before) throw new AppError(404, 'Shop not found', 'SHOP_NOT_FOUND');
    await shopsRepository.update(shopId, input);
    const statusChanged = input.status !== undefined && input.status !== before.status;
    await writeAuditLog({
      shopId,
      userId: adminUserId,
      action: statusChanged ? (input.status === 'ACTIVE' ? 'SHOP_REACTIVATED' : 'SHOP_DEACTIVATED') : 'SHOP_DETAILS_UPDATED',
      entityType: 'SHOP',
      entityId: shopId,
      oldValues: { name: before.name, address: before.address, phone: before.phone, status: before.status },
      newValues: input,
    });
    return toAdminShop((await shopsRepository.adminFind(shopId))!);
  },

  /** Owners have no "forgot password" yet, so the platform admin can set a new one for them. */
  /** The owner forgot their password: a new temporary one (shown once to the admin). Their old sign-ins end. */
  async adminResetOwnerPassword(shopId: number, adminUserId: number) {
    const shop = await shopsRepository.adminFind(shopId);
    if (!shop) throw new AppError(404, 'Shop not found', 'SHOP_NOT_FOUND');
    if (!shop.owner_user_id) throw new AppError(409, 'This shop has no owner account', 'NO_OWNER');
    const temp = await issueTempPassword(shop.owner_user_id);
    // Never the password itself, only that it happened.
    await writeAuditLog({ shopId, userId: adminUserId, action: 'OWNER_PASSWORD_RESET', entityType: 'USER', entityId: shop.owner_user_id, newValues: { expiresAt: temp.tempPasswordExpiresAt } });
    return temp;
  },

  async platformStats() {
    const s = await shopsRepository.platformStats();
    return { ...s, totalSales: money(s.totalSales), todaysSales: money(s.todaysSales) };
  },
};
