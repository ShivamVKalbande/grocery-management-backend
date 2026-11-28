import request from 'supertest';
import { pool, ResultSetHeader } from '../src/config/database';
import { hashPassword } from '../src/utils/password';
import { app, createPlatformAdmin } from './helpers';

export interface ShopFixture {
  shopId: number;
  shopCode: string;
  adminToken: string;
  ownerToken: string;
  ownerMobile: string;
  managerToken?: string;
  staffToken?: string;
}

let adminCounter = 0;

/** Bootstraps a platform admin, creates a shop + owner, and logs the owner in. */
export async function buildShop(shopCode: string): Promise<ShopFixture> {
  adminCounter += 1;
  const adminMobile = `90000${String(adminCounter).padStart(5, '0')}`;
  await createPlatformAdmin(adminMobile, 'adminpass123');

  const adminLogin = await request(app).post('/api/v1/auth/login').send({ mobile: adminMobile, password: 'adminpass123' });
  const adminToken = adminLogin.body.accessToken;

  const ownerMobile = `91${String(adminCounter).padStart(8, '0')}`;
  const createShopRes = await request(app)
    .post('/api/v1/shops')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ shopName: `${shopCode} Store`, shopCode, ownerName: 'Owner', ownerMobile });

  if (createShopRes.status !== 201) {
    throw new Error(`Failed to create shop: ${JSON.stringify(createShopRes.body)}`);
  }

  const ownerToken = await firstSignIn(ownerMobile, createShopRes.body.tempPassword, 'ownerpass123');

  return { shopId: createShopRes.body.shopId, shopCode, adminToken, ownerToken, ownerMobile };
}

export async function registerCustomer(shopCode: string, mobile: string): Promise<string> {
  const res = await request(app).post('/api/v1/auth/register').send({ shopCode, name: 'Test Customer', mobile, password: 'custpass123' });
  if (res.status !== 201) throw new Error(`Failed to register customer: ${JSON.stringify(res.body)}`);
  return res.body.accessToken;
}

export async function createCategory(ownerToken: string, name: string): Promise<number> {
  const res = await request(app).post('/api/v1/categories').set('Authorization', `Bearer ${ownerToken}`).send({ name });
  return res.body.id;
}

export async function createProduct(
  ownerToken: string,
  overrides: Partial<{ productCode: string; name: string; unit: string; sellingPrice: string; purchasePrice: string; minStockThreshold: string; openingStock: string; mrp: string }> = {}
): Promise<{ id: number }> {
  const body = {
    productCode: overrides.productCode ?? `SKU-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    name: overrides.name ?? 'Sugar',
    unit: overrides.unit ?? 'KG',
    sellingPrice: overrides.sellingPrice ?? '50.00',
    purchasePrice: overrides.purchasePrice ?? '40.00',
    minStockThreshold: overrides.minStockThreshold ?? '10.000',
    openingStock: overrides.openingStock ?? '100.000',
    ...(overrides.mrp ? { mrp: overrides.mrp } : {}),
  };
  const res = await request(app).post('/api/v1/products').set('Authorization', `Bearer ${ownerToken}`).send(body);
  if (res.status !== 201) throw new Error(`Failed to create product: ${JSON.stringify(res.body)}`);
  return { id: res.body.id };
}

/**
 * There is no screen or endpoint to create a manager/staff account yet, so tests insert one directly
 * (as a real deployment has to today) and sign in through the normal login. Returns their access token.
 */
export async function createShopUser(shopId: number, role: 'SHOP_MANAGER' | 'SHOP_STAFF', mobile: string): Promise<string> {
  const hash = await hashPassword('staffpass123');
  const [res] = await pool.query<ResultSetHeader>('INSERT INTO users (name, mobile, password_hash) VALUES (?, ?, ?)', [`Test ${role}`, mobile, hash]);
  await pool.query("INSERT INTO shop_users (shop_id, user_id, role_id, status) VALUES (?, ?, (SELECT id FROM roles WHERE name = ?), 'ACTIVE')", [shopId, res.insertId, role]);
  const login = await request(app).post('/api/v1/auth/login').send({ mobile, password: 'staffpass123' });
  if (login.status !== 200) throw new Error(`Failed to sign in ${role}: ${JSON.stringify(login.body)}`);
  return login.body.accessToken;
}

/** First sign-in with a temporary password: choose a new one, get signed in. Returns the access token. */
export async function firstSignIn(mobile: string, tempPassword: string, newPassword: string): Promise<string> {
  const login = await request(app).post('/api/v1/auth/login').send({ mobile, password: tempPassword });
  if (login.status !== 200 || !login.body.mustChangePassword) throw new Error(`Expected a temporary-password sign-in: ${JSON.stringify(login.body)}`);
  const set = await request(app).post('/api/v1/auth/set-password').send({ setPasswordToken: login.body.setPasswordToken, newPassword });
  if (set.status !== 200) throw new Error(`Failed to set password: ${JSON.stringify(set.body)}`);
  return set.body.accessToken;
}
