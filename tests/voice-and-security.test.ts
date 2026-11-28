import request from 'supertest';
import { pool } from '../src/config/database';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser } from './fixtures';

afterAll(closeDb); // pool is a module-level singleton for this file — close it once, not per describe block

describe('voice commands', () => {
  beforeEach(resetDb);

  it('never mutates data from /command — only returns a preview + confirmation token', async () => {
    const shop = await buildShop('VOICEA');
    const product = await createProduct(shop.ownerToken, { name: 'Sugar', openingStock: '24.000' });

    const command = await request(app)
      .post('/api/v1/voice/command')
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ text: 'Add 20 kilograms sugar to stock.' });
    expect(command.status).toBe(200);
    expect(command.body.requiresConfirmation).toBe(true);
    expect(command.body.confirmationToken).toBeTruthy();

    const stockBeforeConfirm = await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(stockBeforeConfirm.body.currentStock).toBe('24.000'); // unchanged until confirmed

    const confirm = await request(app)
      .post('/api/v1/voice/confirm')
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ confirmationToken: command.body.confirmationToken });
    expect(confirm.status).toBe(200);

    const stockAfterConfirm = await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(stockAfterConfirm.body.currentStock).toBe('44.000');
  });

  it('answers a stock query immediately with no confirmation step', async () => {
    const shop = await buildShop('VOICEB');
    await createProduct(shop.ownerToken, { name: 'Sugar', openingStock: '7.000' });

    const res = await request(app)
      .post('/api/v1/voice/command')
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ text: 'How much sugar is available?' });
    expect(res.status).toBe(200);
    expect(res.body.requiresConfirmation).toBe(false);
    expect(res.body.message).toContain('7.000');
  });

  it('rejects a confirmation token replayed against a different shop', async () => {
    const shopA = await buildShop('VOICEC');
    const shopB = await buildShop('VOICED');
    await createProduct(shopA.ownerToken, { name: 'Sugar', openingStock: '10.000' });

    const command = await request(app)
      .post('/api/v1/voice/command')
      .set('Authorization', `Bearer ${shopA.ownerToken}`)
      .send({ text: 'Add 5 kilograms sugar to stock.' });

    const crossConfirm = await request(app)
      .post('/api/v1/voice/confirm')
      .set('Authorization', `Bearer ${shopB.ownerToken}`)
      .send({ confirmationToken: command.body.confirmationToken });
    expect(crossConfirm.status).toBe(400);
    expect(crossConfirm.body.error.code).toBe('INVALID_CONFIRMATION');
  });

  it('rejects an unrecognized command with a helpful error instead of guessing', async () => {
    const shop = await buildShop('VOICEE');
    const res = await request(app)
      .post('/api/v1/voice/command')
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ text: 'do something vague and unclear' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VOICE_PARSE_ERROR');
  });
});

describe('API security', () => {
  beforeEach(resetDb);

  it('treats a product name containing SQL metacharacters as plain data, not executable SQL', async () => {
    const shop = await buildShop('SECA');
    const maliciousName = "Sugar'); DROP TABLE products; --";

    const res = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${shop.ownerToken}`)
      .send({ productCode: 'SEC-1', name: maliciousName, unit: 'KG', sellingPrice: '10.00', purchasePrice: '8.00' });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe(maliciousName); // stored verbatim as data

    // The products table must still exist and be queryable — proves parameterized queries held.
    const list = await request(app).get('/api/v1/products').set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
  });

  it('rejects a duplicate shop_code at the database constraint level', async () => {
    const shop = await buildShop('SECB');
    const dup = await request(app)
      .post('/api/v1/shops')
      .set('Authorization', `Bearer ${shop.adminToken}`)
      .send({ shopName: 'Another Name', shopCode: 'SECB', ownerName: 'Dup Owner', ownerMobile: '9811111111', ownerPassword: 'password123' });
    expect(dup.status).toBe(409);
    // The API now says so in plain words before trying the insert...
    expect(dup.body.error.code).toBe('SHOP_CODE_TAKEN');
    // ...and the database constraint still holds on its own, for anything that bypasses that check.
    await expect(pool.query("INSERT INTO shops (name, shop_code) VALUES ('Bypass', 'SECB')")).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects a duplicate product_code within the same shop, but allows the same code in a different shop', async () => {
    const shopA = await buildShop('SECC');
    const shopB = await buildShop('SECD');

    const first = await request(app).post('/api/v1/products').set('Authorization', `Bearer ${shopA.ownerToken}`).send({ productCode: 'DUP-1', name: 'A', unit: 'KG', sellingPrice: '1.00', purchasePrice: '0.50' });
    expect(first.status).toBe(201);

    const dup = await request(app).post('/api/v1/products').set('Authorization', `Bearer ${shopA.ownerToken}`).send({ productCode: 'DUP-1', name: 'B', unit: 'KG', sellingPrice: '1.00', purchasePrice: '0.50' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('PRODUCT_CODE_EXISTS');

    const otherShopSameCode = await request(app).post('/api/v1/products').set('Authorization', `Bearer ${shopB.ownerToken}`).send({ productCode: 'DUP-1', name: 'C', unit: 'KG', sellingPrice: '1.00', purchasePrice: '0.50' });
    expect(otherShopSameCode.status).toBe(201); // same code, different tenant — correctly allowed
  });
});

describe('voice phrasing and units, end to end', () => {
  beforeEach(resetDb);

  it('converts grams to the product\'s own unit before showing the preview, and saves exactly that', async () => {
    const shop = await buildShop('VUNIT');
    const product = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', openingStock: '24.000' });

    const cmd = await request(app).post('/api/v1/voice/command').set('Authorization', `Bearer ${shop.ownerToken}`).send({ text: 'Remove 500 grams sugar because it is damaged.' });
    expect(cmd.status).toBe(200);
    expect(cmd.body.preview).toContain('0.500 KG'); // not "500 KG"
    expect((await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`)).body.currentStock).toBe('24.000');

    const confirm = await request(app).post('/api/v1/voice/confirm').set('Authorization', `Bearer ${shop.ownerToken}`).send({ confirmationToken: cmd.body.confirmationToken });
    expect(confirm.status).toBe(200);
    expect((await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`)).body.currentStock).toBe('23.500');

    const history = await request(app).get(`/api/v1/inventory/${product.id}/transactions`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(history.body.data[0]).toMatchObject({ type: 'DAMAGE', quantity: '-0.500' });
  });

  it('refuses a unit that does not fit the product, with an explanation, and changes nothing', async () => {
    const shop = await buildShop('VMIX');
    const product = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', openingStock: '10.000' });
    const cmd = await request(app).post('/api/v1/voice/command').set('Authorization', `Bearer ${shop.ownerToken}`).send({ text: 'Add 2 packets sugar to stock' });
    expect(cmd.status).toBe(400);
    expect(cmd.body.error.code).toBe('VOICE_UNIT_MISMATCH');
    expect((await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`)).body.currentStock).toBe('10.000');
  });

  it('accepts a price change without the word "rupees"', async () => {
    const shop = await buildShop('VPRICE');
    const product = await createProduct(shop.ownerToken, { name: 'Sugar', sellingPrice: '50.00' });
    const cmd = await request(app).post('/api/v1/voice/command').set('Authorization', `Bearer ${shop.ownerToken}`).send({ text: 'Change sugar price to 52' });
    expect(cmd.status).toBe(200);
    await request(app).post('/api/v1/voice/confirm').set('Authorization', `Bearer ${shop.ownerToken}`).send({ confirmationToken: cmd.body.confirmationToken });
    expect((await request(app).get(`/api/v1/products/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`)).body.sellingPrice).toBe('52.00');
  });
});

describe('adding a product by voice', () => {
  beforeEach(resetDb);

  it('records the purchase price, and refuses to add a product without one', async () => {
    const shop = await buildShop('VADD');
    const missing = await request(app).post('/api/v1/voice/command').set('Authorization', `Bearer ${shop.ownerToken}`).send({ text: 'Add Tata Salt, one kilogram, selling price 30 rupees, stock 50' });
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toMatch(/purchase price/);

    const cmd = await request(app).post('/api/v1/voice/command').set('Authorization', `Bearer ${shop.ownerToken}`).send({ text: 'Add Tata Salt, one kilogram, purchase price 24 rupees, selling price 30 rupees, stock 50' });
    expect(cmd.status).toBe(200);
    expect(cmd.body.preview).toContain('purchase price ₹24');
    await request(app).post('/api/v1/voice/confirm').set('Authorization', `Bearer ${shop.ownerToken}`).send({ confirmationToken: cmd.body.confirmationToken });

    const list = await request(app).get('/api/v1/products').set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(list.body.data[0]).toMatchObject({ name: 'Tata Salt', purchasePrice: '24.00', sellingPrice: '30.00', currentStock: '50.000', profitPerUnit: '6.00', marginPercent: '20.0' });
  });
});

describe('spoken product search for the shop team', () => {
  beforeEach(resetDb);

  it('owner, manager and staff can search by voice in English, Hindi or Marathi, in their own shop only, with no costs for staff', async () => {
    const shop = await buildShop('VSTF');
    const other = await buildShop('VSTO');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9101100001');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9101100002');
    await request(app).post('/api/v1/products').set({ Authorization: `Bearer ${shop.ownerToken}` }).send({ productCode: 'SUG', name: 'Sugar', nameMr: 'साखर', nameHi: 'चीनी', unit: 'KG', purchasePrice: '40.00', sellingPrice: '50.00', openingStock: '10' });
    await request(app).post('/api/v1/products').set({ Authorization: `Bearer ${other.ownerToken}` }).send({ productCode: 'SUG', name: 'Sugar', unit: 'KG', purchasePrice: '41.00', sellingPrice: '48.00', openingStock: '10' });

    for (const [token, text] of [[shop.ownerToken, 'show me sugar'], [manager, 'मला साखर दाखवा'], [staff, 'मुझे चीनी दिखाओ']] as const) {
      const r = await request(app).post('/api/v1/voice/search').set({ Authorization: `Bearer ${token}` }).send({ text });
      expect(r.status).toBe(200);
      expect(r.body.data).toHaveLength(1);
      expect(r.body.data[0]).toMatchObject({ name: 'Sugar', sellingPrice: '50.00' }); // never the other shop's ₹48
    }
    const forStaff = await request(app).post('/api/v1/voice/search').set({ Authorization: `Bearer ${staff}` }).send({ text: 'sugar' });
    expect(forStaff.body.data[0].purchasePrice).toBeNull();
    const forOwner = await request(app).post('/api/v1/voice/search').set({ Authorization: `Bearer ${shop.ownerToken}` }).send({ text: 'sugar' });
    expect(forOwner.body.data[0].purchasePrice).toBe('40.00');
  });
});
