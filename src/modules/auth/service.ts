import { AppError } from '../../middleware/error.middleware';
import { hashPassword, verifyPassword } from '../../utils/password';
import { AccessTokenPayload, signAccessToken, signRefreshToken, verifyRefreshToken } from '../../utils/jwt';
import { authRepository } from './repository';
import { CustomerRegisterInput, LoginInput, SetPasswordInput } from './validation';
import { signSetPasswordToken, verifySetPasswordToken } from './tempPassword';
import { pool } from '../../config/database';

const ROLE_MAP: Record<string, AccessTokenPayload['role']> = {
  SHOP_OWNER: 'SHOP_OWNER',
  SHOP_MANAGER: 'SHOP_MANAGER',
  SHOP_STAFF: 'SHOP_STAFF',
};

export const authService = {
  /**
   * Single login endpoint for staff AND customers. We resolve identity
   * (platform admin / shop staff / customer) purely from server-side
   * lookups after password verification — the client never asserts a role.
   */
  async login(input: LoginInput): Promise<{ accessToken: string; refreshToken: string } | { mustChangePassword: true; setPasswordToken: string; name: string | null }> {
    const user = await authRepository.findUserByMobile(input.mobile);
    if (!user || !(await verifyPassword(input.password, user.password_hash))) {
      throw new AppError(401, 'Invalid mobile number or password', 'INVALID_CREDENTIALS');
    }
    if (user.must_change_password) {
      // A temporary password: no access to the shop yet, only to choosing a new password.
      if (user.temp_password_expires_at && new Date(user.temp_password_expires_at).getTime() < Date.now()) {
        throw new AppError(401, 'This temporary password has expired. Ask your shop for a new one.', 'TEMP_PASSWORD_EXPIRED');
      }
      await this.tokensFor(user.id); // same checks as a normal sign-in (shop switched off, no shop…) before asking
      return { mustChangePassword: true, setPasswordToken: signSetPasswordToken(user.id), name: user.name };
    }
    return this.tokensFor(user.id);
  },

  /** First sign-in with a temporary password: choose your own, then you're signed in. */
  async setPassword(input: SetPasswordInput): Promise<{ accessToken: string; refreshToken: string }> {
    const userId = verifySetPasswordToken(input.setPasswordToken);
    if (!userId) throw new AppError(401, 'This step took too long. Sign in again with your temporary password.', 'SET_PASSWORD_EXPIRED');
    const user = await authRepository.findUserById(userId);
    if (!user || !user.must_change_password) throw new AppError(401, 'Sign in again', 'SET_PASSWORD_EXPIRED');
    if (await verifyPassword(input.newPassword, user.password_hash)) {
      throw new AppError(400, 'Choose a new password, not the temporary one', 'SAME_AS_TEMPORARY');
    }
    await pool.query(
      'UPDATE users SET password_hash = :hash, must_change_password = FALSE, temp_password_expires_at = NULL WHERE id = :userId',
      { hash: await hashPassword(input.newPassword), userId }
    );
    return this.tokensFor(userId);
  },

  async tokensFor(userId: number): Promise<{ accessToken: string; refreshToken: string }> {
    const user = (await authRepository.findUserById(userId))!;
    let payload: AccessTokenPayload;

    if (user.is_platform_admin) {
      payload = { userId: user.id, role: 'PLATFORM_ADMIN', shopId: null };
    } else {
      const membership = await authRepository.findShopMembership(user.id);
      if (membership) {
        payload = { userId: user.id, role: ROLE_MAP[membership.role_name], shopId: membership.shop_id };
      } else {
        const customer = await authRepository.findCustomerByUserId(user.id);
        if (!customer) {
          if (await authRepository.belongsToInactiveShop(user.id)) {
            throw new AppError(403, 'This shop is currently switched off on the platform. Please contact the shop or the platform administrator.', 'SHOP_INACTIVE');
          }
          throw new AppError(403, 'Account has no active shop or customer association', 'NO_TENANT');
        }
        payload = { userId: user.id, role: 'CUSTOMER', shopId: customer.shop_id, customerId: customer.id };
      }
    }

    return {
      accessToken: signAccessToken(payload),
      refreshToken: signRefreshToken({ userId: user.id }),
    };
  },

  /**
   * Customer registration is the ONLY place shop_id gets assigned to a
   * customer, and it is derived from shopCode -> shops.id server-side.
   * There is no "select your shop" input anywhere in this flow.
   */
  async registerCustomer(input: CustomerRegisterInput): Promise<{ accessToken: string; refreshToken: string }> {
    const shop = await authRepository.findShopByCode(input.shopCode);
    if (!shop) {
      throw new AppError(404, 'Invalid or inactive shop code', 'SHOP_NOT_FOUND');
    }

    const existing = await authRepository.findCustomerByShopAndMobile(shop.id, input.mobile);
    const waiting = existing?.user_id ? (await authRepository.findUserById(existing.user_id))?.must_change_password : false;
    if (existing && existing.user_id && !waiting) {
      throw new AppError(409, 'You are already registered at this shop with this mobile number. Sign in instead.', 'CUSTOMER_EXISTS');
    }
    if (existing) {
      // The shop added this customer already (at the counter). They sign in with the temporary password the shop gives them.
      throw new AppError(
        409,
        'Your shop has already added you with this mobile number. Ask the shop for your temporary password, then sign in with it.',
        'ADDED_BY_SHOP'
      );
    }

    // A mobile number identifies exactly one account across the whole platform (users.mobile is unique),
    // so it can't also register at a second shop or double as a staff login. Say so plainly rather than
    // letting the database's generic duplicate error surface.
    if (await authRepository.findUserByMobile(input.mobile)) {
      throw new AppError(
        409,
        'This mobile number is already registered. A number can belong to only one account, so sign in, or use a different number.',
        'MOBILE_IN_USE'
      );
    }

    const passwordHash = await hashPassword(input.password);
    const { userId, customerId } = await authRepository.createCustomer({
      shopId: shop.id,
      name: input.name,
      mobile: input.mobile,
      email: input.email,
      passwordHash,
    });

    const payload: AccessTokenPayload = { userId, role: 'CUSTOMER', shopId: shop.id, customerId };
    return {
      accessToken: signAccessToken(payload),
      refreshToken: signRefreshToken({ userId }),
    };
  },

  /**
   * Re-derives role/shopId from the DB on every refresh (rather than trusting
   * anything embedded in the old token), so a permission or shop change takes
   * effect the next time the access token is renewed, without waiting for
   * the refresh token itself to expire.
   */
  async refresh(refreshToken: string): Promise<{ accessToken: string }> {
    let decoded: { userId: number };
    try {
      decoded = verifyRefreshToken(refreshToken);
    } catch {
      throw new AppError(401, 'Invalid or expired refresh token', 'INVALID_REFRESH_TOKEN');
    }

    const user = await authRepository.findUserById(decoded.userId);
    if (!user) {
      throw new AppError(401, 'User no longer exists', 'INVALID_REFRESH_TOKEN');
    }
    // A new temporary password was made for this person (e.g. a lost phone): their old sign-ins end here.
    if (user.must_change_password) throw new AppError(401, 'Please sign in again', 'INVALID_REFRESH_TOKEN');

    let payload: AccessTokenPayload;
    if (user.is_platform_admin) {
      payload = { userId: user.id, role: 'PLATFORM_ADMIN', shopId: null };
    } else {
      const membership = await authRepository.findShopMembership(user.id);
      if (membership) {
        payload = { userId: user.id, role: ROLE_MAP[membership.role_name], shopId: membership.shop_id };
      } else {
        const customer = await authRepository.findCustomerByUserId(user.id);
        if (!customer) {
          if (await authRepository.belongsToInactiveShop(user.id)) {
            throw new AppError(403, 'This shop is currently switched off on the platform. Please contact the shop or the platform administrator.', 'SHOP_INACTIVE');
          }
          throw new AppError(403, 'Account has no active shop or customer association', 'NO_TENANT');
        }
        payload = { userId: user.id, role: 'CUSTOMER', shopId: customer.shop_id, customerId: customer.id };
      }
    }

    return { accessToken: signAccessToken(payload) };
  },
};
