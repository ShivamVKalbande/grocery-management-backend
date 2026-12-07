import { Request, Response } from 'express';
import { pool, RowDataPacket } from '../../config/database';
import { requireContext } from '../../utils/params';
import { shopsRepository } from '../shops/repository';

/**
 * "Names to fill in": the shop's own products without a Hindi or Marathi name, for the languages the shop shows
 * names in (its main and second language). Products picked from the master list are left out: their names come
 * from the master list and only the platform admin changes them. Sizes share their main product's names.
 * Owner and managers. Saving a name is the normal product update (PUT /products/:id {nameHi, nameMr}).
 */
export const missingNamesController = {
  async list(req: Request, res: Response) {
    const ctx = requireContext(req);
    const shop = await shopsRepository.findById(ctx.shopId);
    const langs = [shop?.name_language, shop?.second_name_language].filter((l): l is 'hi' | 'mr' => l === 'hi' || l === 'mr');
    if (langs.length === 0) return res.json({ languages: [], total: 0, data: [] });

    const missing = langs.map((l) => `NULLIF(TRIM(p.name_${l}), '') IS NULL`).join(' OR ');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.id, p.name, p.name_hi, p.name_mr, c.name AS category_name
       FROM products p LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.shop_id = :shopId AND p.deleted_at IS NULL AND p.size_of IS NULL AND p.master_product_id IS NULL AND (${missing})
       ORDER BY c.name NULLS LAST, p.name
       LIMIT 500`,
      { shopId: ctx.shopId }
    );
    res.json({
      languages: langs,
      total: rows.length,
      data: rows.map((r) => ({ id: Number(r.id), name: r.name, nameHi: r.name_hi ?? null, nameMr: r.name_mr ?? null, category: r.category_name ?? null })),
    });
  },
};
