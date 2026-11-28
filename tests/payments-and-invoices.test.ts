import crypto from 'crypto';
import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, registerCustomer } from './fixtures';

afterAll(closeDb); // pool is a module-level singleton for this file — close it once, not per describe block

async function placeOrder(shopCode: string, ownerToken: string, customerMobile: string, paymentMethod: 'CASH' | 'ONLINE') {
  const product = await createProduct(ownerToken, { sellingPrice: '50.00', openingStock: '50.000' });
  const customerToken = await registerCustomer(shopCode, customerMobile);
  const order = await request(app)
    .post('/api/v1/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod });
  return { orderId: order.body.id as number, orderNumber: order.body.orderNumber as string, customerToken };
}

describe('cash payments', () => {
  beforeEach(resetDb);

  it('generates an invoice only after cash is marked paid, never before', async () => {
    const shop = await buildShop('PAYA');
    const { orderId } = await placeOrder('PAYA', shop.ownerToken, '9800000040', 'CASH');

    const before = await request(app).get(`/api/v1/invoices/${orderId}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(before.status).toBe(404);
    expect(before.body.error.code).toBe('INVOICE_NOT_FOUND');

    const markPaid = await request(app).post(`/api/v1/payments/${orderId}/mark-cash-paid`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(markPaid.status).toBe(200);

    const after = await request(app).get(`/api/v1/invoices/${orderId}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(after.status).toBe(200);
    expect(after.body.invoiceNumber).toMatch(/^PAYA-INV-\d{6}$/);
    expect(after.body.amount).toBe('50.00');
  });

  it('rejects marking the same cash payment paid twice', async () => {
    const shop = await buildShop('PAYB');
    const { orderId } = await placeOrder('PAYB', shop.ownerToken, '9800000041', 'CASH');
    await request(app).post(`/api/v1/payments/${orderId}/mark-cash-paid`).set('Authorization', `Bearer ${shop.ownerToken}`);
    const second = await request(app).post(`/api/v1/payments/${orderId}/mark-cash-paid`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('ALREADY_PAID');
  });
});

describe('online payment webhook', () => {
  beforeEach(resetDb);

  function sign(body: string): string {
    return crypto.createHmac('sha256', process.env.PAYMENTS_WEBHOOK_SECRET!).update(body).digest('hex');
  }

  it('rejects a webhook with an invalid signature before touching the database', async () => {
    const shop = await buildShop('PAYC');
    await placeOrder('PAYC', shop.ownerToken, '9800000042', 'ONLINE');

    const payload = JSON.stringify({ gatewayOrderId: 'does-not-matter', status: 'PAID' });
    const res = await request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-webhook-signature', 'totally-wrong').send(payload);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('accepts a correctly signed webhook, marks PAID, generates an invoice, and is idempotent on retry', async () => {
    const shop = await buildShop('PAYD');
    const customerToken = await registerCustomer('PAYD', '9800000043');
    const product = await createProduct(shop.ownerToken, { sellingPrice: '20.00', openingStock: '10.000' });
    const order = await request(app)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod: 'ONLINE' });
    const orderId = order.body.id;

    const initiate = await request(app).post(`/api/v1/payments/${orderId}/initiate`).set('Authorization', `Bearer ${customerToken}`);
    expect(initiate.status).toBe(200);
    const gatewayOrderId = initiate.body.gatewayOrderId;

    const payload = JSON.stringify({ gatewayOrderId, status: 'PAID' });
    const signature = sign(payload);

    const webhook1 = await request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-webhook-signature', signature).send(payload);
    expect(webhook1.status).toBe(200);

    const invoice = await request(app).get(`/api/v1/invoices/${orderId}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(invoice.status).toBe(200);

    // Gateway retries the same webhook — must be a no-op, not an error or a duplicate invoice.
    const webhook2 = await request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-webhook-signature', signature).send(payload);
    expect(webhook2.status).toBe(200);

    const invoiceAgain = await request(app).get(`/api/v1/invoices/${orderId}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(invoiceAgain.body.invoiceNumber).toBe(invoice.body.invoiceNumber); // same invoice, not a second one
  });
});
