import { parseCsv, toCsv } from '../../utils/csv';
import { masterItemSchema } from './validation';
import { masterService } from './service';
import { pool, RowDataPacket } from '../../config/database';

/**
 * Admin: fill the master list from a CSV file. Rows with the same name are sizes of one product: the first row of
 * a name is the main item (it needs a size too when there are several). Items already approved (same name and
 * size) are skipped, never duplicated. Check first (apply = false), then save.
 */
export const MASTER_COLUMNS = ['name', 'size', 'name_marathi', 'name_hindi', 'brand', 'category', 'unit', 'other_words', 'description'] as const;
type Col = (typeof MASTER_COLUMNS)[number];
const ALIASES: Record<string, Col> = {
  name: 'name', product: 'name', product_name: 'name', size: 'size', size_label: 'size', pack: 'size',
  name_marathi: 'name_marathi', marathi: 'name_marathi', name_mr: 'name_marathi', name_hindi: 'name_hindi', hindi: 'name_hindi', name_hi: 'name_hindi',
  brand: 'brand', category: 'category', unit: 'unit', other_words: 'other_words', keywords: 'other_words', search_words: 'other_words', description: 'description',
};

interface RowResult { line: number; name: string; size: string; action: 'CREATE' | 'SKIP' | 'ERROR'; errors: string[]; note?: string }

export const masterBulkService = {
  template(): string {
    return toCsv([
      [...MASTER_COLUMNS],
      ['Tata Salt', '1 kg', 'टाटा मीठ', 'टाटा नमक', 'Tata', 'Grocery', 'PIECE', 'salt, namak, मीठ', ''],
      ['Lux Soap', '100 g', 'लक्स साबण', 'लक्स साबुन', 'Lux', 'Personal Care', 'PIECE', 'soap, साबण', ''],
      ['Lux Soap', '200 g', '', '', '', '', 'PIECE', '', ''],
      ['Lux Soap', 'Pack of 4', '', '', '', '', 'PIECE', '', ''],
      ['Sugar (loose)', '', 'साखर', 'चीनी', '', 'Grocery', 'KG', 'cheeni, sakhar', 'Sold by weight'],
    ]);
  },

  async import(adminId: number, csv: string, apply: boolean) {
    const rows = parseCsv(csv.replace(/^﻿/, ''));
    const header = (rows[0] ?? []).map((h) => ALIASES[h.trim().toLowerCase().replace(/[\s-]+/g, '_')]);
    if (!header.includes('name') || !header.includes('unit')) {
      return { applied: false, error: 'The first line must name the columns, at least: name, unit (see the template).', rows: [], summary: { create: 0, skip: 0, errors: 0 } };
    }
    const cell = (r: string[], c: Col) => (header.indexOf(c) === -1 ? '' : (r[header.indexOf(c)] ?? '').trim());
    const [approved] = await pool.query<RowDataPacket[]>("SELECT id, lower(name) AS n, lower(COALESCE(size_label, '')) AS s, size_of, size_label FROM master_products WHERE status = 'APPROVED'");
    const existing = new Map(approved.map((a) => [`${a.n}|${a.s}`, a]));
    const existingMain = new Map(approved.filter((a) => a.size_of === null).map((a) => [a.n as string, a]));

    const results: RowResult[] = [];
    const planned: { line: number; input: ReturnType<typeof masterItemSchema.parse>; mainKey: string | null; key: string }[] = [];
    const firstOfName = new Map<string, { line: number; size: string }>();
    const seen = new Set<string>();

    rows.slice(1).forEach((r, i) => {
      if (r.every((c) => !c.trim())) return;
      const line = i + 2;
      const name = cell(r, 'name');
      const size = cell(r, 'size');
      const res: RowResult = { line, name, size, action: 'CREATE', errors: [] };
      const key = `${name.toLowerCase()}|${size.toLowerCase()}`;
      const parsed = masterItemSchema.safeParse({
        name,
        sizeLabel: size || null,
        nameMr: cell(r, 'name_marathi') || null,
        nameHi: cell(r, 'name_hindi') || null,
        brand: cell(r, 'brand') || null,
        categoryName: cell(r, 'category') || null,
        unit: cell(r, 'unit').toUpperCase(),
        keywords: cell(r, 'other_words') || null,
        description: cell(r, 'description') || null,
      });
      if (!parsed.success) res.errors.push(...parsed.error.issues.map((x) => `${x.path.join('.') === 'unit' ? 'unit: KG, GRAM, LITER, ML or PIECE' : `${x.path.join('.')}: ${x.message}`}`));
      if (seen.has(key)) res.errors.push('the same name and size appear twice in this file');
      seen.add(key);

      // A second (third…) size of a name goes under the first one; an approved main item of that name also works.
      const nameKey = name.toLowerCase();
      let mainKey: string | null = null;
      const savedMain = existingMain.get(nameKey);
      const first = firstOfName.get(nameKey);
      if (savedMain && `${nameKey}|${String(savedMain.size_label ?? '').toLowerCase()}` !== key) {
        if (!savedMain.size_label) res.errors.push(`${name} is already in the list without a size; give it one in the list first, then add sizes`);
        else if (!size) res.errors.push('size: this name is already in the list, so this row needs a size (e.g. 200 g)');
        mainKey = `${nameKey}|${String(savedMain.size_label).toLowerCase()}`;
      } else if (first) {
        if (!first.size) res.errors.push(`size: line ${first.line} has ${name} without a size; give each size of it a size`);
        if (!size) res.errors.push('size: several rows have this name, so each needs a size');
        mainKey = `${nameKey}|${first.size.toLowerCase()}`;
      } else firstOfName.set(nameKey, { line, size });

      if (res.errors.length === 0 && existing.has(key)) {
        res.action = 'SKIP';
        res.note = 'already in the list';
      } else if (res.errors.length) res.action = 'ERROR';
      else planned.push({ line, input: parsed.data!, mainKey: mainKey && mainKey !== key ? mainKey : null, key });
      results.push(res);
    });

    const summary = {
      create: results.filter((r) => r.action === 'CREATE').length,
      skip: results.filter((r) => r.action === 'SKIP').length,
      errors: results.filter((r) => r.action === 'ERROR').length,
    };
    if (!apply || summary.errors > 0) return { applied: false, rows: results, summary };

    const ids = new Map<string, number>([...existing].map(([k, v]) => [k, v.id as number]));
    for (const p of [...planned.filter((x) => !x.mainKey), ...planned.filter((x) => x.mainKey)]) {
      const created = await masterService.adminCreate(adminId, { ...p.input, sizeOf: p.mainKey ? ids.get(p.mainKey) ?? null : null });
      ids.set(p.key, created.id);
    }
    return { applied: true, rows: results, summary };
  },
};
