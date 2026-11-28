import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, registerCustomer } from './fixtures';

afterAll(closeDb); // pool is a module-level singleton for this file — close it once, not per describe block

describe('checkout', () => {
  beforeEach(resetDb);

  it('computes grandTotal from the server-side discounted price, not a client-sent price', async () => {
    const shop = await buildShop('ORDA');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '50.00', openingStock: '100.000' });
    await request(app)
      .post(`/api/v1/products/${product.id}/discounts`)
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ discountType: 'PERCENT', value: '10' });

    const customerToken = await registerCustomer('ORDA', '9800000010');

    // Try to smuggle a fake price — the API only accepts productId/quantity, so this just proves the shape is ignored.
    const res = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ items: [{ productId: product.id, quantity: '2.000', unitPrice: '1.00' }], paymentMethod: 'CASH' });

    expect(res.status).toBe(201);
    expect(res.body.grandTotal).toBe('90.00'); // 2 x 45.00, never 2 x 1.00
    expect(res.body.orderNumber).toMatch(/^ORDA-ORD-\d{6}$/);
    expect(res.body.status).toBe('PLACED');
  });

  it('decrements stock atomically with the order and rejects insufficient stock with no side effects', async () => {
    const shop = await buildShop('ORDB');
    const product = await createProduct(shop.ownerToken, { openingStock: '5.000' });
    const customerToken = await registerCustomer('ORDB', '9800000011');

    const tooMuch = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ items: [{ productId: product.id, quantity: '999.000' }], paymentMethod: 'CASH' });
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.error.code).toBe('INSUFFICIENT_STOCK');

    const stockAfterFailure = await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(stockAfterFailure.body.currentStock).toBe('5.000'); // untouched — all-or-nothing held

    const ok = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ items: [{ productId: product.id, quantity: '2.000' }], paymentMethod: 'CASH' });
    expect(ok.status).toBe(201);

    const stockAfterOrder = await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(stockAfterOrder.body.currentStock).toBe('3.000');
  });

  it('rejects checkout from a non-customer role', async () => {
    const shop = await buildShop('ORDC');
    const product = await createProduct(shop.ownerToken);
    const res = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod: 'CASH' });
    expect(res.status).toBe(403);
  });
});

describe('order status workflow', () => {
  beforeEach(resetDb);

  async function placeOrder(shopCode: string, ownerToken: string, customerMobile: string) {
    const product = await createProduct(ownerToken, { openingStock: '50.000' });
    const customerToken = await registerCustomer(shopCode, customerMobile);
    const order = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod: 'CASH' });
    return { orderId: order.body.id as number, customerToken, product };
  }

  it('walks PLACED -> ACCEPTED -> PREPARING -> READY_FOR_PICKUP -> COMPLETED and rejects skipping a step', async () => {
    const shop = await buildShop('ORDD');
    const { orderId } = await placeOrder('ORDD', shop.ownerToken, '9800000012');

    const skip = await request(app)
      .patch(`/api/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ status: 'PREPARING' });
    expect(skip.status).toBe(409);
    expect(skip.body.error.code).toBe('INVALID_TRANSITION');

    for (const status of ['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'COMPLETED']) {
      const res = await request(app)
        .patch(`/api/v1/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${shop.ownerToken}`)
        .send({ status });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe(status);
    }
  });

  it('lets a customer self-cancel only while PLACED, and restocks on cancel', async () => {
    const shop = await buildShop('ORDE');
    const { orderId, customerToken, product } = await placeOrder('ORDE', shop.ownerToken, '9800000013');

    const stockBeforeCancel = await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`);

    const cancel = await request(app)
      .patch(`/api/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED' });
    expect(cancel.status).toBe(200);

    const stockAfterCancel = await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(Number(stockAfterCancel.body.currentStock)).toBe(Number(stockBeforeCancel.body.currentStock) + 1);
  });

  it('blocks customer self-cancel once the shop has accepted, but allows owner cancel', async () => {
    const shop = await buildShop('ORDF');
    const { orderId, customerToken } = await placeOrder('ORDF', shop.ownerToken, '9800000014');

    await request(app).patch(`/api/v1/orders/${orderId}/status`).set('Authorization', `Bearer ${shop.ownerToken}`).send({ status: 'ACCEPTED' });

    const customerCancel = await request(app)
      .patch(`/api/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED' });
    expect(customerCancel.status).toBe(409);
    expect(customerCancel.body.error.code).toBe('CANNOT_SELF_CANCEL');

    const ownerCancel = await request(app)
      .patch(`/api/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ status: 'CANCELLED' });
    expect(ownerCancel.status).toBe(200);
  });

  it('a customer cannot fetch or act on another customer\'s order', async () => {
    const shop = await buildShop('ORDG');
    const { orderId } = await placeOrder('ORDG', shop.ownerToken, '9800000015');
    const otherCustomerToken = await registerCustomer('ORDG', '9800000016');

    const res = await request(app).get(`/api/v1/orders/${orderId}`).set('Authorization', `Bearer ${otherCustomerToken}`);
    expect(res.status).toBe(404);
  });
});
