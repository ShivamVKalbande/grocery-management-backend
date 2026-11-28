import request from 'supertest';
import { pool } from '../src/config/database';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createShopUser, firstSignIn, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const login = (mobile: string, password: string) => request(app).post('/api/v1/auth/login').send({ mobile, password });
const addMember = (ownerToken: string, body: Record<string, unknown>) => request(app).post('/api/v1/team').set(as(ownerToken)).send(body);

describe('the owner builds the team', () => {
  beforeEach(resetDb);

  it('adds a manager and a staff member who can then sign in and work with their own rights', async () => {
    const shop = await buildShop('TEAMA');
    const mgr = await addMember(shop.ownerToken, { name: 'Meena Manager', mobile: '9100600001', role: 'SHOP_MANAGER' });
    const stf = await addMember(shop.ownerToken, { name: 'Sanjay Staff', mobile: '9100600002', role: 'SHOP_STAFF' });
    expect([mgr.status, stf.status]).toEqual([201, 201]);
    expect(mgr.body).toMatchObject({ name: 'Meena Manager', role: 'SHOP_MANAGER', status: 'ACTIVE' });
    expect(mgr.body).not.toHaveProperty('password_hash');
    expect(mgr.body.loginStatus).toBe('WAITING');
    expect(mgr.body.tempPassword).toMatch(/^[A-Za-z2-9]{8}$/);
    expect(mgr.body.tempPassword).not.toBe(stf.body.tempPassword); // never one shared default

    const mgrToken = await firstSignIn('9100600001', mgr.body.tempPassword, 'mgrpass1234');
    const stfToken = await firstSignIn('9100600002', stf.body.tempPassword, 'stfpass1234');
    expect((await request(app).get('/api/v1/customers').set(as(mgrToken))).status).toBe(200); // manager sees customers
    expect((await request(app).get('/api/v1/customers').set(as(stfToken))).status).toBe(403); // staff doesn't
    expect((await request(app).post('/api/v1/categories').set(as(stfToken)).send({ name: 'Dairy' })).status).toBe(201);

    const list = await request(app).get('/api/v1/team').set(as(shop.ownerToken));
    expect(list.body.data.map((m: { role: string }) => m.role)).toEqual(['SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF']);
  });

  it('is owner-only: managers, staff and customers can neither read nor change the team', async () => {
    const shop = await buildShop('TEAMB');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100600003');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100600004');
    const customer = await registerCustomer('TEAMB', '9200600001');
    for (const token of [manager, staff, customer]) {
      expect((await request(app).get('/api/v1/team').set(as(token))).status).toBe(403);
      expect((await addMember(token, { name: 'Sneaky Person', mobile: '9100600099', role: 'SHOP_STAFF' })).status).toBe(403);
      expect((await request(app).patch('/api/v1/team/1').set(as(token)).send({ status: 'INACTIVE' })).status).toBe(403);
    }
  });

  it('cannot create a second owner, and rejects bad input', async () => {
    const shop = await buildShop('TEAMC');
    expect((await addMember(shop.ownerToken, { name: 'Another Owner', mobile: '9100600005', role: 'SHOP_OWNER' })).status).toBe(400);
    expect((await addMember(shop.ownerToken, { name: 'X', mobile: '123', role: 'SHOP_STAFF' })).status).toBe(400);
    const added = await addMember(shop.ownerToken, { name: 'Ravi', mobile: '9100600051', role: 'SHOP_STAFF' });
    // The old way of resetting (owner types the password) is gone: only temporary passwords now.
    expect((await request(app).patch(`/api/v1/team/${added.body.userId}`).set(as(shop.ownerToken)).send({ password: 'chosenbyowner1' })).status).toBe(400);
  });

  it('explains clearly when the mobile number is already used anywhere on the platform', async () => {
    const shop = await buildShop('TEAMD');
    await registerCustomer('TEAMD', '9200600002');
    const res = await addMember(shop.ownerToken, { name: 'Taken Number', mobile: '9200600002', role: 'SHOP_STAFF' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MOBILE_IN_USE');
  });
});

describe('changes take effect immediately, not when the 15-minute token runs out', () => {
  beforeEach(resetDb);

  it('refuses a deactivated person on their very next request, blocks sign-in, and lets them back when reactivated', async () => {
    const shop = await buildShop('TEAME');
    const added = await addMember(shop.ownerToken, { name: 'Leaving Staff', mobile: '9100600006', role: 'SHOP_STAFF' });
    const token = await firstSignIn('9100600006', added.body.tempPassword, 'stfpass1234');
    expect((await request(app).get('/api/v1/products').set(as(token))).status).toBe(200);

    await request(app).patch(`/api/v1/team/${added.body.userId}`).set(as(shop.ownerToken)).send({ status: 'INACTIVE' });

    const after = await request(app).get('/api/v1/products').set(as(token)); // the same, still-valid token
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('ACCOUNT_DISABLED');
    expect((await login('9100600006', 'stfpass1234')).status).toBe(403);

    await request(app).patch(`/api/v1/team/${added.body.userId}`).set(as(shop.ownerToken)).send({ status: 'ACTIVE' });
    expect((await login('9100600006', 'stfpass1234')).status).toBe(200);
  });

  it('takes a demoted manager\'s old rights away at once', async () => {
    const shop = await buildShop('TEAMF');
    const added = await addMember(shop.ownerToken, { name: 'Demoted Manager', mobile: '9100600007', role: 'SHOP_MANAGER' });
    const token = await firstSignIn('9100600007', added.body.tempPassword, 'mgrpass1234'); // token says MANAGER
    expect((await request(app).get('/api/v1/customers').set(as(token))).status).toBe(200);

    await request(app).patch(`/api/v1/team/${added.body.userId}`).set(as(shop.ownerToken)).send({ role: 'SHOP_STAFF' });
    expect((await request(app).get('/api/v1/customers').set(as(token))).status).toBe(403);
  });

  it('forgot password: a new temporary password; the old password and old sign-ins stop working', async () => {
    const shop = await buildShop('TEAMG');
    const added = await addMember(shop.ownerToken, { name: 'Forgetful Staff', mobile: '9100600008', role: 'SHOP_STAFF' });
    await firstSignIn('9100600008', added.body.tempPassword, 'oldpass1234');
    const session = await login('9100600008', 'oldpass1234');
    const reset = await request(app).post(`/api/v1/team/${added.body.userId}/temp-password`).set(as(shop.ownerToken));
    expect(reset.status).toBe(200);
    expect(reset.body.tempPassword).toMatch(/^[A-Za-z2-9]{8}$/);
    expect((await login('9100600008', 'oldpass1234')).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: session.body.refreshToken })).status).toBe(401);
    expect(await firstSignIn('9100600008', reset.body.tempPassword, 'newpass1234')).toBeTruthy();
    expect((await login('9100600008', 'newpass1234')).status).toBe(200);
    // Not for the owner (the platform admin does that), nor for staff.
    const ownerId = (await request(app).get('/api/v1/team').set(as(shop.ownerToken))).body.data[0].userId;
    expect((await request(app).post(`/api/v1/team/${ownerId}/temp-password`).set(as(shop.ownerToken))).status).toBe(403);
  });
});

describe('guard rails', () => {
  beforeEach(resetDb);

  it('stops the owner changing or deactivating the owner account, themselves included', async () => {
    const shop = await buildShop('TEAMH');
    const ownerId = (await request(app).get('/api/v1/team').set(as(shop.ownerToken))).body.data[0].userId;
    for (const body of [{ status: 'INACTIVE' }, { role: 'SHOP_STAFF' }]) {
      const res = await request(app).patch(`/api/v1/team/${ownerId}`).set(as(shop.ownerToken)).send(body);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CANNOT_MODIFY_OWNER');
    }
    expect((await request(app).get('/api/v1/products').set(as(shop.ownerToken))).status).toBe(200); // still in
  });

  it('never lets one shop see or change another shop\'s team', async () => {
    const shopA = await buildShop('TEAMI');
    const shopB = await buildShop('TEAMJ');
    const staffA = await addMember(shopA.ownerToken, { name: 'A Staff', mobile: '9100600009', role: 'SHOP_STAFF' });
    await firstSignIn('9100600009', staffA.body.tempPassword, 'stfpass1234');
    expect((await request(app).post(`/api/v1/team/${staffA.body.userId}/temp-password`).set(as(shopB.ownerToken))).status).toBe(404);

    expect((await request(app).get('/api/v1/team').set(as(shopB.ownerToken))).body.data).toHaveLength(1); // just B's owner
    const attack = await request(app).patch(`/api/v1/team/${staffA.body.userId}`).set(as(shopB.ownerToken)).send({ status: 'INACTIVE' });
    expect(attack.status).toBe(404);
    expect((await login('9100600009', 'stfpass1234')).status).toBe(200); // untouched
  });

  it('keeps an audit trail of who changed what, and never records a password', async () => {
    const shop = await buildShop('TEAMK');
    const added = await addMember(shop.ownerToken, { name: 'Audited Staff', mobile: '9100600010', role: 'SHOP_STAFF' });
    const reset = await request(app).post(`/api/v1/team/${added.body.userId}/temp-password`).set(as(shop.ownerToken));
    await request(app).patch(`/api/v1/team/${added.body.userId}`).set(as(shop.ownerToken)).send({ status: 'INACTIVE' });
    const [rows] = await pool.query<import('../src/config/database').RowDataPacket[]>("SELECT action, old_values, new_values FROM audit_logs WHERE entity_type = 'USER' AND shop_id = ? ORDER BY id", [shop.shopId]);
    expect(rows.map((r) => r.action)).toEqual(['TEAM_MEMBER_ADDED', 'TEAM_MEMBER_TEMP_PASSWORD', 'TEAM_MEMBER_UPDATED']);
    const everything = JSON.stringify(rows);
    expect(everything).not.toContain(added.body.tempPassword);
    expect(everything).not.toContain(reset.body.tempPassword);
  });
});
