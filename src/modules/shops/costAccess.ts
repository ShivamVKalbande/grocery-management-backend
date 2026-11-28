import { pool, RowDataPacket } from '../../config/database';
import { Ctx } from '../../utils/params';

/**
 * Purchase prices show the shop's margin, so they are the owner's business information:
 *   - owner and managers: always see and enter them
 *   - staff: only when the owner switches on "Let staff see and enter purchase prices" (My shop)
 *   - customers: never
 * Enforced in the API (costs are left out of what staff receive, and ignored in what they send), not only on screen.
 */
export async function canSeeCosts(ctx: Pick<Ctx, 'shopId' | 'role'>): Promise<boolean> {
  if (ctx.role === 'SHOP_OWNER' || ctx.role === 'SHOP_MANAGER') return true;
  if (ctx.role !== 'SHOP_STAFF') return false;
  const [rows] = await pool.query<RowDataPacket[]>('SELECT staff_can_see_costs FROM shops WHERE id = :shopId', { shopId: ctx.shopId });
  return !!rows[0]?.staff_can_see_costs;
}
