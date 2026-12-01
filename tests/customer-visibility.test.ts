import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, registerCustomer } from './fixtures';

afterAll(closeDb);

describe('customer product visibility', () => {
  beforeEach(resetDb);

  it('hides cost price, exact stock, thresholds and internal fields from customers, but not from staff', async () => {
    const shop = await buildShop('VISA');
    const res = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ productCode: 'V-1', name: 'Sugar', unit: 'KG', sellingPrice: '50.00', purchasePrice: '38.00', minStockThreshold: '10.000', openingStock: '25.000' });
    expect(res.status).toBe(201);
    const productId = res.body.id;

    const staffView = await request(app).get(`/api/v1/products/${productId}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(staffView.body.purchasePrice).toBe('38.00');
    expect(staffView.body.currentStock).toBe('25.000');

    const customerToken = await registerCustomer('VISA', '9800100001');
    const customerView = await request(app).get(`/api/v1/products/${productId}`).set('Authorization', `Bearer ${customerToken}`);
    expect(customerView.status).toBe(200);
    expect(customerView.body.inStock).toBe(true);
    for (const leaked of ['purchasePrice', 'currentStock', 'minStockThreshold', 'isLowStock', 'productCode', 'status']) {
      expect(customerView.body).not.toHaveProperty(leaked);
    }

    const customerList = await request(app).get('/api/v1/products').set('Authorization', `Bearer ${customerToken}`);
    expect(customerList.body.data[0]).not.toHaveProperty('purchasePrice');
    expect(customerList.body.data[0]).not.toHaveProperty('currentStock');
  });

  it('never shows customers inactive or unavailable products, in the list or by id', async () => {
    const shop = await buildShop('VISB');
    const visible = await createProduct(shop.ownerToken, { name: 'Visible' });
    const inactive = await createProduct(shop.ownerToken, { name: 'Inactive' });
    const unavailable = await createProduct(shop.ownerToken, { name: 'Unavailable' });

    await request(app).put(`/api/v1/products/${inactive.id}`).set('Authorization', `Bearer ${shop.ownerToken}`).send({ status: 'INACTIVE' });
    await request(app).put(`/api/v1/products/${unavailable.id}`).set('Authorization', `Bearer ${shop.ownerToken}`).send({ isAvailable: false });

    const customerToken = await registerCustomer('VISB', '9800100002');
    const list = await request(app).get('/api/v1/products').set('Authorization', `Bearer ${customerToken}`);
    expect(list.body.data.map((p: { name: string }) => p.name)).toEqual(['Visible']);

    expect((await request(app).get(`/api/v1/products/${inactive.id}`).set('Authorization', `Bearer ${customerToken}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/products/${unavailable.id}`).set('Authorization', `Bearer ${customerToken}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/products/${visible.id}`).set('Authorization', `Bearer ${customerToken}`)).status).toBe(200);
  });

  it('ignores the lowStock filter for customers so it cannot be used to probe stock levels', async () => {
    const shop = await buildShop('VISC');
    await createProduct(shop.ownerToken, { name: 'Plenty', openingStock: '100.000', minStockThreshold: '1.000' });
    await createProduct(shop.ownerToken, { name: 'Scarce', openingStock: '1.000', minStockThreshold: '5.000' });

    const customerToken = await registerCustomer('VISC', '9800100003');
    const res = await request(app).get('/api/v1/products?lowStock=true').set('Authorization', `Bearer ${customerToken}`);
    expect(res.body.data).toHaveLength(2); // both returned — the filter had no effect
  });

  it('reports out-of-stock products as inStock:false without revealing quantities', async () => {
    const shop = await buildShop('VISD');
    await createProduct(shop.ownerToken, { name: 'Gone', openingStock: '0.000' });
    const customerToken = await registerCustomer('VISD', '9800100004');
    const res = await request(app).get('/api/v1/products').set('Authorization', `Bearer ${customerToken}`);
    expect(res.body.data[0].inStock).toBe(false);
  });
});

describe('order payment info and customer profile', () => {
  beforeEach(resetDb);

  it('includes payment method/status on order detail, and flips to PAID after cash confirmation', async () => {
    const shop = await buildShop('PAYV');
    const product = await createProduct(shop.ownerToken, { openingStock: '10.000' });
    const customerToken = await registerCustomer('PAYV', '9800100005');
    const order = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod: 'CASH' });
    expect(order.body.payment).toMatchObject({ method: 'CASH', status: 'PENDING', channel: null, customerPaidAt: null });

    await request(app).post(`/api/v1/payments/${order.body.id}/mark-cash-paid`).set('Authorization', `Bearer ${shop.ownerToken}`);
    const after = await request(app).get(`/api/v1/orders/${order.body.id}`).set('Authorization', `Bearer ${customerToken}`);
    expect(after.body.payment.status).toBe('PAID');
  });

  it('returns the signed-in customer\'s own name and their one shop from /customers/me, and rejects staff', async () => {
    const shop = await buildShop('PROF');
    const customerToken = await registerCustomer('PROF', '9800100006');
    const me = await request(app).get('/api/v1/customers/me').set('Authorization', `Bearer ${customerToken}`);
    expect(me.status).toBe(200);
    expect(me.body.name).toBe('Test Customer');
    expect(me.body.shop.name).toBe('PROF Store');

    const staff = await request(app).get('/api/v1/customers/me').set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(staff.status).toBe(403);
  });
});
