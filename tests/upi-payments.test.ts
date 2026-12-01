import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';
import { upiPayLink } from '../src/modules/payments/upi';

afterAll(closeDb);
beforeEach(resetDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const wait = () => new Promise((r) => setTimeout(r, 300)); // notifications are written just after the change

async function shopWithUpi(code: string, upiId: string | null = 'shivgrocery@okaxis') {
  const shop = await buildShop(code);
  if (upiId) {
    const res = await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ upiId, upiPayeeName: 'Shiv Grocery' });
    expect(res.status).toBe(200);
  }
  const product = await createProduct(shop.ownerToken, { sellingPrice: '45.50', openingStock: '20.000' });
  return { shop, product };
}

async function order(code: string, ownerToken: string, productId: number, mobile: string, paymentMethod: 'CASH' | 'ONLINE' = 'ONLINE', quantity = '2.000') {
  const customer = await registerCustomer(code, mobile);
  const res = await request(app).post('/api/v1/orders').set(as(customer)).send({ items: [{ productId, quantity }], paymentMethod });
  return { customer, res, orderId: res.body.id as number, orderNumber: res.body.orderNumber as string };
}

describe('the UPI link', () => {
  it('is the standard upi://pay link with the shop, amount and order number, spaces as %20', () => {
    expect(upiPayLink({ upiId: 'shiv@okaxis', payeeName: 'Shiv Grocery & Sons', amount: '91.00', note: 'Order SHIV-ORD-000001' })).toBe(
      'upi://pay?pa=shiv%40okaxis&pn=Shiv%20Grocery%20%26%20Sons&am=91.00&cu=INR&tn=Order%20SHIV-ORD-000001'
    );
  });
});

describe('shop UPI settings', () => {
  it('owner saves the UPI ID (stored lowercase); owner and managers see it, staff and customers only see that UPI is on', async () => {
    const shop = await buildShop('UPIA');
    const bad = await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ upiId: 'not a upi id' });
    expect(bad.status).toBe(400);

    const saved = await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ upiId: 'ShivGrocery@OKAXIS' });
    expect(saved.body.upiId).toBe('shivgrocery@okaxis');
    expect(saved.body.onlinePayment).toBe('UPI');

    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9811000001');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9811000002');
    const customer = await registerCustomer('UPIA', '9811000003');

    expect((await request(app).get('/api/v1/shops/me').set(as(manager))).body.upiId).toBe('shivgrocery@okaxis');
    for (const t of [staff, customer]) {
      const me = (await request(app).get('/api/v1/shops/me').set(as(t))).body;
      expect(me.onlinePayment).toBe('UPI');
      expect(me).not.toHaveProperty('upiId');
    }

    // Only the owner changes it.
    expect((await request(app).patch('/api/v1/shops/me').set(as(manager)).send({ upiId: 'thief@ybl' })).status).toBe(403);
    // Clearing it turns UPI off (the test setup has the stub gateway on, so online falls back to it).
    const cleared = await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ upiId: '' });
    expect(cleared.body.upiId).toBeNull();
    expect(cleared.body.onlinePayment).toBe('GATEWAY');
  });
});

describe('paying by UPI', () => {
  it('builds the link on the server from the saved UPI ID and the real order amount', async () => {
    const { shop, product } = await shopWithUpi('UPIB');
    const { customer, res, orderId, orderNumber } = await order('UPIB', shop.ownerToken, product.id, '9811000011');
    expect(res.status).toBe(201);

    const details = await request(app).get(`/api/v1/payments/${orderId}/upi`).set(as(customer));
    expect(details.status).toBe(200);
    expect(details.body).toMatchObject({ orderNumber, amount: '91.00', upiId: 'shivgrocery@okaxis', payeeName: 'Shiv Grocery' });
    expect(details.body.upiLink).toBe(`upi://pay?pa=shivgrocery%40okaxis&pn=Shiv%20Grocery&am=91.00&cu=INR&tn=Order%20${orderNumber}`);

    const detail = (await request(app).get(`/api/v1/orders/${orderId}`).set(as(customer))).body;
    expect(detail.payment).toMatchObject({ method: 'ONLINE', channel: 'UPI', status: 'PENDING', customerPaidAt: null });

    // The gateway route refuses a UPI order.
    expect((await request(app).post(`/api/v1/payments/${orderId}/initiate`).set(as(customer))).body.error.code).toBe('USE_UPI');
  });

  it('"I have paid" does not mark it paid; the owner is asked to check; only their confirmation makes it PAID with an invoice', async () => {
    const { shop, product } = await shopWithUpi('UPIC');
    const { customer, orderId } = await order('UPIC', shop.ownerToken, product.id, '9811000021');

    expect((await request(app).post(`/api/v1/payments/${orderId}/upi-paid`).set(as(customer)).send({ reference: 'not ok!' })).status).toBe(400);
    const said = await request(app).post(`/api/v1/payments/${orderId}/upi-paid`).set(as(customer)).send({ reference: '412345678901' });
    expect(said.status).toBe(200);
    expect(said.body.status).toBe('PENDING');

    expect((await request(app).get(`/api/v1/invoices/${orderId}`).set(as(shop.ownerToken))).status).toBe(404);
    await wait();
    const notes = (await request(app).get('/api/v1/notifications').set(as(shop.ownerToken))).body.data as { type: string; message: string }[];
    expect(notes.find((n) => n.type === 'UPI_TO_CHECK')?.message).toContain('412345678901');

    const waiting = (await request(app).get('/api/v1/payments/upi-waiting').set(as(shop.ownerToken))).body.data;
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ orderId, amount: '91.00', customerRef: '412345678901' });

    // A customer can't confirm their own payment.
    expect((await request(app).post(`/api/v1/payments/${orderId}/confirm-upi`).set(as(customer))).status).toBe(403);

    const ok = await request(app).post(`/api/v1/payments/${orderId}/confirm-upi`).set(as(shop.ownerToken));
    expect(ok.status).toBe(200);
    expect(ok.body.invoiceNumber).toMatch(/^UPIC-INV-\d{6}$/);
    expect((await request(app).post(`/api/v1/payments/${orderId}/confirm-upi`).set(as(shop.ownerToken))).body.error.code).toBe('ALREADY_PAID');
    expect((await request(app).get('/api/v1/payments/upi-waiting').set(as(shop.ownerToken))).body.data).toEqual([]);

    const forShop = (await request(app).get(`/api/v1/orders/${orderId}`).set(as(shop.ownerToken))).body.payment;
    expect(forShop.status).toBe('PAID');
    expect(forShop.confirmedBy).toBeTruthy();
    const forCustomer = (await request(app).get(`/api/v1/orders/${orderId}`).set(as(customer))).body.payment;
    expect(forCustomer.status).toBe('PAID');
    expect(forCustomer.confirmedBy).toBeUndefined();

    // Counts as online sales in the payments report.
    const report = (await request(app).get('/api/v1/reports/payments').set(as(shop.ownerToken))).body;
    expect(JSON.stringify(report)).toContain('91.00');
  });

  it('a manager can confirm; staff cannot', async () => {
    const { shop, product } = await shopWithUpi('UPID');
    const { orderId } = await order('UPID', shop.ownerToken, product.id, '9811000031');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9811000032');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9811000033');
    expect((await request(app).post(`/api/v1/payments/${orderId}/confirm-upi`).set(as(staff))).status).toBe(403);
    expect((await request(app).get('/api/v1/payments/upi-waiting').set(as(staff))).status).toBe(403);
    expect((await request(app).post(`/api/v1/payments/${orderId}/confirm-upi`).set(as(manager))).status).toBe(200);
  });

  it('"Not received" clears the claim and tells the customer; they can say paid again', async () => {
    const { shop, product } = await shopWithUpi('UPIE');
    const { customer, orderId } = await order('UPIE', shop.ownerToken, product.id, '9811000041');
    expect((await request(app).post(`/api/v1/payments/${orderId}/upi-not-received`).set(as(shop.ownerToken))).body.error.code).toBe('NOTHING_TO_CHECK');

    await request(app).post(`/api/v1/payments/${orderId}/upi-paid`).set(as(customer)).send({});
    const no = await request(app).post(`/api/v1/payments/${orderId}/upi-not-received`).set(as(shop.ownerToken));
    expect(no.status).toBe(200);
    await wait();
    const notes = (await request(app).get('/api/v1/notifications').set(as(customer))).body.data as { type: string }[];
    expect(notes.some((n) => n.type === 'PAYMENT_NOT_RECEIVED')).toBe(true);
    expect((await request(app).get(`/api/v1/orders/${orderId}`).set(as(customer))).body.payment.customerPaidAt).toBeNull();
    expect((await request(app).post(`/api/v1/payments/${orderId}/upi-paid`).set(as(customer)).send({})).status).toBe(200);
  });

  it('paying cash at the counter instead switches the order to cash, but not while the customer says they paid by UPI', async () => {
    const { shop, product } = await shopWithUpi('UPIF');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9811000051');
    const a = await order('UPIF', shop.ownerToken, product.id, '9811000052');
    const cash = await request(app).post(`/api/v1/payments/${a.orderId}/mark-cash-paid`).set(as(staff));
    expect(cash.status).toBe(200);
    expect((await request(app).get(`/api/v1/orders/${a.orderId}`).set(as(shop.ownerToken))).body.payment).toMatchObject({ method: 'CASH', channel: null, status: 'PAID' });

    const b = await order('UPIF', shop.ownerToken, product.id, '9811000053');
    await request(app).post(`/api/v1/payments/${b.orderId}/upi-paid`).set(as(b.customer)).send({});
    expect((await request(app).post(`/api/v1/payments/${b.orderId}/mark-cash-paid`).set(as(staff))).body.error.code).toBe('CUSTOMER_SAYS_PAID');
  });

  it('a customer who says they paid cannot cancel the order themselves; a shop cancel flags the refund', async () => {
    const { shop, product } = await shopWithUpi('UPIG');
    const { customer, orderId } = await order('UPIG', shop.ownerToken, product.id, '9811000061');
    await request(app).post(`/api/v1/payments/${orderId}/upi-paid`).set(as(customer)).send({});
    const self = await request(app).patch(`/api/v1/orders/${orderId}/status`).set(as(customer)).send({ status: 'CANCELLED' });
    expect(self.body.error.code).toBe('PAID_CANNOT_SELF_CANCEL');

    const byShop = await request(app).patch(`/api/v1/orders/${orderId}/status`).set(as(shop.ownerToken)).send({ status: 'CANCELLED' });
    expect(byShop.status).toBe(200);
    await wait();
    const notes = (await request(app).get('/api/v1/notifications').set(as(shop.ownerToken))).body.data as { type: string; message: string }[];
    expect(notes.find((n) => n.type === 'REFUND_NEEDED')?.message).toContain('91.00');
    // A cancelled order can't be confirmed or paid any more.
    expect((await request(app).post(`/api/v1/payments/${orderId}/confirm-upi`).set(as(shop.ownerToken))).body.error.code).toBe('ORDER_CANCELLED');
    expect((await request(app).get(`/api/v1/payments/${orderId}/upi`).set(as(customer))).body.error.code).toBe('ORDER_CANCELLED');
  });

  it('a customer who has not paid can still cancel while the order is new', async () => {
    const { shop, product } = await shopWithUpi('UPIH');
    const { customer, orderId } = await order('UPIH', shop.ownerToken, product.id, '9811000071');
    expect((await request(app).patch(`/api/v1/orders/${orderId}/status`).set(as(customer)).send({ status: 'CANCELLED' })).status).toBe(200);
  });

  it('if the owner removes the UPI ID, a waiting customer is told to pay at the counter', async () => {
    const { shop, product } = await shopWithUpi('UPII');
    const { customer, orderId } = await order('UPII', shop.ownerToken, product.id, '9811000081');
    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ upiId: null });
    expect((await request(app).get(`/api/v1/payments/${orderId}/upi`).set(as(customer))).body.error.code).toBe('UPI_NOT_SET_UP');
  });
});

describe('isolation', () => {
  it("one shop can't see or confirm another shop's UPI payments, and a customer can't open someone else's", async () => {
    const a = await shopWithUpi('UPIJ');
    const b = await shopWithUpi('UPIK', 'ganesh@ybl');
    const { customer, orderId } = await order('UPIJ', a.shop.ownerToken, a.product.id, '9811000091');
    await request(app).post(`/api/v1/payments/${orderId}/upi-paid`).set(as(customer)).send({});

    expect((await request(app).post(`/api/v1/payments/${orderId}/confirm-upi`).set(as(b.shop.ownerToken))).status).toBe(404);
    expect((await request(app).get('/api/v1/payments/upi-waiting').set(as(b.shop.ownerToken))).body.data).toEqual([]);

    const other = await registerCustomer('UPIJ', '9811000092');
    expect((await request(app).get(`/api/v1/payments/${orderId}/upi`).set(as(other))).status).toBe(404);
    expect((await request(app).post(`/api/v1/payments/${orderId}/upi-paid`).set(as(other)).send({})).status).toBe(404);
  });
});

describe('when the shop has no way to take online payment', () => {
  it('refuses an online order with a clear message', async () => {
    const { env } = await import('../src/config/env');
    const { shop, product } = await shopWithUpi('UPIL', null);
    env.payments.gatewayEnabled = false;
    try {
      const { res } = await order('UPIL', shop.ownerToken, product.id, '9811000101');
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ONLINE_NOT_AVAILABLE');
      expect((await request(app).get('/api/v1/shops/me').set(as(shop.ownerToken))).body.onlinePayment).toBeNull();
    } finally {
      env.payments.gatewayEnabled = true;
    }
  });
});
