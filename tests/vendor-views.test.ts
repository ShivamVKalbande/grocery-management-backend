import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, registerCustomer } from './fixtures';

afterAll(closeDb);

async function order(token: string, productId: number, quantity: string) {
  const res = await request(app).post('/api/v1/orders').set('Authorization', `Bearer ${token}`).send({ items: [{ productId, quantity }], paymentMethod: 'CASH' });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

describe('vendor customer list', () => {
  beforeEach(resetDb);

  it('lists only this shop\'s customers, with order count and spend that ignores cancelled orders', async () => {
    const shopA = await buildShop('CUSA');
    const shopB = await buildShop('CUSB');
    const product = await createProduct(shopA.ownerToken, { sellingPrice: '50.00', openingStock: '100.000' });
    const rahul = await registerCustomer('CUSA', '9800400001');
    await registerCustomer('CUSB', '9800400002'); // belongs to the other shop

    await order(rahul, product.id, '2'); // 100.00
    const cancelled = await order(rahul, product.id, '1'); // 50.00, then cancelled
    await request(app).patch(`/api/v1/orders/${cancelled}/status`).set('Authorization', `Bearer ${rahul}`).send({ status: 'CANCELLED' });

    const list = await request(app).get('/api/v1/customers').set('Authorization', `Bearer ${shopA.ownerToken}`);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({ name: 'Test Customer', mobile: '9800400001', orderCount: 2, totalSpent: '100.00' });

    const other = await request(app).get('/api/v1/customers').set('Authorization', `Bearer ${shopB.ownerToken}`);
    expect(other.body.data.map((c: { mobile: string }) => c.mobile)).toEqual(['9800400002']);
  });

  it('supports search by name or mobile and rejects customers', async () => {
    const shop = await buildShop('CUSC');
    const c1 = await registerCustomer('CUSC', '9800400003');
    await registerCustomer('CUSC', '9800400004');
    const hit = await request(app).get('/api/v1/customers?q=0003').set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(hit.body.data).toHaveLength(1);
    expect((await request(app).get('/api/v1/customers').set('Authorization', `Bearer ${c1}`)).status).toBe(403);
  });
});

describe('orders show staff who the customer is', () => {
  beforeEach(resetDb);

  it('includes customer name/mobile for the shop, but not as a separate block for the customer', async () => {
    const shop = await buildShop('ORDN');
    const product = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    const rahul = await registerCustomer('ORDN', '9800400005');
    const id = await order(rahul, product.id, '1');

    const staffList = await request(app).get('/api/v1/orders').set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(staffList.body.data[0].customerName).toBe('Test Customer');
    const staffDetail = await request(app).get(`/api/v1/orders/${id}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(staffDetail.body.customer).toEqual({ name: 'Test Customer', mobile: '9800400005' });

    const own = await request(app).get(`/api/v1/orders/${id}`).set('Authorization', `Bearer ${rahul}`);
    expect(own.body).not.toHaveProperty('customer');
    const ownList = await request(app).get('/api/v1/orders').set('Authorization', `Bearer ${rahul}`);
    expect(ownList.body.data[0]).not.toHaveProperty('customerName');
  });
});

describe('sales report', () => {
  beforeEach(resetDb);

  it('labels days as plain YYYY-MM-DD strings (not timestamps) and sums money exactly', async () => {
    const shop = await buildShop('RPTA');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '10.10', openingStock: '50.000' });
    const rahul = await registerCustomer('RPTA', '9800400006');
    for (let i = 0; i < 3; i++) await order(rahul, product.id, '1');

    const day = await request(app).get('/api/v1/reports/sales?groupBy=day').set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(day.body.points[0].period).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(day.body.totals).toEqual({ sales: '30.30', orders: 3 });

    const month = await request(app).get('/api/v1/reports/sales?groupBy=month').set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(month.body.points[0].period).toMatch(/^\d{4}-\d{2}$/);
  });
});
