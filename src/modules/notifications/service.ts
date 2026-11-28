import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { notificationsRepository } from './repository';
import { ListNotificationsQuery } from './validation';

function scopeFor(ctx: Ctx): { audience: 'VENDOR' | 'CUSTOMER'; customerId?: number; userId?: number } {
  return ctx.role === 'CUSTOMER' ? { audience: 'CUSTOMER', customerId: ctx.customerId } : { audience: 'VENDOR', userId: ctx.userId };
}

export const notificationsService = {
  // Called from other modules' services after their own transaction commits — see orders/payments/inventory services.
  notifyVendor(shopId: number, type: string, title: string, message: string): void {
    notificationsRepository.create(shopId, 'VENDOR', null, type, title, message).catch((err) => {
      // eslint-disable-next-line no-console
      console.error('Failed to write vendor notification:', err);
    });
  },

  /** For one team member only (e.g. "Order … assigned to you"); the rest of the team doesn't see it. */
  notifyTeamMember(shopId: number, userId: number, type: string, title: string, message: string): void {
    notificationsRepository.create(shopId, 'VENDOR', null, type, title, message, userId).catch((err) => {
      // eslint-disable-next-line no-console
      console.error('Failed to write team-member notification:', err);
    });
  },

  notifyCustomer(shopId: number, customerId: number, type: string, title: string, message: string): void {
    notificationsRepository.create(shopId, 'CUSTOMER', customerId, type, title, message).catch((err) => {
      // eslint-disable-next-line no-console
      console.error('Failed to write customer notification:', err);
    });
  },

  async list(ctx: Ctx, query: ListNotificationsQuery) {
    const unreadOnly = query.unreadOnly === 'true';
    const { rows, total } =
      ctx.role === 'CUSTOMER'
        ? await notificationsRepository.listForCustomer(ctx.shopId, ctx.customerId!, query.page, query.limit, unreadOnly)
        : await notificationsRepository.listForVendor(ctx.shopId, ctx.userId, query.page, query.limit, unreadOnly);

    return {
      data: rows.map((r) => ({ id: r.id, type: r.type, title: r.title, message: r.message, isRead: !!r.is_read, createdAt: r.created_at, forYouOnly: !!r.user_id })),
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    };
  },

  async markRead(ctx: Ctx, id: number) {
    const ok = await notificationsRepository.markRead(ctx.shopId, id, scopeFor(ctx));
    if (!ok) throw new AppError(404, 'Notification not found', 'NOTIFICATION_NOT_FOUND');
  },

  async markAllRead(ctx: Ctx) {
    await notificationsRepository.markAllRead(ctx.shopId, scopeFor(ctx));
  },
};
