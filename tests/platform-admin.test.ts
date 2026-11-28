import request from 'supertest';
import { pool } from '../src/config/database';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, firstSignIn, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const login = (mobile: string, password: string) => request(app).post('/api/v1/auth/login').send({ mobile, password });

describe('platform admin: shops', () => {
  beforeEach(resetDb);

  it('lists every shop with its owner and figures, and searches by name, code, owner or mobile', async () => {
    const a = await buildShop('PADMA');
    await buildShop('PADMB');
    await registerCustomer('PADMA', '9200700001');
    await createProduct(a.ownerToken, { sellingPrice: '50.00', openingStock: '10.000' });

    const list = await request(app).get('/api/v1/shops').set(as(a.adminToken));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    const shopA = list.body.data.find((s: { shopCode: string }) => s.shopCode === 'PADMA');
    expect(shopA).toMatchObject({ status: 'ACTIVE', customerCount: 1, productCount: 1, teamCount: 1, orderCount: 0, salesTotal: '0.00' });
    expect(shopA.owner).toMatchObject({ name: 'Owner', mobile: a.ownerMobile });
    expect(shopA.owner).not.toHaveProperty('password_hash');

    const byCode = await request(app).get('/api/v1/shops?q=padmb').set(as(a.adminToken));
    expect(byCode.body.data.map((s: { shopCode: string }) => s.shopCode)).toEqual(['PADMB']);
    const byMobile = await request(app).get(`/api/v1/shops?q=${a.ownerMobile.slice(-6)}`).set(as(a.adminToken));
    expect(byMobile.body.data.map((s: { shopCode: string }) => s.shopCode)).toEqual(['PADMA']);
    // A LIKE wildcard typed into search is treated as text, not "match everything".
    expect((await request(app).get('/api/v1/shops?q=%25').set(as(a.adminToken))).body.data).toHaveLength(0);
  });

  it('is admin-only: owners, staff and customers get 403 on every admin route', async () => {
    const a = await buildShop('PADMC');
    const staff = await createShopUser(a.shopId, 'SHOP_STAFF', '9100700001');
    const customer = await registerCustomer('PADMC', '9200700002');
    for (const token of [a.ownerToken, staff, customer]) {
      expect((await request(app).get('/api/v1/shops').set(as(token))).status).toBe(403);
      expect((await request(app).get('/api/v1/shops/stats').set(as(token))).status).toBe(403);
      expect((await request(app).get(`/api/v1/shops/${a.shopId}`).set(as(token))).status).toBe(403);
      expect((await request(app).patch(`/api/v1/shops/${a.shopId}`).set(as(token)).send({ status: 'INACTIVE' })).status).toBe(403);
      expect((await request(app).post(`/api/v1/shops/${a.shopId}/owner-password`).set(as(token)).send({ password: 'hacked12345' })).status).toBe(403);
    }
    expect((await request(app).get('/api/v1/shops')).status).toBe(401);
  });

  it('refuses a taken shop code or owner mobile with a plain message, and stores address and phone', async () => {
    const a = await buildShop('PADMD');
    const dupCode = await request(app).post('/api/v1/shops').set(as(a.adminToken))
      .send({ shopName: 'Copy', shopCode: 'PADMD', ownerName: 'X Owner', ownerMobile: '9100700099', ownerPassword: 'ownerpass123' });
    expect(dupCode.status).toBe(409);
    expect(dupCode.body.error.code).toBe('SHOP_CODE_TAKEN');

    const dupMobile = await request(app).post('/api/v1/shops').set(as(a.adminToken))
      .send({ shopName: 'Other', shopCode: 'PADME', ownerName: 'X Owner', ownerMobile: a.ownerMobile, ownerPassword: 'ownerpass123' });
    expect(dupMobile.status).toBe(409);
    expect(dupMobile.body.error.code).toBe('MOBILE_IN_USE');
    // Nothing half-created.
    const [rows] = await pool.query("SELECT COUNT(*) AS n FROM shops WHERE shop_code = 'PADME'");
    expect(Number((rows as { n: number }[])[0].n)).toBe(0);

    const ok = await request(app).post('/api/v1/shops').set(as(a.adminToken))
      .send({ shopName: 'Sai Grocery', shopCode: 'SAI01', address: 'Main Road, Pune', phone: '020 1234 5678', ownerName: 'Sai Owner', ownerMobile: '9100700098', ownerPassword: 'ownerpass123' });
    expect(ok.status).toBe(201);
    const detail = await request(app).get(`/api/v1/shops/${ok.body.shopId}`).set(as(a.adminToken));
    expect(detail.body).toMatchObject({ name: 'Sai Grocery', address: 'Main Road, Pune', phone: '020 1234 5678' });
    expect((await request(app).get('/api/v1/shops/999999').set(as(a.adminToken))).status).toBe(404);
  });

  it('deactivating a shop locks out its owner, team and customers at once; reactivating restores everything', async () => {
    const a = await buildShop('PADMF');
    const b = await buildShop('PADMG');
    const staff = await createShopUser(a.shopId, 'SHOP_STAFF', '9100700002');
    const customer = await registerCustomer('PADMF', '9200700003');
    const bCustomer = await registerCustomer('PADMG', '9200700004');

    const off = await request(app).patch(`/api/v1/shops/${a.shopId}`).set(as(a.adminToken)).send({ status: 'INACTIVE' });
    expect(off.status).toBe(200);
    expect(off.body.status).toBe('INACTIVE');

    // Open sessions are refused on their very next request.
    for (const token of [a.ownerToken, staff, customer]) {
      const res = await request(app).get('/api/v1/products').set(as(token));
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SHOP_INACTIVE');
    }
    // Signing in again says why.
    const ownerLogin = await login(a.ownerMobile, 'ownerpass123');
    expect(ownerLogin.status).toBe(403);
    expect(ownerLogin.body.error.code).toBe('SHOP_INACTIVE');
    expect((await login('9200700003', 'custpass123')).body.error.code).toBe('SHOP_INACTIVE');
    // New customers can't register, and the shop's registration link stops working.
    const reg = await request(app).post('/api/v1/auth/register').send({ shopCode: 'PADMF', name: 'New Person', mobile: '9200700005', password: 'custpass123' });
    expect(reg.status).toBe(404);
    expect((await request(app).get('/api/v1/shops/public/PADMG')).status).toBe(200);
    expect((await request(app).get('/api/v1/shops/public/PADMF')).status).toBe(404);

    // The other shop is untouched.
    expect((await request(app).get('/api/v1/products').set(as(b.ownerToken))).status).toBe(200);
    expect((await request(app).get('/api/v1/products').set(as(bCustomer))).status).toBe(200);

    // Nothing was deleted: reactivate and the old passwords work again.
    await request(app).patch(`/api/v1/shops/${a.shopId}`).set(as(a.adminToken)).send({ status: 'ACTIVE' });
    const back = await login(a.ownerMobile, 'ownerpass123');
    expect(back.status).toBe(200);
    expect((await request(app).get('/api/v1/products').set(as(back.body.accessToken))).status).toBe(200);
    expect((await request(app).get('/api/v1/products').set(as(customer))).status).toBe(200);

    const [audit] = await pool.query('SELECT action FROM audit_logs WHERE shop_id = ? AND entity_type = ? ORDER BY id', [a.shopId, 'SHOP']);
    expect((audit as { action: string }[]).map((r) => r.action)).toEqual(['SHOP_CREATED', 'SHOP_DEACTIVATED', 'SHOP_REACTIVATED']);
  });

  it('resets a forgotten owner password with a temporary one, never logging it', async () => {
    const a = await buildShop('PADMH');
    const res = await request(app).post(`/api/v1/shops/${a.shopId}/owner-password`).set(as(a.adminToken));
    expect(res.status).toBe(200);
    expect(res.body.tempPassword).toMatch(/^[A-Za-z2-9]{8}$/);
    expect((await login(a.ownerMobile, 'ownerpass123')).status).toBe(401);
    expect(await firstSignIn(a.ownerMobile, res.body.tempPassword, 'brandnew12345')).toBeTruthy();
    expect((await login(a.ownerMobile, 'brandnew12345')).status).toBe(200);
    const [audit] = await pool.query("SELECT new_values FROM audit_logs WHERE action = 'OWNER_PASSWORD_RESET'");
    expect(JSON.stringify(audit)).not.toContain(res.body.tempPassword);
    // Only the platform admin.
    expect((await request(app).post(`/api/v1/shops/${a.shopId}/owner-password`).set(as(a.ownerToken))).status).toBe(403);
  });

  it('platform stats count real customers and non-cancelled orders across all shops', async () => {
    const a = await buildShop('PADMI');
    await buildShop('PADMJ');
    const cust = await registerCustomer('PADMI', '9200700006');
    const product = await createProduct(a.ownerToken, { sellingPrice: '50.00', openingStock: '10.000' });
    const placed = await request(app).post('/api/v1/orders').set(as(cust)).send({ paymentMethod: 'CASH', items: [{ productId: product.id, quantity: '2' }] });
    expect(placed.status).toBe(201);
    const second = await request(app).post('/api/v1/orders').set(as(cust)).send({ paymentMethod: 'CASH', items: [{ productId: product.id, quantity: '1' }] });
    await request(app).patch(`/api/v1/orders/${second.body.id}/status`).set(as(cust)).send({ status: 'CANCELLED' });
    // A walk-in record (no app account) isn't a "registered customer".
    await request(app).post('/api/v1/customers').set(as(a.ownerToken)).send({ name: 'Geeta Bai' });

    await request(app).patch(`/api/v1/shops/${a.shopId}`).set(as(a.adminToken)).send({ status: 'INACTIVE' });
    const stats = await request(app).get('/api/v1/shops/stats').set(as(a.adminToken));
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({ totalShops: 2, activeShops: 1, registeredCustomers: 1, totalOrders: 1, totalSales: '100.00', todaysOrders: 1, todaysSales: '100.00' });
  });
});

describe('shop owner: shop details and registration link', () => {
  beforeEach(resetDb);

  it('there is no public list of shops: a customer can only reach a shop by its code', async () => {
    await buildShop('SETZ');
    expect((await request(app).get('/api/v1/shops/public')).status).not.toBe(200);
    expect((await request(app).get('/api/v1/shops/public/NOPE99')).status).toBe(404);
    expect((await request(app).get('/api/v1/shops/public/setz')).body.name).toBe('SETZ Store');
  });

  it('the owner edits name, address and phone; they show on the public link; the code never changes', async () => {
    const a = await buildShop('SETA');
    const res = await request(app).patch('/api/v1/shops/me').set(as(a.ownerToken)).send({ name: 'Shiv Kirana', address: '12 Station Road', phone: '9822012345', shopCode: 'HACKED', status: 'INACTIVE' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Shiv Kirana', address: '12 Station Road', phone: '9822012345', shopCode: 'SETA', status: 'ACTIVE' });
    expect((await request(app).get('/api/v1/shops/public/seta')).body).toEqual({ name: 'Shiv Kirana', shopCode: 'SETA', address: '12 Station Road', phone: '9822012345' });

    // Clearing a field works; a bad phone doesn't.
    expect((await request(app).patch('/api/v1/shops/me').set(as(a.ownerToken)).send({ address: '' })).body.address).toBeNull();
    expect((await request(app).patch('/api/v1/shops/me').set(as(a.ownerToken)).send({ phone: 'call me' })).status).toBe(400);
    expect((await request(app).patch('/api/v1/shops/me').set(as(a.ownerToken)).send({})).status).toBe(400);
  });

  it('only the owner may change it; and it only ever changes their own shop', async () => {
    const a = await buildShop('SETB');
    const b = await buildShop('SETC');
    const manager = await createShopUser(a.shopId, 'SHOP_MANAGER', '9100700003');
    const customer = await registerCustomer('SETB', '9200700007');
    for (const token of [manager, customer]) {
      expect((await request(app).patch('/api/v1/shops/me').set(as(token)).send({ name: 'Taken Over' })).status).toBe(403);
    }
    await request(app).patch('/api/v1/shops/me?shop_id=' + b.shopId).set(as(a.ownerToken)).send({ name: 'Renamed A', shopId: b.shopId });
    expect((await request(app).get(`/api/v1/shops/${b.shopId}`).set(as(b.adminToken))).body.name).toBe('SETC Store');
    expect((await request(app).get(`/api/v1/shops/${a.shopId}`).set(as(a.adminToken))).body.name).toBe('Renamed A');
  });
});
