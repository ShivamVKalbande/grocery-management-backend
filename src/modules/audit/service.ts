import { asQ, Db, pool } from '../../config/database';

export interface AuditEntry {
  shopId: number;
  userId: number | null;
  action: string;
  entityType: string;
  entityId: number | null;
  oldValues?: unknown;
  newValues?: unknown;
}

// Pass the transaction connection so the audit row commits or rolls back with the change it describes.
export async function writeAuditLog(entry: AuditEntry, db: Db = pool): Promise<void> {
  await asQ(db).query(
    `INSERT INTO audit_logs (shop_id, user_id, action, entity_type, entity_id, old_values, new_values)
     VALUES (:shopId, :userId, :action, :entityType, :entityId, :oldValues, :newValues)`,
    {
      shopId: entry.shopId,
      userId: entry.userId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      oldValues: entry.oldValues === undefined ? null : JSON.stringify(entry.oldValues),
      newValues: entry.newValues === undefined ? null : JSON.stringify(entry.newValues),
    }
  );
}
