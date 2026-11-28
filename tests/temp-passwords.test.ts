import request from 'supertest';
import jwt from 'jsonwebtoken';
import { pool } from '../src/config/database';
import { env } from '../src/config/env';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createShopUser, firstSignIn, registerCustomer } from './fixtures';
import { generateTempPassword } from '../src/modules/auth/tempPassword';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const login = (mobile: string, password: string) => request(app).post('/api/v1/auth/login').send({ mobile, password });
const addCustomer = (token: string, body: object) => request(app).post('/api/v1/customers').set(as(token)).send(body);

describe('temporary passwords', () => {
  beforeEach(resetDb);

  it('are random, readable and different every time', () => {
    const many = new Set(Array.from({ length: 200 }, () => generateTempPassword()));
    expect(many.size).toBe(200);
    for (const p of many) {
      expect(p).toMatch(/^[A-HJ-NP-Za-km-z2-9]{8}$/); // no 0 O 1 l I
      expect(p).toMatch(/\d/);
    }
  });

  it('a customer the shop adds with a mobile gets a sign-in; the first sign-in only lets them choose a new password', async () => {
    const shop = await buildShop('TPA');
    const added = await addCustomer(shop.ownerToken, { name: 'Rahul Patil', mobile: '9822000001' });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ hasAccount: true, loginStatus: 'WAITING' });
    expect(added.body.tempPassword).toMatch(/^[A-Za-z2-9]{8}$/);

    // Signing in with it gives no access token — only the "choose a new password" step.
    const first = await login('9822000001', added.body.tempPassword);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ mustChangePassword: true, name: 'Rahul Patil' });
    expect(first.body.accessToken).toBeUndefined();
    // That step's token is not a sign-in.
    expect((await request(app).get('/api/v1/products').set(as(first.body.setPasswordToken))).status).toBe(401);

    // Can't keep the temporary password, or pick something too short.
    const same = await request(app).post('/api/v1/auth/set-password').send({ setPasswordToken: first.body.setPasswordToken, newPassword: added.body.tempPassword });
    expect(same.status).toBe(400);
    expect(same.body.error.code).toBe('SAME_AS_TEMPORARY');
    expect((await request(app).post('/api/v1/auth/set-password').send({ setPasswordToken: first.body.setPasswordToken, newPassword: '123' })).status).toBe(400);

    const set = await request(app).post('/api/v1/auth/set-password').send({ setPasswordToken: first.body.setPasswordToken, newPassword: 'rahul2026' });
    expect(set.status).toBe(200);
    expect((await request(app).get('/api/v1/customers/me').set(as(set.body.accessToken))).body.name).toBe('Rahul Patil');
    // The temporary password is gone; the new one is a normal sign-in; the step token can't be used again.
    expect((await login('9822000001', added.body.tempPassword)).status).toBe(401);
    expect((await login('9822000001', 'rahul2026')).body.accessToken).toBeTruthy();
    expect((await request(app).post('/api/v1/auth/set-password').send({ setPasswordToken: first.body.setPasswordToken, newPassword: 'again2026' })).status).toBe(401);

    const list = await request(app).get('/api/v1/customers').set(as(shop.ownerToken));
    expect(list.body.data[0]).toMatchObject({ name: 'Rahul Patil', loginStatus: 'ACTIVE' });
  });

  it('a customer the shop added who tries to sign up is told to ask the shop', async () => {
    const shop = await buildShop('TPB');
    await addCustomer(shop.ownerToken, { name: 'Rahul Patil', mobile: '9822000002' });
    await addCustomer(shop.ownerToken, { name: 'No Phone' }); // no mobile: no sign-in
    const signUp = await request(app).post('/api/v1/auth/register').send({ shopCode: 'TPB', name: 'Rahul', mobile: '9822000002', password: 'mine12345' });
    expect(signUp.status).toBe(409);
    expect(signUp.body.error.code).toBe('ADDED_BY_SHOP');
    expect(signUp.body.error.message).toMatch(/Ask the shop for your temporary password/);
    const list = (await request(app).get('/api/v1/customers').set(as(shop.ownerToken))).body.data as { name: string; loginStatus: string }[];
    expect(list.find((c) => c.name === 'No Phone')?.loginStatus).toBe('NONE');
  });

  it('expires after 7 days unused; the owner makes a new one', async () => {
    const shop = await buildShop('TPC');
    const added = await addCustomer(shop.ownerToken, { name: 'Late Larry', mobile: '9822000003' });
    await pool.query("UPDATE users SET temp_password_expires_at = NOW() - INTERVAL '1 minute' WHERE mobile = '9822000003'");
    const late = await login('9822000003', added.body.tempPassword);
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe('TEMP_PASSWORD_EXPIRED');

    const again = await request(app).post(`/api/v1/customers/${added.body.id}/temp-password`).set(as(shop.ownerToken));
    expect(again.status).toBe(200);
    expect(new Date(again.body.tempPasswordExpiresAt).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 3600 * 1000);
    expect(await firstSignIn('9822000003', again.body.tempPassword, 'larry2026')).toBeTruthy();
  });

  it('forgot password: the owner or a manager makes a new temporary one and old sign-ins end; staff can\'t', async () => {
    const shop = await buildShop('TPD');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100800001');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100800002');
    const cust = await registerCustomer('TPD', '9822000004');
    const session = await login('9822000004', 'custpass123');
    const [[{ id }]] = (await pool.query("SELECT id FROM customers WHERE mobile = '9822000004'")) as unknown as [{ id: number }[]];

    expect((await request(app).post(`/api/v1/customers/${id}/temp-password`).set(as(staff))).status).toBe(403);
    expect((await request(app).post(`/api/v1/customers/${id}/temp-password`).set(as(cust))).status).toBe(403);
    const reset = await request(app).post(`/api/v1/customers/${id}/temp-password`).set(as(manager));
    expect(reset.status).toBe(200);
    expect((await login('9822000004', 'custpass123')).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: session.body.refreshToken })).status).toBe(401);
    expect(await firstSignIn('9822000004', reset.body.tempPassword, 'newcust2026')).toBeTruthy();
  });

  it('staff adding a customer at the counter also get the temporary password to hand over', async () => {
    const shop = await buildShop('TPE');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100800003');
    const added = await addCustomer(staff, { name: 'Counter Customer', mobile: '9822000005' });
    expect(added.status).toBe(201);
    expect(added.body.tempPassword).toBeTruthy();
  });

  it('a number that already has a sign-in elsewhere still becomes a customer here, just without a login', async () => {
    const a = await buildShop('TPF');
    await buildShop('TPG');
    await registerCustomer('TPG', '9822000006');
    const added = await addCustomer(a.ownerToken, { name: 'Shared Number', mobile: '9822000006' });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ hasAccount: false, loginStatus: 'NONE' });
    expect(added.body.tempPassword).toBeUndefined();
    const tryLogin = await request(app).post(`/api/v1/customers/${added.body.id}/temp-password`).set(as(a.ownerToken));
    expect(tryLogin.status).toBe(409);
    expect(tryLogin.body.error.code).toBe('MOBILE_IN_USE');
    // The other shop's customer keeps their own password.
    expect((await login('9822000006', 'custpass123')).status).toBe(200);
  });

  it('a customer with no mobile can\'t be given a login; another shop\'s customer is never found', async () => {
    const a = await buildShop('TPH');
    const b = await buildShop('TPI');
    const noPhone = await addCustomer(a.ownerToken, { name: 'No Phone' });
    const res = await request(app).post(`/api/v1/customers/${noPhone.body.id}/temp-password`).set(as(a.ownerToken));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MOBILE_REQUIRED');
    const withPhone = await addCustomer(a.ownerToken, { name: 'Has Phone', mobile: '9822000007' });
    expect((await request(app).post(`/api/v1/customers/${withPhone.body.id}/temp-password`).set(as(b.ownerToken))).status).toBe(404);
  });

  it('a new shop owner starts with a temporary password the admin sees once', async () => {
    const shop = await buildShop('TPJ');
    const created = await request(app)
      .post('/api/v1/shops')
      .set(as(shop.adminToken))
      .send({ shopName: 'Sai Grocery', shopCode: 'SAI09', ownerName: 'Sai Owner', ownerMobile: '9100800009' });
    expect(created.status).toBe(201);
    expect(created.body.tempPassword).toMatch(/^[A-Za-z2-9]{8}$/);
    expect((await login('9100800009', created.body.tempPassword)).body.mustChangePassword).toBe(true);
    const [[shopRow]] = (await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE new_values::text LIKE '%' || ? || '%'", [created.body.tempPassword])) as unknown as [{ n: number }[]];
    expect(Number(shopRow.n)).toBe(0);
  });

  it('a switched-off shop is refused before the password step', async () => {
    const shop = await buildShop('TPK');
    const added = await addCustomer(shop.ownerToken, { name: 'Rahul', mobile: '9822000008' });
    await request(app).patch(`/api/v1/shops/${shop.shopId}`).set(as(shop.adminToken)).send({ status: 'INACTIVE' });
    expect((await login('9822000008', added.body.tempPassword)).status).toBe(403);
  });

  it('other tokens signed with the same secret (voice confirmations) never work as a sign-in', async () => {
    const shop = await buildShop('TPL');
    const fake = jwt.sign({ purpose: 'voice_command', shopId: shop.shopId, userId: 1, command: {} }, env.jwt.accessSecret, { expiresIn: '5m' });
    expect((await request(app).get('/api/v1/products').set(as(fake))).status).toBe(401);
  });
});
