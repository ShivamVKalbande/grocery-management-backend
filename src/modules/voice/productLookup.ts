import { pool, RowDataPacket } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';

export interface LookupProductRow extends RowDataPacket {
  id: number;
  name: string;
  unit: string;
  selling_price: string;
}

/**
 * Resolves a spoken product name to exactly one shop-scoped product. An
 * exact (case-insensitive) name match wins outright; otherwise a unique
 * partial match is accepted. Anything else — no match, or more than one
 * partial match — is an error with enough detail for the vendor to repeat
 * the command more precisely, rather than ever guessing.
 */
export async function resolveOneProduct(shopId: number, spokenName: string): Promise<LookupProductRow> {
  const [exact] = await pool.query<LookupProductRow[]>(
    `SELECT id, name, unit, selling_price FROM products
     WHERE shop_id = :shopId AND deleted_at IS NULL AND LOWER(name) = LOWER(:name) LIMIT 1`,
    { shopId, name: spokenName }
  );
  if (exact[0]) return exact[0];

  const [partial] = await pool.query<LookupProductRow[]>(
    `SELECT id, name, unit, selling_price FROM products
     WHERE shop_id = :shopId AND deleted_at IS NULL AND name ILIKE :pattern LIMIT 6`,
    { shopId, pattern: `%${spokenName}%` }
  );

  if (partial.length === 0) {
    throw new AppError(404, `No product found matching "${spokenName}"`, 'VOICE_PRODUCT_NOT_FOUND');
  }
  if (partial.length > 1) {
    const names = partial.map((p) => p.name).join(', ');
    throw new AppError(409, `"${spokenName}" matches multiple products (${names}) — please be more specific`, 'VOICE_PRODUCT_AMBIGUOUS');
  }
  return partial[0];
}
