import { pool, PoolConnection, RowDataPacket, withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { notificationsService } from '../notifications/service';

/**
 * Who is handling which order. The owner or a manager assigns an order to a team member; staff can take an order
 * nobody has yet. With "Assign new orders automatically" on (My shop), each new customer order goes to the staff
 * member with the fewest open orders; on a tie, to whoever got an order longest ago, so work is shared out evenly.
 * An open order is one that is placed, accepted, being prepared or ready for pickup.
 */

export const OPEN_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'] as const;
const OPEN_SQL = OPEN_STATUSES.map((s) => `'${s}'`).join(', ');

export interface WorkloadRow {
  userId: number;
  name: string;
  role: 'SHOP_OWNER' | 'SHOP_MANAGER' | 'SHOP_STAFF';
  openOrders: number;
  lastAssignedAt: Date | null;
}

type Db = PoolConnection | typeof pool;

/** Every active team member with how many open orders they're handling now; least busy first. */
export async function teamWorkload(shopId: number, db: Db = pool): Promise<WorkloadRow[]> {
  const [rows] = await (db as PoolConnection).query<RowDataPacket[]>(
    `SELECT u.id AS user_id, u.name, r.name AS role,
            (SELECT COUNT(*) FROM orders o WHERE o.shop_id = su.shop_id AND o.assigned_to = u.id AND o.status IN (${OPEN_SQL})) AS open_orders,
            (SELECT MAX(o.assigned_at) FROM orders o WHERE o.shop_id = su.shop_id AND o.assigned_to = u.id) AS last_assigned_at
     FROM shop_users su JOIN users u ON u.id = su.user_id JOIN roles r ON r.id = su.role_id
     WHERE su.shop_id = :shopId AND su.status = 'ACTIVE'
     ORDER BY open_orders, last_assigned_at ASC NULLS FIRST, u.id`,
    { shopId }
  );
  return rows.map((r) => ({ userId: r.user_id, name: r.name, role: r.role, openOrders: Number(r.open_orders), lastAssignedAt: r.last_assigned_at }));
}

/** Who should get the next order: the least busy staff member (managers only if the shop has no staff). */
export function pickLeastBusy(workload: WorkloadRow[], exceptUserId?: number): WorkloadRow | null {
  const pool = workload.filter((w) => w.userId !== exceptUserId);
  return pool.find((w) => w.role === 'SHOP_STAFF') ?? pool.find((w) => w.role === 'SHOP_MANAGER') ?? null;
}

async function setAssignee(conn: PoolConnection, shopId: number, orderId: number, userId: number | null) {
  await conn.query('UPDATE orders SET assigned_to = :userId, assigned_at = CASE WHEN CAST(:userId AS BIGINT) IS NULL THEN NULL ELSE now() END WHERE id = :orderId AND shop_id = :shopId', {
    userId,
    orderId,
    shopId,
  });
}

function tellAssignee(shopId: number, userId: number, orderNumber: string, byName: string | null) {
  notificationsService.notifyTeamMember(
    shopId,
    userId,
    'ORDER_ASSIGNED',
    'Order assigned to you',
    byName ? `${byName} gave you order ${orderNumber}.` : `Order ${orderNumber} was given to you automatically (you had the fewest open orders).`
  );
}

/** Called inside order placement (the shop row is already locked there, so two orders can't race for one person). */
export async function autoAssignNewOrder(conn: PoolConnection, shopId: number, orderId: number, orderNumber: string): Promise<number | null> {
  const [s] = await conn.query<RowDataPacket[]>('SELECT auto_assign_orders FROM shops WHERE id = :shopId', { shopId });
  if (!s[0]?.auto_assign_orders) return null;
  const next = pickLeastBusy(await teamWorkload(shopId, conn));
  if (!next) return null;
  await setAssignee(conn, shopId, orderId, next.userId);
  // Told after the order is saved (notifications are outside the transaction anyway).
  setImmediate(() => tellAssignee(shopId, next.userId, orderNumber, null));
  return next.userId;
}

export const assignmentService = {
  workload: (ctx: Ctx) => teamWorkload(ctx.shopId).then((rows) => {
    const suggested = pickLeastBusy(rows);
    return { data: rows.map((r) => ({ ...r, suggested: r.userId === suggested?.userId })) };
  }),

  /**
   * Owner / manager: give an order to any active team member, or take it away (null).
   * Staff: only take an order that nobody has yet, for themselves.
   */
  async assign(ctx: Ctx, orderId: number, userId: number | null, actorName: string | null) {
    const result = await withTransaction(async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>('SELECT id, order_number, status, assigned_to FROM orders WHERE id = :orderId AND shop_id = :shopId FOR UPDATE', {
        orderId,
        shopId: ctx.shopId,
      });
      const order = rows[0];
      if (!order) throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      if (!(OPEN_STATUSES as readonly string[]).includes(order.status)) throw new AppError(409, 'This order is finished, so it can no longer be assigned', 'ORDER_CLOSED');

      if (ctx.role === 'SHOP_STAFF') {
        if (userId !== ctx.userId) throw new AppError(403, 'Staff can only take an order for themselves. Ask the owner or a manager to assign it to someone else.', 'FORBIDDEN');
        if (order.assigned_to && order.assigned_to !== ctx.userId) throw new AppError(409, 'Someone else is already handling this order', 'ALREADY_ASSIGNED');
      }
      if (userId !== null) {
        const [m] = await conn.query<RowDataPacket[]>("SELECT 1 FROM shop_users WHERE shop_id = :shopId AND user_id = :userId AND status = 'ACTIVE' LIMIT 1", { shopId: ctx.shopId, userId });
        if (!m[0]) throw new AppError(404, 'That person is not an active member of your team', 'MEMBER_NOT_FOUND');
      }
      if ((order.assigned_to ?? null) === userId) return { changed: false, orderNumber: order.order_number as string };
      await setAssignee(conn, ctx.shopId, orderId, userId);
      await writeAuditLog(
        { shopId: ctx.shopId, userId: ctx.userId, action: 'ASSIGN_ORDER', entityType: 'ORDER', entityId: orderId, oldValues: { assignedTo: order.assigned_to }, newValues: { assignedTo: userId } },
        conn
      );
      return { changed: true, orderNumber: order.order_number as string };
    });
    if (result.changed && userId !== null && userId !== ctx.userId) tellAssignee(ctx.shopId, userId, result.orderNumber, actorName);
  },

  /**
   * Someone left the team (deactivated): their open orders go back to nobody, or straight to the least busy person
   * when automatic assignment is on, so no customer's order is forgotten.
   */
  async releaseOpenOrdersOf(shopId: number, userId: number): Promise<number> {
    return withTransaction(async (conn) => {
      const [orders] = await conn.query<RowDataPacket[]>(
        `SELECT id, order_number FROM orders WHERE shop_id = :shopId AND assigned_to = :userId AND status IN (${OPEN_SQL}) ORDER BY id FOR UPDATE`,
        { shopId, userId }
      );
      const [s] = await conn.query<RowDataPacket[]>('SELECT auto_assign_orders FROM shops WHERE id = :shopId', { shopId });
      for (const o of orders) {
        const next = s[0]?.auto_assign_orders ? pickLeastBusy(await teamWorkload(shopId, conn), userId) : null;
        await setAssignee(conn, shopId, o.id, next?.userId ?? null);
        if (next) setImmediate(() => tellAssignee(shopId, next.userId, o.order_number, null));
      }
      if (orders.length) {
        notificationsService.notifyVendor(shopId, 'ORDERS_RELEASED', 'Orders need a new person', `${orders.length} open order(s) of a team member who was removed ${s[0]?.auto_assign_orders ? 'were given to others' : 'now have nobody assigned'}.`);
      }
      return orders.length;
    });
  },
};
