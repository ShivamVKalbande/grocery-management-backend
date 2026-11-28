import { assignmentService } from '../orders/assignment';
import { AppError } from '../../middleware/error.middleware';
import { issueTempPassword, newTempPassword } from '../auth/tempPassword';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { MemberRow, teamRepository } from './repository';
import { CreateMemberInput, UpdateMemberInput } from './validation';

const toPublic = (m: MemberRow) => ({
  userId: m.user_id, name: m.name, mobile: m.mobile, role: m.role, status: m.status, createdAt: m.created_at,
  loginStatus: m.must_change_password ? ('WAITING' as const) : ('ACTIVE' as const), // WAITING: hasn't signed in with the temporary password yet
});

/** Only reachable by the shop owner (see routes). Every lookup is pinned to the owner's own shop. */
export const teamService = {
  async list(ctx: Ctx) {
    return { data: (await teamRepository.list(ctx.shopId)).map(toPublic) };
  },

  async add(ctx: Ctx, input: CreateMemberInput) {
    // users.mobile is unique across the whole platform, so a number already used anywhere can't be reused.
    if (await teamRepository.mobileInUse(input.mobile)) {
      throw new AppError(409, 'This mobile number is already registered. A number can belong to only one account, so use a different one.', 'MOBILE_IN_USE');
    }
    const temp = await newTempPassword();
    const userId = await teamRepository.create(ctx.shopId, { name: input.name, mobile: input.mobile, passwordHash: temp.hash, expires: temp.expires, role: input.role });
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'TEAM_MEMBER_ADDED', entityType: 'USER', entityId: userId, newValues: { name: input.name, mobile: input.mobile, role: input.role } });
    // The temporary password is in this answer only; the owner gives it to the new member.
    return { ...toPublic((await teamRepository.find(ctx.shopId, userId))!), tempPassword: temp.tempPassword, tempPasswordExpiresAt: temp.tempPasswordExpiresAt };
  },

  /** Forgot their password / lost their phone: a new temporary password. Their old sign-ins end. */
  async newTempPassword(ctx: Ctx, userId: number) {
    const member = await teamRepository.find(ctx.shopId, userId);
    if (!member) throw new AppError(404, 'Team member not found', 'MEMBER_NOT_FOUND');
    if (member.role === 'SHOP_OWNER') throw new AppError(403, 'The owner\'s password is reset by the platform admin', 'CANNOT_MODIFY_OWNER');
    const temp = await issueTempPassword(userId);
    await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'TEAM_MEMBER_TEMP_PASSWORD', entityType: 'USER', entityId: userId, newValues: { expiresAt: temp.tempPasswordExpiresAt } });
    return temp;
  },

  async update(ctx: Ctx, userId: number, input: UpdateMemberInput) {
    const member = await teamRepository.find(ctx.shopId, userId);
    if (!member) throw new AppError(404, 'Team member not found', 'MEMBER_NOT_FOUND');
    if (member.role === 'SHOP_OWNER') {
      // Also stops the owner locking themselves out of their own shop.
      throw new AppError(403, 'The shop owner\'s role and access can\'t be changed here', 'CANNOT_MODIFY_OWNER');
    }

    await teamRepository.update(ctx.shopId, userId, { role: input.role, status: input.status });

    await writeAuditLog({
      shopId: ctx.shopId,
      userId: ctx.userId,
      action: 'TEAM_MEMBER_UPDATED',
      entityType: 'USER',
      entityId: userId,
      oldValues: { role: member.role, status: member.status },
      newValues: { role: input.role, status: input.status },
    });
    // Someone who can no longer work here can't keep customers' orders: give them back (or to the least busy).
    if (input.status === 'INACTIVE' && member.status !== 'INACTIVE') await assignmentService.releaseOpenOrdersOf(ctx.shopId, userId);
    return toPublic((await teamRepository.find(ctx.shopId, userId))!);
  },
};
