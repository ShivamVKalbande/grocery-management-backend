import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, registerCustomer } from './fixtures';

const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const addSize = (token: string, body: object) =>
  request(app).post('/api/v1/products').set(as(token)).send({ unit: 'PIECE', purchasePrice: '50.00', openingStock: '10', name: 'x', ...body });

beforeEach(resetDb);
afterAll(closeDb);

async function luxShop(code: string, mobile: string) {
  const shop = await buildShop(code);
  const cat = await request(app).post('/api/v1/categories').set(as(shop.ownerToken)).send({ name: 'Personal Care' });
  const lux = (await request(app).post('/api/v1/products').set(as(shop.ownerToken)).send({
    productCode: 'LUX-100', name: 'Lux Soap', nameMr: 'लक्स साबण', keywords: 'soap', categoryId: cat.body.id, unit: 'PIECE', mrp: '35.00', purchasePrice: '28.00', sellingPrice: '33.00', openingStock: '24',
  })).body as { id: number };
  const rahul = await registerCustomer(code, mobile);
  return { shop, lux, rahul, categoryId: cat.body.id as number };
}

describe('Sizes and packs of one product', () => {
  it('adds sizes inside one product: the first one asks what size the product itself is', async () => {
    const { shop, lux, categoryId } = await luxShop('SZA', '9200880001');

    const noMain = await addSize(shop.ownerToken, { sizeOf: lux.id, productCode: 'LUX-200', sizeLabel: '200 g', mrp: '65.00', sellingPrice: '62.00' });
    expect(noMain.status).toBe(400);
    expect(noMain.body.error.code).toBe('MAIN_NEEDS_SIZE');

    const s200 = await addSize(shop.ownerToken, { sizeOf: lux.id, mainSizeLabel: '100 g', productCode: 'LUX-200', sizeLabel: '200 g', mrp: '65.00', sellingPrice: '62.00' });
    expect(s200.status).toBe(201);
    // Name, Marathi name, search words and category come from Lux Soap.
    expect(s200.body).toMatchObject({ name: 'Lux Soap', nameMr: 'लक्स साबण', keywords: 'soap', categoryId, sizeLabel: '200 g', sizeOf: lux.id, sellingPrice: '62.00', currentStock: '10.000' });

    const pack = await addSize(shop.ownerToken, { sizeOf: s200.body.id, productCode: 'LUX-4PK', sizeLabel: 'Pack of 4', mrp: '135.00', sellingPrice: '125.00' });
    expect(pack.body.sizeOf).toBe(lux.id); // a size of a size goes under the main product

    expect((await addSize(shop.ownerToken, { sizeOf: lux.id, productCode: 'LUX-X', sizeLabel: '200 G', sellingPrice: '60.00' })).body.error.code).toBe('SIZE_EXISTS');
    expect((await addSize(shop.ownerToken, { sizeOf: lux.id, productCode: 'LUX-Y', sellingPrice: '60.00' })).body.error.code).toBe('SIZE_REQUIRED');

    // Staff list: each size is its own row, kept together under the main one.
    const list = (await request(app).get('/api/v1/products?q=lux').set(as(shop.ownerToken))).body.data;
    expect(list.map((p: { productCode: string; sizeLabel: string }) => `${p.productCode}:${p.sizeLabel}`)).toEqual(['LUX-100:100 g', 'LUX-200:200 g', 'LUX-4PK:Pack of 4']);
  });

  it('renaming the main product renames its sizes; a size cannot change the shared details', async () => {
    const { shop, lux } = await luxShop('SZB', '9200880002');
    const s200 = await addSize(shop.ownerToken, { sizeOf: lux.id, mainSizeLabel: '100 g', productCode: 'LUX-200', sizeLabel: '200 g', mrp: '65.00', sellingPrice: '62.00' });
    await request(app).put(`/api/v1/products/${lux.id}`).set(as(shop.ownerToken)).send({ name: 'Lux Soft Touch', nameHi: 'लक्स' });
    const after = (await request(app).get(`/api/v1/products/${s200.body.id}`).set(as(shop.ownerToken))).body;
    expect(after).toMatchObject({ name: 'Lux Soft Touch', nameHi: 'लक्स' });

    const tried = await request(app).put(`/api/v1/products/${s200.body.id}`).set(as(shop.ownerToken)).send({ name: 'Something else', sellingPrice: '60.00', sizeLabel: '250 g' });
    expect(tried.body).toMatchObject({ name: 'Lux Soft Touch', sellingPrice: '60.00', sizeLabel: '250 g' });

    expect((await request(app).put(`/api/v1/products/${lux.id}`).set(as(shop.ownerToken)).send({ sizeLabel: null })).body.error.code).toBe('SIZE_REQUIRED');
    const del = await request(app).delete(`/api/v1/products/${lux.id}`).set(as(shop.ownerToken));
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('HAS_SIZES');
    expect((await request(app).delete(`/api/v1/products/${s200.body.id}`).set(as(shop.ownerToken))).status).toBe(204);
    expect((await request(app).delete(`/api/v1/products/${lux.id}`).set(as(shop.ownerToken))).status).toBe(204);
  });

  it('customers see one Lux card with a button per size; each size has its own price, MRP, stock and offer', async () => {
    const { shop, lux, rahul } = await luxShop('SZC', '9200880003');
    const s200 = await addSize(shop.ownerToken, { sizeOf: lux.id, mainSizeLabel: '100 g', productCode: 'LUX-200', sizeLabel: '200 g', mrp: '65.00', sellingPrice: '62.00' });
    const pack = await addSize(shop.ownerToken, { sizeOf: lux.id, productCode: 'LUX-4PK', sizeLabel: 'Pack of 4', mrp: '135.00', sellingPrice: '125.00', openingStock: '0' });
    await request(app).post(`/api/v1/products/${s200.body.id}/discounts`).set(as(shop.ownerToken)).send({ discountType: 'FLAT', value: '5' });
    await createProduct(shop.ownerToken, { name: 'Dove', unit: 'PIECE', sellingPrice: '50.00', openingStock: '5' });

    const res = await request(app).get('/api/v1/products').set(as(rahul));
    expect(res.body.total).toBe(2); // Lux (one card) + Dove
    const card = res.body.data.find((p: { name: string }) => p.name === 'Lux Soap');
    expect(card).toMatchObject({ id: lux.id, groupId: lux.id, sizeLabel: '100 g', sellingPrice: '33.00' });
    expect(card.sizes.map((s: { id: number; sizeLabel: string; effectivePrice: string; inStock: boolean }) => [s.id, s.sizeLabel, s.effectivePrice, s.inStock])).toEqual([
      [lux.id, '100 g', '33.00', true],
      [s200.body.id, '200 g', '57.00', true],
      [pack.body.id, 'Pack of 4', '125.00', false],
    ]);
    expect(card.sizes[1]).not.toHaveProperty('purchasePrice');

    // Search finds the card by a size, and offers-first counts any size's offer.
    const bySize = (await request(app).get('/api/v1/products?q=pack').set(as(rahul))).body.data;
    expect(bySize.map((p: { name: string }) => p.name)).toEqual(['Lux Soap']);
    expect((await request(app).get('/api/v1/products?sort=offers').set(as(rahul))).body.data[0].name).toBe('Lux Soap');

    // An inactive size disappears from the buttons; the card stays with the rest.
    await request(app).put(`/api/v1/products/${lux.id}`).set(as(shop.ownerToken)).send({ status: 'INACTIVE' });
    const left = (await request(app).get('/api/v1/products?q=lux').set(as(rahul))).body.data[0];
    expect(left.sizes.map((s: { sizeLabel: string }) => s.sizeLabel)).toEqual(['200 g', 'Pack of 4']);
    expect(left).toMatchObject({ id: s200.body.id, groupId: lux.id });
  });

  it('bills, orders and low-stock alerts say which size', async () => {
    const { shop, lux, rahul } = await luxShop('SZD', '9200880004');
    const s200 = await addSize(shop.ownerToken, { sizeOf: lux.id, mainSizeLabel: '100 g', productCode: 'LUX-200', sizeLabel: '200 g', mrp: '65.00', sellingPrice: '62.00', minStockThreshold: '9' });
    const order = await request(app).post('/api/v1/orders').set(as(rahul)).send({ items: [{ productId: s200.body.id, quantity: '2' }, { productId: lux.id, quantity: '1' }], paymentMethod: 'CASH' });
    expect(order.status).toBe(201);
    expect(order.body.items.map((i: { productName: string }) => i.productName).sort()).toEqual(['Lux Soap 100 g', 'Lux Soap 200 g']);
    expect(order.body.grandTotal).toBe('157.00');
    const low = (await request(app).get('/api/v1/inventory/low-stock').set(as(shop.ownerToken))).body;
    expect((low.data ?? low).map((r: { name: string }) => r.name)).toContain('Lux Soap 200 g');
  });

  it('CSV: export and import carry sizes; a size row points at its main product by code', async () => {
    const shop = await buildShop('SZE');
    const csv = [
      'product_code,name,size,size_of,category,unit,mrp,purchase_price,selling_price,opening_stock',
      'LUX-4PK,,Pack of 4,LUX-100,,PIECE,135,110,125,6',
      'LUX-100,Lux Soap,100 g,,Personal Care,PIECE,35,28,33,24',
      'LUX-200,,200 g,LUX-100,,PIECE,65,54,62,12',
      'BAD-1,,1 kg,NOPE,,PIECE,,10,12,1',
    ].join('\n');
    const dry = await request(app).post('/api/v1/products/import').set(as(shop.ownerToken)).send({ csv });
    expect(dry.body.summary).toMatchObject({ create: 3, errors: 1 });
    expect(dry.body.rows[3].errors[0]).toMatch(/no product with code NOPE/);

    const ok = await request(app).post('/api/v1/products/import').set(as(shop.ownerToken)).send({ csv: csv.split('\n').slice(0, 4).join('\n'), apply: true });
    expect(ok.body).toMatchObject({ applied: true, summary: { create: 3 } });
    const list = (await request(app).get('/api/v1/products').set(as(shop.ownerToken))).body.data;
    expect(list.map((p: { productCode: string; name: string; sizeLabel: string; categoryId: number | null }) => [p.productCode, p.name, p.sizeLabel, !!p.categoryId])).toEqual([
      ['LUX-100', 'Lux Soap', '100 g', true],
      ['LUX-4PK', 'Lux Soap', 'Pack of 4', true],
      ['LUX-200', 'Lux Soap', '200 g', true],
    ]);

    const out = (await request(app).get('/api/v1/products/export').set(as(shop.ownerToken))).text;
    expect(out).toMatch(/LUX-200,Lux Soap,200 g,LUX-100,/);
  });
});
