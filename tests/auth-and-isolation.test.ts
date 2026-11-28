import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createCategory, registerCustomer } from './fixtures';

afterAll(closeDb); // pool is a module-level singleton for this file — close it once, not per describe block

describe('auth', () => {
  beforeEach(resetDb);

  it('rejects login with wrong password', async () => {
    const shop = await buildShop('AUTHA');
    const res = await request(app).post('/api/v1/auth/login').send({ mobile: shop.ownerMobile, password: 'wrong-password' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('registers a customer scoped to the shop named by shopCode, never by client choice', async () => {
    const shop = await buildShop('AUTHB');
    const token = await registerCustomer('AUTHB', '9800000001');
    expect(token).toBeTruthy();

    const me = await request(app).get('/api/v1/shops/me').set('Authorization', `Bearer ${token}`);
    expect(me.status).toBe(200);
    expect(me.body.shop_code).toBe('AUTHB');
  });

  it('explains clearly when a mobile number is already used — at the same shop, at another shop, or by staff', async () => {
    await buildShop('MOBA');
    const shopB = await buildShop('MOBB');
    await registerCustomer('MOBA', '9800200001');

    const sameShop = await request(app).post('/api/v1/auth/register').send({ shopCode: 'MOBA', name: 'Again', mobile: '9800200001', password: 'custpass123' });
    expect(sameShop.status).toBe(409);
    expect(sameShop.body.error.code).toBe('CUSTOMER_EXISTS');

    const otherShop = await request(app).post('/api/v1/auth/register').send({ shopCode: 'MOBB', name: 'Again', mobile: '9800200001', password: 'custpass123' });
    expect(otherShop.status).toBe(409);
    expect(otherShop.body.error.code).toBe('MOBILE_IN_USE'); // not the generic DUPLICATE

    const staffNumber = await request(app).post('/api/v1/auth/register').send({ shopCode: 'MOBB', name: 'Owner As Customer', mobile: shopB.ownerMobile, password: 'custpass123' });
    expect(staffNumber.body.error.code).toBe('MOBILE_IN_USE');
  });

  it('rejects a platform admin token on shop-scoped routes', async () => {
    const shop = await buildShop('AUTHC');
    const res = await request(app).get('/api/v1/categories').set('Authorization', `Bearer ${shop.adminToken}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_NOT_SHOP_SCOPED');
  });

  it('rejects requests with no Authorization header', async () => {
    const res = await request(app).get('/api/v1/categories');
    expect(res.status).toBe(401);
  });

  it('rejects a malformed/garbage JWT', async () => {
    const res = await request(app).get('/api/v1/categories').set('Authorization', 'Bearer not-a-real-token');
    expect(res.status).toBe(401);
  });
});

describe('tenant isolation', () => {
  beforeEach(resetDb);

  it('never lets Shop B see Shop A data, even by guessing a valid numeric id', async () => {
    const shopA = await buildShop('ISOA');
    const shopB = await buildShop('ISOB');

    const catA = await createCategory(shopA.ownerToken, 'Grocery');

    // Shop B's owner, with a perfectly valid token for their own shop, tries Shop A's category id.
    const crossRead = await request(app).get('/api/v1/categories').set('Authorization', `Bearer ${shopB.ownerToken}`);
    expect(crossRead.status).toBe(200);
    expect(crossRead.body.data).toHaveLength(0); // Shop A's category must not appear in Shop B's list

    const crossDelete = await request(app).delete(`/api/v1/categories/${catA}`).set('Authorization', `Bearer ${shopB.ownerToken}`);
    expect(crossDelete.status).toBe(404); // not 403 — Shop B shouldn't even learn it exists
  });

  it('ignores a client-supplied shop_id and always uses the authenticated shop', async () => {
    const shopA = await buildShop('ISOC');
    const shopB = await buildShop('ISOD');

    // Attempt to smuggle Shop B's id via query string on a Shop A-authenticated request.
    const res = await request(app)
      .get(`/api/v1/categories?shop_id=${shopB.shopId}`)
      .set('Authorization', `Bearer ${shopA.ownerToken}`);
    expect(res.status).toBe(200); // the param is simply ignored, not an error
  });

  it('a customer of Shop A cannot see Shop B products', async () => {
    const shopA = await buildShop('ISOE');
    const shopB = await buildShop('ISOF');
    await createCategory(shopB.ownerToken, 'Dairy');

    const customerToken = await registerCustomer('ISOE', '9800000002');
    const res = await request(app).get('/api/v1/categories').set('Authorization', `Bearer ${customerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(0);
  });
});

describe('RBAC', () => {
  beforeEach(resetDb);

  it('blocks a customer from creating a category', async () => {
    const shop = await buildShop('RBACA');
    const customerToken = await registerCustomer('RBACA', '9800000003');
    const res = await request(app).post('/api/v1/categories').set('Authorization', `Bearer ${customerToken}`).send({ name: 'Snacks' });
    expect(res.status).toBe(403);
  });

  it('blocks a customer from marking a cash payment paid', async () => {
    const shop = await buildShop('RBACB');
    const customerToken = await registerCustomer('RBACB', '9800000004');
    const res = await request(app).post('/api/v1/payments/1/mark-cash-paid').set('Authorization', `Bearer ${customerToken}`);
    expect(res.status).toBe(403);
  });
});
