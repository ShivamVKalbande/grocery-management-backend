import request from 'supertest';
import { pool, RowDataPacket } from '../src/config/database';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const rows = async (sql: string, params: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, params))[0];
const profit = (token: string, query: Record<string, string> = {}) => request(app).get('/api/v1/reports/profit').query(query).set(as(token));
const sell = (token: string, productId: number, quantity: string) =>
  request(app).post('/api/v1/orders/counter').set(as(token)).send({ items: [{ productId, quantity }], paidNow: true });

describe('purchase price is required, and profit per unit is shown to staff only', () => {
  beforeEach(resetDb);

  it('refuses a product with no purchase price, accepts zero, and won\'t let it be cleared', async () => {
    const shop = await buildShop('PPA');
    const body = { productCode: 'P-1', name: 'Sugar', unit: 'KG', sellingPrice: '50.00' };
    const missing = await request(app).post('/api/v1/products').set(as(shop.ownerToken)).send(body);
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body.error.details)).toContain('purchasePrice');

    const free = await request(app).post('/api/v1/products').set(as(shop.ownerToken)).send({ ...body, purchasePrice: '0' });
    expect(free.status).toBe(201);
    const clear = await request(app).put(`/api/v1/products/${free.body.id}`).set(as(shop.ownerToken)).send({ purchasePrice: null });
    expect(clear.status).toBe(400);
  });

  it('shows profit per unit and margin on what you actually charge today, and hides all of it from customers', async () => {
    const shop = await buildShop('PPB');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00' });
    const plain = await request(app).get(`/api/v1/products/${product.id}`).set(as(shop.ownerToken));
    expect(plain.body).toMatchObject({ purchasePrice: '40.00', profitPerUnit: '10.00', marginPercent: '20.0' });

    await request(app).post(`/api/v1/products/${product.id}/discounts`).set(as(shop.ownerToken)).send({ discountType: 'PERCENT', value: '10' });
    const discounted = await request(app).get(`/api/v1/products/${product.id}`).set(as(shop.ownerToken));
    expect(discounted.body).toMatchObject({ effectivePrice: '45.00', profitPerUnit: '5.00', marginPercent: '11.1' }); // 5 / 45

    const customer = await registerCustomer('PPB', '9200700001');
    const seen = await request(app).get(`/api/v1/products/${product.id}`).set(as(customer));
    for (const leaked of ['purchasePrice', 'profitPerUnit', 'marginPercent']) expect(seen.body).not.toHaveProperty(leaked);
  });
});

describe('adding customers yourselves', () => {
  beforeEach(resetDb);

  it('lets the owner, a manager and staff add a customer with no phone, and no one else', async () => {
    const shop = await buildShop('CUA');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100700001');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100700002');
    const customer = await registerCustomer('CUA', '9200700002');

    for (const [who, token] of [['owner', shop.ownerToken], ['manager', manager], ['staff', staff]] as const) {
      const res = await request(app).post('/api/v1/customers').set(as(token)).send({ name: `Added by ${who}` });
      expect([who, res.status]).toEqual([who, 201]);
      expect(res.body).toMatchObject({ name: `Added by ${who}`, mobile: null, hasAccount: false });
    }
    expect((await request(app).post('/api/v1/customers').set(as(customer)).send({ name: 'Nope Nope' })).status).toBe(403);
  });

  it('rejects the same mobile twice in one shop (pointing at search), but allows it in another shop', async () => {
    const shopA = await buildShop('CUB');
    const shopB = await buildShop('CUC');
    expect((await request(app).post('/api/v1/customers').set(as(shopA.ownerToken)).send({ name: 'Ramesh Kumar', mobile: '9300700001' })).status).toBe(201);
    const dup = await request(app).post('/api/v1/customers').set(as(shopA.ownerToken)).send({ name: 'Ramesh Again', mobile: '9300700001' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CUSTOMER_EXISTS');
    expect((await request(app).post('/api/v1/customers').set(as(shopB.ownerToken)).send({ name: 'Ramesh Kumar', mobile: '9300700001' })).status).toBe(201);
  });

  it('lets staff find a customer to bill, a few matches from their own shop only, without being able to browse the list', async () => {
    const shopA = await buildShop('CUD');
    const shopB = await buildShop('CUE');
    const staff = await createShopUser(shopA.shopId, 'SHOP_STAFF', '9100700003');
    await request(app).post('/api/v1/customers').set(as(shopA.ownerToken)).send({ name: 'Sunita Devi' });
    await request(app).post('/api/v1/customers').set(as(shopB.ownerToken)).send({ name: 'Sunita Rao' });

    const found = await request(app).get('/api/v1/customers/lookup?q=sunita').set(as(staff));
    expect(found.body.data.map((c: { name: string }) => c.name)).toEqual(['Sunita Devi']);
    expect((await request(app).get('/api/v1/customers/lookup?q=s').set(as(staff))).status).toBe(400); // too short to be a search
    expect((await request(app).get('/api/v1/customers').set(as(staff))).status).toBe(403); // no full list or spend figures
  });

  it('shows the owner who has an app account and who doesn\'t', async () => {
    const shop = await buildShop('CUF');
    await registerCustomer('CUF', '9200700003');
    await request(app).post('/api/v1/customers').set(as(shop.ownerToken)).send({ name: 'No Phone Person' });
    const list = await request(app).get('/api/v1/customers').set(as(shop.ownerToken));
    const byName = Object.fromEntries(list.body.data.map((c: { name: string; hasAccount: boolean }) => [c.name, c.hasAccount]));
    expect(byName).toEqual({ 'Test Customer': true, 'No Phone Person': false });
  });
});

describe('staff entering an order for a customer', () => {
  beforeEach(resetDb);

  it('completes, bills and takes cash for a counter sale in one step, and records the cost at that moment', async () => {
    const shop = await buildShop('CSA');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100700004');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '10.000' });

    const res = await request(app).post('/api/v1/orders/counter').set(as(staff)).send({ items: [{ productId: product.id, quantity: '3', unitPrice: '1.00' }], paidNow: true });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'COMPLETED', grandTotal: '150.00', payment: { method: 'CASH', status: 'PAID' }, customer: { name: 'Walk-in customer' } });
    expect(res.body.orderNumber).toBe('CSA-ORD-000001');

    expect((await request(app).get(`/api/v1/invoices/${res.body.id}`).set(as(staff))).status).toBe(200);
    expect((await request(app).get(`/api/v1/inventory/${product.id}`).set(as(shop.ownerToken))).body.currentStock).toBe('7.000');
    expect((await rows('SELECT cost_price FROM order_items WHERE order_id = ?', [res.body.id]))[0].cost_price).toBe('40.00');
    const history = await rows('SELECT to_status FROM order_status_history WHERE order_id = ? ORDER BY id', [res.body.id]);
    expect(history.map((h) => h.to_status)).toEqual(['PLACED', 'COMPLETED']);
  });

  it('without "paid now" it is an ordinary order: placed, cash still to collect, no bill yet, then the normal steps', async () => {
    const shop = await buildShop('CSB');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100700005');
    const product = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    const customer = await request(app).post('/api/v1/customers').set(as(staff)).send({ name: 'Geeta Bai' });

    const res = await request(app).post('/api/v1/orders/counter').set(as(staff)).send({ customerId: customer.body.id, items: [{ productId: product.id, quantity: '2' }], paidNow: false });
    expect(res.body).toMatchObject({ status: 'PLACED', payment: { status: 'PENDING' }, customer: { name: 'Geeta Bai' } });
    expect((await request(app).get(`/api/v1/invoices/${res.body.id}`).set(as(staff))).status).toBe(404);

    await request(app).patch(`/api/v1/orders/${res.body.id}/status`).set(as(staff)).send({ status: 'ACCEPTED' });
    await request(app).post(`/api/v1/payments/${res.body.id}/mark-cash-paid`).set(as(staff));
    expect((await request(app).get(`/api/v1/invoices/${res.body.id}`).set(as(staff))).status).toBe(200);
  });

  it('reuses one "Walk-in customer" record for anonymous sales', async () => {
    const shop = await buildShop('CSC');
    const product = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    await sell(shop.ownerToken, product.id, '1');
    await sell(shop.ownerToken, product.id, '1');
    expect((await rows("SELECT COUNT(*) AS n FROM customers WHERE shop_id = ? AND name = 'Walk-in customer'", [shop.shopId]))[0].n).toBe(1);
  });

  it('puts the order on a registered customer\'s own order list when entered for them', async () => {
    const shop = await buildShop('CSD');
    const product = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    const token = await registerCustomer('CSD', '9200700004');
    const customerId = (await request(app).get('/api/v1/customers').set(as(shop.ownerToken))).body.data[0].id;
    await request(app).post('/api/v1/orders/counter').set(as(shop.ownerToken)).send({ customerId, items: [{ productId: product.id, quantity: '1' }], paidNow: true });
    const mine = await request(app).get('/api/v1/orders').set(as(token));
    expect(mine.body.data).toHaveLength(1);
  });

  it('cannot be used by customers, for another shop\'s customer, or to oversell — and a refused sale changes nothing', async () => {
    const shopA = await buildShop('CSE');
    const shopB = await buildShop('CSF');
    const product = await createProduct(shopA.ownerToken, { openingStock: '2.000' });
    const customer = await registerCustomer('CSE', '9200700005');
    const foreign = await request(app).post('/api/v1/customers').set(as(shopB.ownerToken)).send({ name: 'Other Shop Person' });

    const body = { items: [{ productId: product.id, quantity: '1' }], paidNow: true };
    expect((await request(app).post('/api/v1/orders/counter').set(as(customer)).send(body)).status).toBe(403);
    expect((await request(app).post('/api/v1/orders/counter').set(as(shopA.ownerToken)).send({ ...body, customerId: foreign.body.id })).status).toBe(404);
    const tooMany = await request(app).post('/api/v1/orders/counter').set(as(shopA.ownerToken)).send({ items: [{ productId: product.id, quantity: '99' }], paidNow: true });
    expect(tooMany.status).toBe(409);
    expect((await request(app).get(`/api/v1/inventory/${product.id}`).set(as(shopA.ownerToken))).body.currentStock).toBe('2.000');
    expect((await rows('SELECT COUNT(*) AS n FROM orders WHERE shop_id = ?', [shopA.shopId]))[0].n).toBe(0);
  });

  it('is traceable: the audit log names who entered the sale', async () => {
    const shop = await buildShop('CSG');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100700006');
    const product = await createProduct(shop.ownerToken, { openingStock: '5.000' });
    await sell(staff, product.id, '1');
    const log = await rows("SELECT user_id FROM audit_logs WHERE action = 'CREATE_ORDER_COUNTER' AND shop_id = ?", [shop.shopId]);
    const staffId = JSON.parse(Buffer.from(staff.split('.')[1], 'base64').toString()).userId;
    expect(log[0].user_id).toBe(staffId);
  });
});

describe('profit', () => {
  beforeEach(resetDb);

  it('is sales minus what the goods cost, with the margin on that', async () => {
    const shop = await buildShop('PRA');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '20.000' });
    await sell(shop.ownerToken, product.id, '3');
    const r = await profit(shop.ownerToken);
    expect(r.status).toBe(200);
    expect(r.body.totals).toMatchObject({ sales: '150.00', cost: '120.00', profit: '30.00', marginPercent: '20.0', orders: 1, uncostedLines: 0 });
    expect(r.body.points[0].period).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('counts a discount against profit (you sold for less)', async () => {
    const shop = await buildShop('PRB');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '20.000' });
    await request(app).post(`/api/v1/products/${product.id}/discounts`).set(as(shop.ownerToken)).send({ discountType: 'PERCENT', value: '10' });
    await sell(shop.ownerToken, product.id, '3'); // 3 x 45 = 135, cost 120
    expect((await profit(shop.ownerToken)).body.totals).toMatchObject({ sales: '135.00', cost: '120.00', profit: '15.00', marginPercent: '11.1' });
  });

  it('keeps each sale at the cost of the stock it came from, even after the purchase price changes', async () => {
    const shop = await buildShop('PRC');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '20.000' });
    await sell(shop.ownerToken, product.id, '3'); // cost 120 at 40 each
    // Editing the price doesn't re-price the 17 already on the shelf: they were bought at 40.
    await request(app).put(`/api/v1/products/${product.id}`).set(as(shop.ownerToken)).send({ purchasePrice: '45.00' });
    await sell(shop.ownerToken, product.id, '1'); // cost 40
    expect((await profit(shop.ownerToken)).body.totals).toMatchObject({ sales: '200.00', cost: '160.00', profit: '40.00' });
    // Stock received at 45 is sold after the older stock.
    await request(app).post(`/api/v1/inventory/${product.id}/adjust`).set(as(shop.ownerToken)).send({ type: 'PURCHASE', quantity: '5', purchasePrice: '45.00' });
    await sell(shop.ownerToken, product.id, '18'); // 16 at 40 + 2 at 45 = 730
    expect((await profit(shop.ownerToken)).body.totals).toMatchObject({ cost: '890.00' });
    // And the earlier sales were never rewritten.
    const [first] = await rows('SELECT cost_total FROM order_items ORDER BY id LIMIT 1');
    expect(first.cost_total).toBe('120.00');
  });

  it('rounds the cost of a fractional quantity the same way as the sale line', async () => {
    const shop = await buildShop('PRD');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '60.00', purchasePrice: '33.33', openingStock: '10.000' });
    await sell(shop.ownerToken, product.id, '0.375'); // sale 22.50, cost 33.33 x 0.375 = 12.49875 -> 12.50
    expect((await profit(shop.ownerToken)).body.totals).toMatchObject({ sales: '22.50', cost: '12.50', profit: '10.00' });
  });

  it('leaves cancelled orders out', async () => {
    const shop = await buildShop('PRE');
    const product = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    const customer = await registerCustomer('PRE', '9200700006');
    const order = await request(app).post('/api/v1/orders').set(as(customer)).send({ items: [{ productId: product.id, quantity: '2' }], paymentMethod: 'CASH' });
    expect((await profit(shop.ownerToken)).body.totals.profit).toBe('20.00');
    await request(app).patch(`/api/v1/orders/${order.body.id}/status`).set(as(customer)).send({ status: 'CANCELLED' });
    expect((await profit(shop.ownerToken)).body.totals).toMatchObject({ sales: '0.00', profit: '0.00', orders: 0 });
  });

  it('also applies to orders customers place themselves in the app', async () => {
    const shop = await buildShop('PRF');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '10.000' });
    const customer = await registerCustomer('PRF', '9200700007');
    const order = await request(app).post('/api/v1/orders').set(as(customer)).send({ items: [{ productId: product.id, quantity: '1' }], paymentMethod: 'CASH' });
    expect((await rows('SELECT cost_price FROM order_items WHERE order_id = ?', [order.body.id]))[0].cost_price).toBe('40.00');
  });

  it('never overstates profit: lines with no known cost are left out and counted', async () => {
    const shop = await buildShop('PRG');
    const known = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '10.000' });
    const legacy = await createProduct(shop.ownerToken, { name: 'Old Item', sellingPrice: '30.00', openingStock: '10.000' });
    await pool.query('UPDATE products SET purchase_price = NULL WHERE id = ?', [legacy.id]); // an old product from before cost was required
    await pool.query('UPDATE stock_batches SET purchase_price = NULL WHERE product_id = ?', [legacy.id]); // ...and its stock
    await request(app).post('/api/v1/orders/counter').set(as(shop.ownerToken)).send({ items: [{ productId: known.id, quantity: '1' }, { productId: legacy.id, quantity: '1' }], paidNow: true });
    const r = await profit(shop.ownerToken);
    expect(r.body.totals).toMatchObject({ sales: '80.00', costedSales: '50.00', cost: '40.00', profit: '10.00', uncostedLines: 1 });
    expect(r.body.topProducts.find((p: { productName: string }) => p.productName === 'Old Item').uncostedLines).toBe(1);
  });

  it('shows margin as null (not NaN or zero) when nothing sold has a known cost', async () => {
    const shop = await buildShop('PRH');
    const legacy = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    await pool.query('UPDATE products SET purchase_price = NULL WHERE id = ?', [legacy.id]);
    await pool.query('UPDATE stock_batches SET purchase_price = NULL WHERE product_id = ?', [legacy.id]);
    await sell(shop.ownerToken, legacy.id, '1');
    expect((await profit(shop.ownerToken)).body.totals).toMatchObject({ profit: '0.00', marginPercent: null, uncostedLines: 1 });
  });

  it('ranks products by profit, filters by date, and groups by month', async () => {
    const shop = await buildShop('PRI');
    const small = await createProduct(shop.ownerToken, { name: 'Small Earner', sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '10.000' });
    const big = await createProduct(shop.ownerToken, { name: 'Big Earner', sellingPrice: '100.00', purchasePrice: '60.00', openingStock: '10.000' });
    await sell(shop.ownerToken, small.id, '1');
    await sell(shop.ownerToken, big.id, '1');
    const r = await profit(shop.ownerToken);
    expect(r.body.topProducts.map((p: { productName: string }) => p.productName)).toEqual(['Big Earner', 'Small Earner']);
    expect(r.body.topProducts[0]).toMatchObject({ sales: '100.00', cost: '60.00', profit: '40.00' });

    const yesterdayEnd = new Date(); yesterdayEnd.setDate(yesterdayEnd.getDate() - 1); yesterdayEnd.setHours(23, 59, 59, 999);
    const old = await profit(shop.ownerToken, { dateTo: yesterdayEnd.toISOString() });
    expect(old.body.totals).toMatchObject({ sales: '0.00', profit: '0.00' });
    expect((await profit(shop.ownerToken, { groupBy: 'month' })).body.points[0].period).toMatch(/^\d{4}-\d{2}$/);
  });

  it('is for owners and managers only, and feeds today\'s profit on the dashboard', async () => {
    const shop = await buildShop('PRJ');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100700007');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100700008');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '10.000' });
    await sell(shop.ownerToken, product.id, '2');

    expect((await profit(staff)).status).toBe(403);
    expect((await profit(manager)).status).toBe(200);
    const dash = await request(app).get('/api/v1/reports/dashboard').set(as(shop.ownerToken));
    expect(dash.body).toMatchObject({ todaysSales: '100.00', todaysProfit: '20.00', todaysUncostedLines: 0 });
    expect(dash.body).not.toHaveProperty('todaysCost');
  });

  it('is private to each shop', async () => {
    const shopA = await buildShop('PRK');
    const shopB = await buildShop('PRL');
    const product = await createProduct(shopA.ownerToken, { openingStock: '10.000' });
    await sell(shopA.ownerToken, product.id, '1');
    expect((await profit(shopB.ownerToken)).body.totals).toMatchObject({ sales: '0.00', profit: '0.00', orders: 0 });
  });
});
