import request from 'supertest';
import { pool } from '../src/config/database';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const sell = (token: string, productId: number, quantity: string) =>
  request(app).post('/api/v1/orders/counter').set(as(token)).send({ items: [{ productId, quantity }], paidNow: true });
const receive = (token: string, productId: number, body: object) => request(app).post(`/api/v1/inventory/${productId}/adjust`).set(as(token)).send({ type: 'PURCHASE', ...body });
const batches = async (token: string, productId: number) =>
  (await request(app).get(`/api/v1/inventory/${productId}`).set(as(token))).body.batches.map((b: { quantityLeft: string; purchasePrice: string }) => `${b.quantityLeft}@${b.purchasePrice}`);
const profitToday = async (token: string) => (await request(app).get('/api/v1/reports/profit').query({ range: 'today' }).set(as(token))).body.totals;

/** Batches must always add up to the stock figure. */
async function expectBatchesMatchStock(productId: number) {
  const [[stock]] = (await pool.query('SELECT current_stock FROM inventory WHERE product_id = ?', [productId])) as unknown as [{ current_stock: string }[]];
  const [[sum]] = (await pool.query('SELECT COALESCE(SUM(quantity_left), 0) AS s FROM stock_batches WHERE product_id = ?', [productId])) as unknown as [{ s: string }[]];
  expect(Number(sum.s)).toBeCloseTo(Number(stock.current_stock), 3);
}

describe('stock batches: each delivery keeps its purchase price, oldest sold first', () => {
  beforeEach(resetDb);

  it('the Colgate example: 5 left at ₹80, 20 more arrive at ₹85 with a new selling price', async () => {
    const shop = await buildShop('BATA');
    const colgate = await createProduct(shop.ownerToken, { name: 'Colgate 100g', unit: 'PIECE', purchasePrice: '80.00', sellingPrice: '95.00', openingStock: '20' });
    expect((await sell(shop.ownerToken, colgate.id, '15')).status).toBe(201);
    expect(await batches(shop.ownerToken, colgate.id)).toEqual(['5.000@80.00']);

    // New stock: what it cost and the new selling price, both from now on.
    const got = await receive(shop.ownerToken, colgate.id, { quantity: '20', purchasePrice: '85.00', sellingPrice: '100.00' });
    expect(got.status).toBe(200);
    expect(got.body.currentStock).toBe('25.000');
    expect(await batches(shop.ownerToken, colgate.id)).toEqual(['5.000@80.00', '20.000@85.00']);
    const product = (await request(app).get(`/api/v1/products/${colgate.id}`).set(as(shop.ownerToken))).body;
    expect(product).toMatchObject({ purchasePrice: '85.00', sellingPrice: '100.00' });

    // "Change price now" (the default): all 25 sell at ₹100. A sale of 7 uses the last 5 at ₹80, then 2 at ₹85: cost ₹570.
    const before = await profitToday(shop.ownerToken);
    const sale = await sell(shop.ownerToken, colgate.id, '7');
    expect(sale.body.grandTotal).toBe('700.00');
    const [[line]] = (await pool.query('SELECT cost_total, cost_price FROM order_items WHERE order_id = ?', [sale.body.id])) as unknown as [{ cost_total: string; cost_price: string }[]];
    expect(line).toEqual({ cost_total: '570.00', cost_price: '81.43' });
    expect(await batches(shop.ownerToken, colgate.id)).toEqual(['18.000@85.00']);

    const after = await profitToday(shop.ownerToken);
    expect(Number(after.cost) - Number(before.cost)).toBeCloseTo(570, 2);
    expect(Number(after.profit) - Number(before.profit)).toBeCloseTo(130, 2);
    await expectBatchesMatchStock(colgate.id);
  });

  it('a cancelled order puts the stock back into the batches it came from', async () => {
    const shop = await buildShop('BATB');
    const p = await createProduct(shop.ownerToken, { unit: 'PIECE', purchasePrice: '80.00', sellingPrice: '95.00', openingStock: '5' });
    await receive(shop.ownerToken, p.id, { quantity: '10', purchasePrice: '85.00' });
    const rahul = await registerCustomer('BATB', '9200900001');
    const order = await request(app).post('/api/v1/orders').set(as(rahul)).send({ paymentMethod: 'CASH', items: [{ productId: p.id, quantity: '7' }] });
    expect(await batches(shop.ownerToken, p.id)).toEqual(['8.000@85.00']);
    await request(app).patch(`/api/v1/orders/${order.body.id}/status`).set(as(rahul)).send({ status: 'CANCELLED' });
    expect(await batches(shop.ownerToken, p.id)).toEqual(['5.000@80.00', '10.000@85.00']);
    await expectBatchesMatchStock(p.id);
  });

  it('removals (damage, expiry, manual) also take the oldest stock; additions without a price use the current one', async () => {
    const shop = await buildShop('BATC');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100900001');
    const p = await createProduct(shop.ownerToken, { unit: 'PIECE', purchasePrice: '80.00', openingStock: '5' });
    await receive(shop.ownerToken, p.id, { quantity: '10', purchasePrice: '85.00' });
    await request(app).post(`/api/v1/inventory/${p.id}/adjust`).set(as(staff)).send({ type: 'DAMAGE', quantity: '3' });
    expect(await batches(shop.ownerToken, p.id)).toEqual(['2.000@80.00', '10.000@85.00']);
    await request(app).post(`/api/v1/inventory/${p.id}/adjust`).set(as(staff)).send({ type: 'MANUAL_ADD', quantity: '1' });
    expect(await batches(shop.ownerToken, p.id)).toEqual(['2.000@80.00', '10.000@85.00', '1.000@85.00']);
    await request(app).post(`/api/v1/inventory/${p.id}/adjust`).set(as(staff)).send({ type: 'ADJUSTMENT', direction: 'REMOVE', quantity: '2.5' });
    expect(await batches(shop.ownerToken, p.id)).toEqual(['9.500@85.00', '1.000@85.00']);
    await expectBatchesMatchStock(p.id);
  });

  it('prices only go with new stock, must be real amounts, and a customer can never see batches', async () => {
    const shop = await buildShop('BATD');
    const p = await createProduct(shop.ownerToken, { unit: 'PIECE', openingStock: '5' });
    expect((await request(app).post(`/api/v1/inventory/${p.id}/adjust`).set(as(shop.ownerToken)).send({ type: 'MANUAL_ADD', quantity: '1', purchasePrice: '10' })).status).toBe(400);
    expect((await receive(shop.ownerToken, p.id, { quantity: '1', purchasePrice: '0' })).status).toBe(400);
    expect((await receive(shop.ownerToken, p.id, { quantity: '1', sellingPrice: '9.999' })).status).toBe(400);
    const rahul = await registerCustomer('BATD', '9200900002');
    expect((await request(app).get(`/api/v1/inventory/${p.id}`).set(as(rahul))).status).toBe(403);
    // Nothing above changed the stock.
    expect((await request(app).get(`/api/v1/inventory/${p.id}`).set(as(shop.ownerToken))).body.currentStock).toBe('5.000');
  });

  it('stock taken in many small sales stays exact', async () => {
    const shop = await buildShop('BATE');
    const sugar = await createProduct(shop.ownerToken, { unit: 'KG', purchasePrice: '33.33', sellingPrice: '36.00', openingStock: '1.5' });
    await receive(shop.ownerToken, sugar.id, { quantity: '2.25', purchasePrice: '34.10' });
    for (const q of ['0.75', '0.5', '0.333', '1']) await sell(shop.ownerToken, sugar.id, q);
    expect(await batches(shop.ownerToken, sugar.id)).toEqual(['1.167@34.10']);
    const [rows] = await pool.query('SELECT cost_total FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.shop_id = ? ORDER BY oi.id', [shop.shopId]);
    // 0.75×33.33=25.00 · 0.5×33.33=16.67 · (0.25×33.33 + 0.083×34.10)=8.33+2.83=11.16 · 1×34.10=34.10
    expect((rows as { cost_total: string }[]).map((r) => r.cost_total)).toEqual(['25.00', '16.67', '11.16', '34.10']);
    await expectBatchesMatchStock(sugar.id);
  });
});

describe('product names in Hindi and Marathi, and search words', () => {
  beforeEach(resetDb);

  const addSugar = (token: string, extra: object = {}) =>
    request(app).post('/api/v1/products').set(as(token)).send({
      productCode: 'SUGAR-1KG', name: 'Sugar', nameHi: 'चीनी', nameMr: 'साखर', keywords: 'cheeni,  शक्कर ,sakhar, cheeni,',
      unit: 'KG', purchasePrice: '33.00', sellingPrice: '36.00', openingStock: '10', ...extra,
    });

  it('stores all three names, tidies the search words, and finds the product by any of them', async () => {
    const shop = await buildShop('LANGA');
    const created = await addSugar(shop.ownerToken);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Sugar', nameHi: 'चीनी', nameMr: 'साखर', keywords: 'cheeni, शक्कर, sakhar' });
    await createProduct(shop.ownerToken, { name: 'Rice' });

    const rahul = await registerCustomer('LANGA', '9200900003');
    for (const q of ['sugar', 'चीनी', 'साखर', 'शक्कर', 'cheeni', 'SAKHAR']) {
      const res = await request(app).get('/api/v1/products').query({ q }).set(as(rahul));
      expect(res.body.data.map((p: { name: string }) => p.name)).toEqual(['Sugar']);
    }
    // Every word must match: "sugar rice" finds neither on its own.
    expect((await request(app).get('/api/v1/products').query({ q: 'sugar rice' }).set(as(rahul))).body.data).toEqual([]);
    expect((await request(app).get('/api/v1/products').query({ q: '%' }).set(as(rahul))).body.data).toEqual([]);

    // Customers see the names, not the shop's search words.
    const seen = (await request(app).get(`/api/v1/products/${created.body.id}`).set(as(rahul))).body;
    expect(seen).toMatchObject({ name: 'Sugar', nameHi: 'चीनी', nameMr: 'साखर' });
    expect(seen).not.toHaveProperty('keywords');
  });

  it('names can be changed or cleared, and another shop’s words never match', async () => {
    const shop = await buildShop('LANGB');
    const other = await buildShop('LANGC');
    const created = await addSugar(shop.ownerToken);
    const edited = await request(app).put(`/api/v1/products/${created.body.id}`).set(as(shop.ownerToken)).send({ nameHi: 'शक्कर', nameMr: '', keywords: '' });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ nameHi: 'शक्कर', nameMr: null, keywords: null });
    expect((await request(app).get('/api/v1/products').query({ q: 'शक्कर' }).set(as(other.ownerToken))).body.data).toEqual([]);
  });

  it('the cart quote and the order carry the names in every language', async () => {
    const shop = await buildShop('LANGD');
    const created = await addSugar(shop.ownerToken);
    const rahul = await registerCustomer('LANGD', '9200900004');
    const quote = await request(app).post('/api/v1/orders/quote').set(as(rahul)).send({ items: [{ productId: created.body.id, quantity: '1' }] });
    expect(quote.body.lines[0]).toMatchObject({ name: 'Sugar', nameHi: 'चीनी', nameMr: 'साखर' });
    const order = await request(app).post('/api/v1/orders').set(as(rahul)).send({ paymentMethod: 'CASH', items: [{ productId: created.body.id, quantity: '1' }] });
    expect(order.body.items[0]).toMatchObject({ productName: 'Sugar', productNameHi: 'चीनी', productNameMr: 'साखर' });
  });
});

describe('filling in a missing purchase price', () => {
  beforeEach(resetDb);
  it('gives stock with no known cost that price, so its sales start counting profit; known-cost stock is untouched', async () => {
    const shop = await buildShop('BATF');
    const p = await createProduct(shop.ownerToken, { unit: 'PIECE', purchasePrice: '80.00', sellingPrice: '95.00', openingStock: '5' });
    await pool.query('UPDATE products SET purchase_price = NULL WHERE id = ?', [p.id]);
    await pool.query('UPDATE stock_batches SET purchase_price = NULL WHERE product_id = ?', [p.id]);
    await receive(shop.ownerToken, p.id, { quantity: '3', purchasePrice: '85.00' });
    await request(app).put(`/api/v1/products/${p.id}`).set(as(shop.ownerToken)).send({ purchasePrice: '82.00' });
    expect(await batches(shop.ownerToken, p.id)).toEqual(['5.000@82.00', '3.000@85.00']);
  });
});

describe('voice search in English, Hindi and Marathi', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { parseCustomerSearch } = require('../src/modules/voice/parser');
  it('keeps only the product words', () => {
    expect(parseCustomerSearch('Show me sugar.')).toBe('sugar');
    expect(parseCustomerSearch('मला साखर दाखवा')).toBe('साखर');
    expect(parseCustomerSearch('मुझे एक किलो चीनी चाहिए।')).toBe('चीनी');
    expect(parseCustomerSearch('2 kilo basmati rice please')).toBe('basmati rice');
    expect(parseCustomerSearch('तांदूळ आहे का?')).toBe('तांदूळ');
    expect(parseCustomerSearch('दिखाओ')).toBe('दिखाओ'); // nothing left: search what was said
  });

  beforeEach(resetDb);
  it('a spoken Marathi phrase finds the product by its Marathi name', async () => {
    const shop = await buildShop('LANGE');
    await request(app).post('/api/v1/products').set(as(shop.ownerToken)).send({ productCode: 'S1', name: 'Sugar', nameMr: 'साखर', unit: 'KG', purchasePrice: '33', sellingPrice: '36', openingStock: '5' });
    const rahul = await registerCustomer('LANGE', '9200900005');
    const v = await request(app).post('/api/v1/voice/search').set(as(rahul)).send({ text: 'मला साखर दाखवा' });
    expect(v.body.query).toBe('साखर');
    expect((await request(app).get('/api/v1/products').query({ q: v.body.query }).set(as(rahul))).body.data[0].name).toBe('Sugar');
  });
});
