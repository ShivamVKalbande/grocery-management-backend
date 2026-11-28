import { Ctx } from '../../utils/params';
import { money } from '../../utils/decimal';
import { writeAuditLog } from '../audit/service';
import { settingsRepository } from './repository';
import { UpdateSettingsInput } from './validation';

export const settingsService = {
  /** Readable by everyone who works in the shop, so the sale screen can tell staff what they may do. */
  async get(ctx: Ctx) {
    const row = await settingsRepository.get(ctx.shopId);
    return { staffMaxDiscountPercent: row?.staff_max_discount_percent ?? '0.00' };
  },

  /** Owner only (see routes). */
  async update(ctx: Ctx, input: UpdateSettingsInput) {
    const before = await this.get(ctx);
    const staffMaxDiscountPercent = money(input.staffMaxDiscountPercent);
    await settingsRepository.setStaffMaxDiscount(ctx.shopId, staffMaxDiscountPercent);
    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'SETTINGS_UPDATED',
      entityType: 'SHOP',
      entityId: ctx.shopId,
      oldValues: before,
      newValues: { staffMaxDiscountPercent },
    });
    return { staffMaxDiscountPercent };
  },
};
