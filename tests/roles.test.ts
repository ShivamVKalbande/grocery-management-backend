import request from 'supertest';
import { pool } from '../src/config/database';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createCategory, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);

const userIdOf = (token: string): number => JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).userId;
const as = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('shop staff can build the product list customers see', () => {
  beforeEach(resetDb);

  it('creates a category and a product, and customers see it straight away', async () => {
    const shop = await buildShop('STFA');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100500001');
    const customer = await registerCustomer('STFA', '9200500001');

    const catId = await createCategory(staff, 'Grocery');
    expect(catId).toBeGreaterThan(0);
    const created = await request(app).post('/api/v1/products').set(as(staff)).send({ productCode: 'S-1', name: 'Staff Added Sugar', categoryId: catId, unit: 'KG', sellingPrice: '50.00', purchasePrice: '40.00', openingStock: '10.000' });
    expect(created.status).toBe(201);

    const seen = await request(app).get('/api/v1/products').set(as(customer));
    expect(seen.body.data.map((p: { name: string }) => p.name)).toEqual(['Staff Added Sugar']);
  });

  it('edits prices, applies a discount, and removes a product', async () => {
    const shop = await buildShop('STFB');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100500002');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00' });

    expect((await request(app).put(`/api/v1/products/${product.id}`).set(as(staff)).send({ sellingPrice: '52.00' })).body.sellingPrice).toBe('52.00');
    expect((await request(app).post(`/api/v1/products/${product.id}/discounts`).set(as(staff)).send({ discountType: 'PERCENT', value: '10' })).status).toBe(201);
    expect((await request(app).get(`/api/v1/products/${product.id}`).set(as(staff))).body.effectivePrice).toBe('46.80');
    expect((await request(app).delete(`/api/v1/products/${product.id}`).set(as(staff))).status).toBe(204);
  });

  it('is recorded against the staff member in the audit log, so changes can be traced to a person', async () => {
    const shop = await buildShop('STFC');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100500003');
    await createProduct(staff, { productCode: 'TRACE-1' });
    const [rows] = await pool.query<import('../src/config/database').RowDataPacket[]>("SELECT user_id FROM audit_logs WHERE action = 'CREATE_PRODUCT' AND shop_id = ?", [shop.shopId]);
    expect(rows[0].user_id).toBe(userIdOf(staff));
  });

  it('only ever lands in the staff member\'s own shop', async () => {
    const shopA = await buildShop('STFD');
    const shopB = await buildShop('STFE');
    const staffA = await createShopUser(shopA.shopId, 'SHOP_STAFF', '9100500004');
    await createProduct(staffA, { name: 'Only In A' });
    expect((await request(app).get('/api/v1/products').set(as(shopB.ownerToken))).body.data).toHaveLength(0);
  });

  it('customers still cannot create products', async () => {
    const shop = await buildShop('STFF');
    const customer = await registerCustomer('STFF', '9200500002');
    const res = await request(app).post('/api/v1/products').set(as(customer)).send({ productCode: 'X', name: 'X', unit: 'KG', sellingPrice: '1.00' });
    expect(res.status).toBe(403);
  });
});

describe('what staff still cannot see or do', () => {
  beforeEach(resetDb);

  it('is kept out of the customer list, dashboard, reports, voice commands and the low-stock report', async () => {
    const shop = await buildShop('STFG');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100500005');
    for (const path of ['/api/v1/customers', '/api/v1/reports/dashboard', '/api/v1/reports/sales', '/api/v1/reports/payments', '/api/v1/inventory/low-stock']) {
      expect([path, (await request(app).get(path).set(as(staff))).status]).toEqual([path, 403]);
    }
    const voice = await request(app).post('/api/v1/voice/command').set(as(staff)).send({ text: 'How much sugar is available?' });
    expect(voice.status).toBe(403);
  });
});

describe('what staff do day to day', () => {
  beforeEach(resetDb);

  it('adjusts stock, moves an order along, marks cash received, and reads notifications', async () => {
    const shop = await buildShop('STFH');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100500006');
    const product = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    const customer = await registerCustomer('STFH', '9200500003');
    const order = await request(app).post('/api/v1/orders').set(as(customer)).send({ items: [{ productId: product.id, quantity: '1' }], paymentMethod: 'CASH' });

    expect((await request(app).post(`/api/v1/inventory/${product.id}/adjust`).set(as(staff)).send({ type: 'PURCHASE', quantity: '5' })).status).toBe(200);
    expect((await request(app).patch(`/api/v1/orders/${order.body.id}/status`).set(as(staff)).send({ status: 'ACCEPTED' })).body.status).toBe('ACCEPTED');
    expect((await request(app).get(`/api/v1/orders/${order.body.id}`).set(as(staff))).body.customer.name).toBe('Test Customer');
    expect((await request(app).post(`/api/v1/payments/${order.body.id}/mark-cash-paid`).set(as(staff))).status).toBe(200);
    expect((await request(app).get('/api/v1/notifications').set(as(staff))).status).toBe(200);
  });
});

describe('managers', () => {
  beforeEach(resetDb);

  it('can build the catalogue and see customers, like the owner', async () => {
    const shop = await buildShop('MGRA');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100500007');
    await registerCustomer('MGRA', '9200500004');
    expect((await request(app).post('/api/v1/categories').set(as(manager)).send({ name: 'Dairy' })).status).toBe(201);
    const customers = await request(app).get('/api/v1/customers').set(as(manager));
    expect(customers.status).toBe(200);
    expect(customers.body.total).toBe(1);
  });
});
