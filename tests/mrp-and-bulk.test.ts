import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { pool } from '../src/config/database';
import { parseCsv, toCsv } from '../src/utils/csv';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const importCsv = (token: string, csv: string, apply = false) => request(app).post('/api/v1/products/import').set(as(token)).send({ csv, apply });
const HEADER = 'product_code,name,name_marathi,name_hindi,other_words,category,unit,mrp,purchase_price,selling_price,min_stock,opening_stock,status';

describe('CSV reading and writing', () => {
  it('handles quotes, commas, line breaks, Devanagari, a BOM and semicolons', () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\n"line\nbreak",साखर\n\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['line\nbreak', 'साखर'],
    ]);
    expect(parseCsv('a;b\n1;2')).toEqual([['a', 'b'], ['1', '2']]);
    const out = toCsv([['name', 'words'], ['Sugar', 'cheeni, शक्कर'], ['=HYPERLINK("x")', '-5']]);
    expect(out.startsWith('﻿')).toBe(true);
    expect(parseCsv(out)).toEqual([['name', 'words'], ['Sugar', 'cheeni, शक्कर'], ["'=HYPERLINK(\"x\")", '-5']]);
  });
});

describe('MRP', () => {
  beforeEach(resetDb);

  it('the selling price and quantity prices can never be above the MRP', async () => {
    const shop = await buildShop('MRPA');
    const over = await request(app).post('/api/v1/products').set(as(shop.ownerToken)).send({ productCode: 'C1', name: 'Colgate', unit: 'PIECE', mrp: '62.00', purchasePrice: '52', sellingPrice: '65' });
    expect(over.status).toBe(400);
    expect(over.body.error.code).toBe('SELLING_ABOVE_MRP');
    const p = await createProduct(shop.ownerToken, { unit: 'PIECE', mrp: '62.00', purchasePrice: '52.00', sellingPrice: '60.00', openingStock: '0' });
    expect((await request(app).put(`/api/v1/products/${p.id}`).set(as(shop.ownerToken)).send({ sellingPrice: '63' })).status).toBe(400);
    expect((await request(app).put(`/api/v1/products/${p.id}`).set(as(shop.ownerToken)).send({ mrp: '58' })).status).toBe(400); // below the current price
    expect((await request(app).put(`/api/v1/products/${p.id}/price-tiers`).set(as(shop.ownerToken)).send({ tiers: [{ minQuantity: '10', unitPrice: '63' }] })).status).toBe(400);
    // New stock with a new MRP and price: checked first, so a refused price adds no stock either.
    const refused = await request(app).post(`/api/v1/inventory/${p.id}/adjust`).set(as(shop.ownerToken)).send({ type: 'PURCHASE', quantity: '10', purchasePrice: '55', sellingPrice: '70' });
    expect(refused.status).toBe(400);
    expect((await request(app).get(`/api/v1/inventory/${p.id}`).set(as(shop.ownerToken))).body.currentStock).toBe('0.000');
    const ok = await request(app).post(`/api/v1/inventory/${p.id}/adjust`).set(as(shop.ownerToken)).send({ type: 'PURCHASE', quantity: '10', purchasePrice: '55', sellingPrice: '66', mrp: '68' });
    expect(ok.status).toBe(200);
    expect((await request(app).get(`/api/v1/products/${p.id}`).set(as(shop.ownerToken))).body).toMatchObject({ mrp: '68.00', sellingPrice: '66.00' });
  });

  it('customers see the MRP, and the cart, order and bill say how much they save on it', async () => {
    const shop = await buildShop('MRPB');
    const colgate = await createProduct(shop.ownerToken, { name: 'Colgate', unit: 'PIECE', mrp: '62.00', purchasePrice: '52.00', sellingPrice: '60.00', openingStock: '20' });
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', purchasePrice: '40.00', sellingPrice: '46.00', openingStock: '20' }); // loose: no MRP
    await request(app).post(`/api/v1/products/${colgate.id}/discounts`).set(as(shop.ownerToken)).send({ discountType: 'FLAT', value: '2' });
    const rahul = await registerCustomer('MRPB', '9200950001');
    expect((await request(app).get(`/api/v1/products/${colgate.id}`).set(as(rahul))).body).toMatchObject({ mrp: '62.00', sellingPrice: '60.00', effectivePrice: '58.00' });

    const items = [{ productId: colgate.id, quantity: '3' }, { productId: sugar.id, quantity: '2' }];
    const q = await request(app).post('/api/v1/orders/quote').set(as(rahul)).send({ items });
    // MRP 3 × 62 = 186, pays 3 × 58 = 174 → saves 12 on Colgate; sugar has no MRP.
    expect(q.body.totals).toMatchObject({ total: '266.00', mrpSavings: '12.00' });
    expect(q.body.lines[0].mrp).toBe('62.00');
    const order = await request(app).post('/api/v1/orders').set(as(rahul)).send({ paymentMethod: 'CASH', items });
    expect(order.body).toMatchObject({ grandTotal: '266.00', mrpSavings: '12.00' });
    expect(order.body.items.find((i: { productId: number }) => i.productId === colgate.id).mrp).toBe('62.00');

    // A later MRP change doesn't rewrite the old bill.
    await request(app).put(`/api/v1/products/${colgate.id}`).set(as(shop.ownerToken)).send({ mrp: '65.00' });
    const again = await request(app).get(`/api/v1/orders/${order.body.id}`).set(as(rahul));
    expect(again.body.mrpSavings).toBe('12.00');
  });
});

describe('bulk import and export', () => {
  beforeEach(resetDb);

  it('imports the sample file: checks first, saves only when asked, creates categories, stock and names', async () => {
    const shop = await buildShop('BULKA');
    const csv = fs.readFileSync(path.join(__dirname, 'data', 'sample-grocery-products.csv'), 'utf8');
    const preview = await importCsv(shop.ownerToken, csv);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ applied: false, ok: true, summary: { rows: 68, create: 68, update: 0, errors: 0 } });
    expect(preview.body.summary.newCategories).toHaveLength(10);
    const [[before]] = (await pool.query('SELECT COUNT(*) AS n FROM products WHERE shop_id = ?', [shop.shopId])) as unknown as [{ n: number }[]];
    expect(Number(before.n)).toBe(0); // a preview saves nothing

    const saved = await importCsv(shop.ownerToken, csv, true);
    expect(saved.body).toMatchObject({ applied: true, summary: { create: 68 } });
    const sugar = (await request(app).get('/api/v1/products').query({ q: 'साखर' }).set(as(shop.ownerToken))).body.data[0];
    expect(sugar).toMatchObject({ productCode: 'SUGAR-LOOSE', name: 'Sugar', nameHi: 'चीनी', mrp: null, sellingPrice: '46.00', currentStock: '100.000' });
    const cats = (await request(app).get('/api/v1/categories').set(as(shop.ownerToken))).body;
    expect((cats.data ?? cats).length).toBe(10);

    // Importing the same file again changes nothing.
    const again = await importCsv(shop.ownerToken, csv);
    expect(again.body.summary).toMatchObject({ create: 0, update: 0, unchanged: 68, errors: 0 });
  });

  it('updates existing products by code, only the filled-in cells, and never their stock', async () => {
    const shop = await buildShop('BULKB');
    await importCsv(shop.ownerToken, `${HEADER}\nRICE-1,Rice,तांदूळ,चावल,chawal,Staples,KG,,50,60,5,40,ACTIVE`, true);
    const res = await importCsv(shop.ownerToken, `product_code,name,unit,selling_price,opening_stock,mrp\nrice-1,,,62.50,999,`, true);
    expect(res.body.rows[0]).toMatchObject({ action: 'UPDATE', changes: ['selling_price'] });
    expect(res.body.rows[0].warnings[0]).toMatch(/opening_stock is ignored/);
    const rice = (await request(app).get('/api/v1/products').query({ q: 'RICE-1' }).set(as(shop.ownerToken))).body.data[0];
    expect(rice).toMatchObject({ name: 'Rice', nameMr: 'तांदूळ', sellingPrice: '62.50', currentStock: '40.000' });
  });

  it('reports every bad row with its line number and saves nothing', async () => {
    const shop = await buildShop('BULKC');
    await importCsv(shop.ownerToken, `${HEADER}\nOLD-1,Old,,,,,KG,,10,12,0,5,`, true);
    const csv = [
      HEADER,
      'GOOD-1,Good product,,,,,PIECE,20,15,18,0,10,',
      ',No code,,,,,KG,,10,12,0,0,', // line 3
      'BAD-2,Bad unit,,,,,BOX,,10,12,0,0,', // line 4
      'BAD-3,Above MRP,,,,,PIECE,20,15,25,0,0,', // line 5
      'GOOD-1,Duplicate code,,,,,PIECE,,15,18,0,0,', // line 6
      'OLD-1,Old,,,,,PIECE,,,,,,', // line 7: unit change
      'BAD-4,Bad price,,,,,KG,,ten,12.555,0,0,', // line 8
    ].join('\n');
    const res = await importCsv(shop.ownerToken, csv, true);
    expect(res.body.applied).toBe(false);
    expect(res.body.summary.errors).toBe(6);
    const byLine = Object.fromEntries(res.body.rows.map((r: { line: number; errors: string[] }) => [r.line, r.errors.join(' | ')]));
    expect(byLine[3]).toMatch(/product_code/);
    expect(byLine[4]).toMatch(/unit/);
    expect(byLine[5]).toMatch(/more than the MRP/);
    expect(byLine[6]).toMatch(/also on line 2/);
    expect(byLine[7]).toMatch(/unit can't change/);
    expect(byLine[8]).toMatch(/purchase_price|selling_price/);
    const [[n]] = (await pool.query("SELECT COUNT(*) AS n FROM products WHERE product_code = 'GOOD-1'")) as unknown as [{ n: number }[]];
    expect(Number(n.n)).toBe(0);
    // A file without the needed columns is refused up front.
    const noCols = await importCsv(shop.ownerToken, 'foo,bar\n1,2');
    expect(noCols.body.headerErrors.length).toBeGreaterThan(0);
  });

  it('accepts what Excel and people actually type: ₹, thousands commas, "kg", "pcs", other column names', async () => {
    const shop = await buildShop('BULKD');
    const csv = 'Code;Product Name;Unit;MRP;Cost;Price;Stock\nGHEE-1;Ghee 1 L;pcs;₹ 1,250.00;1,050;"1,199.50";6';
    const res = await importCsv(shop.ownerToken, csv, true);
    expect(res.body).toMatchObject({ applied: true, summary: { create: 1 } });
    const ghee = (await request(app).get('/api/v1/products').query({ q: 'GHEE-1' }).set(as(shop.ownerToken))).body.data[0];
    expect(ghee).toMatchObject({ unit: 'PIECE', mrp: '1250.00', purchasePrice: '1050.00', sellingPrice: '1199.50', currentStock: '6.000' });
  });

  it('exports every product with all three names and stock, and the export imports back unchanged', async () => {
    const shop = await buildShop('BULKE');
    const other = await buildShop('BULKF');
    await importCsv(shop.ownerToken, `${HEADER}\nSUGAR-1,Sugar,साखर,चीनी,"cheeni, sakhar",Staples,KG,,40,46,10,50,ACTIVE`, true);
    await createProduct(other.ownerToken, { name: 'Other shop thing' });
    const res = await request(app).get('/api/v1/products/export').set(as(shop.ownerToken));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    const rows = parseCsv(res.text);
    expect(rows[0]).toContain('current_stock');
    expect(rows).toHaveLength(2); // only this shop's product
    expect(rows[1]).toEqual(['SUGAR-1', 'Sugar', '', '', 'साखर', 'चीनी', 'cheeni, sakhar', 'Staples', 'KG', '', '40.00', '46.00', '10.000', '', 'ACTIVE', '50.000']);
    expect((await importCsv(shop.ownerToken, res.text)).body.summary).toMatchObject({ unchanged: 1, errors: 0 });
    const tpl = await request(app).get('/api/v1/products/export?template=1').set(as(shop.ownerToken));
    expect(parseCsv(tpl.text)).toHaveLength(5);
  });

  it('only the owner and manager can import or export', async () => {
    const shop = await buildShop('BULKG');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100950001');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100950002');
    const rahul = await registerCustomer('BULKG', '9200950002');
    for (const t of [staff, rahul]) {
      expect((await request(app).get('/api/v1/products/export').set(as(t))).status).toBe(403);
      expect((await importCsv(t, `${HEADER}\nX,X,,,,,KG,,1,2,0,0,`)).status).toBe(403);
    }
    expect((await request(app).get('/api/v1/products/export').set(as(manager))).status).toBe(200);
  });
});
