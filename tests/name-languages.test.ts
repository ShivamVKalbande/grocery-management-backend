import request from 'supertest';
import { app, closeDb, createPlatformAdmin, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);
beforeEach(resetDb);

const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const me = async (t: string) => (await request(app).get('/api/v1/shops/me').set(as(t))).body;

describe('which languages product names show in', () => {
  it('a new shop shows English with Marathi underneath; the owner changes the default for everyone', async () => {
    const shop = await buildShop('NLA');
    const customer = await registerCustomer('NLA', '9822000001');
    expect((await me(customer)).names).toEqual({ main: 'en', second: 'mr', ownChoice: false });

    const saved = await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ nameLanguage: 'mr', secondNameLanguage: 'en' });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ nameLanguage: 'mr', secondNameLanguage: 'en', names: { main: 'mr', second: 'en' } });
    expect((await me(customer)).names).toEqual({ main: 'mr', second: 'en', ownChoice: false });

    // The same language twice makes no sense, including when only one half is sent.
    expect((await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ secondNameLanguage: 'mr' })).body.error.code).toBe('SAME_NAME_LANGUAGE');
    expect((await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ nameLanguage: 'gu' })).status).toBe(400);

    // Only the owner sets the shop's default.
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9822000002');
    expect((await request(app).patch('/api/v1/shops/me').set(as(manager)).send({ nameLanguage: 'hi' })).status).toBe(403);
  });

  it('each person can choose their own (customers and staff too), turn the second name off, or go back to the shop default', async () => {
    const shop = await buildShop('NLB');
    const customer = await registerCustomer('NLB', '9822000011');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9822000012');

    const mine = await request(app).put('/api/v1/shops/me/names').set(as(customer)).send({ main: 'hi', second: 'none' });
    expect(mine.body).toEqual({ main: 'hi', second: 'none', ownChoice: true });
    expect((await me(customer)).names).toEqual({ main: 'hi', second: 'none', ownChoice: true });
    // Nobody else's view changes.
    expect((await me(staff)).names).toEqual({ main: 'en', second: 'mr', ownChoice: false });
    expect((await request(app).put('/api/v1/shops/me/names').set(as(staff)).send({ main: 'mr', second: 'hi' })).status).toBe(200);

    // A shop default change doesn't override someone's own choice.
    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ nameLanguage: 'mr', secondNameLanguage: 'none' });
    expect((await me(customer)).names.main).toBe('hi');

    expect((await request(app).put('/api/v1/shops/me/names').set(as(customer)).send({ main: 'hi', second: 'hi' })).status).toBe(400);
    expect((await request(app).put('/api/v1/shops/me/names').set(as(customer)).send({ main: 'hi' })).status).toBe(400);

    const back = await request(app).put('/api/v1/shops/me/names').set(as(customer)).send({ followShop: true });
    expect(back.body).toEqual({ main: 'mr', second: 'none', ownChoice: false });
  });
});

describe('Names to fill in', () => {
  it("lists the shop's own products missing a name in the shop's languages, and empties as names are saved", async () => {
    const shop = await buildShop('NLC');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar' });
    const rice = await createProduct(shop.ownerToken, { name: 'Rice' });
    await request(app).put(`/api/v1/products/${rice.id}`).set(as(shop.ownerToken)).send({ nameMr: 'तांदूळ' });

    // Default: English + Marathi → only the Marathi name matters.
    let list = (await request(app).get('/api/v1/products/missing-names').set(as(shop.ownerToken))).body;
    expect(list.languages).toEqual(['mr']);
    expect(list.data.map((p: { name: string }) => p.name)).toEqual(['Sugar']);

    // Marathi + Hindi → Rice (no Hindi yet) shows up too.
    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ nameLanguage: 'mr', secondNameLanguage: 'hi' });
    list = (await request(app).get('/api/v1/products/missing-names').set(as(shop.ownerToken))).body;
    expect(list.languages).toEqual(['mr', 'hi']);
    expect(list.data.map((p: { name: string }) => p.name).sort()).toEqual(['Rice', 'Sugar']);
    expect(list.data.find((p: { name: string }) => p.name === 'Rice')).toMatchObject({ nameMr: 'तांदूळ', nameHi: null });

    await request(app).put(`/api/v1/products/${sugar.id}`).set(as(shop.ownerToken)).send({ nameMr: 'साखर', nameHi: 'चीनी' });
    await request(app).put(`/api/v1/products/${rice.id}`).set(as(shop.ownerToken)).send({ nameHi: 'चावल' });
    expect((await request(app).get('/api/v1/products/missing-names').set(as(shop.ownerToken))).body.total).toBe(0);

    // English only → nothing to fill in.
    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ nameLanguage: 'en', secondNameLanguage: 'none' });
    expect((await request(app).get('/api/v1/products/missing-names').set(as(shop.ownerToken))).body).toEqual({ languages: [], total: 0, data: [] });
  });

  it('leaves out master-list items (the admin names those) and is for owner and managers only, per shop', async () => {
    const shop = await buildShop('NLD');
    const other = await buildShop('NLE');
    await createProduct(other.ownerToken, { name: 'Ganesh Rava' });
    await createPlatformAdmin('9000000098', 'adminpass123');
    const admin = (await request(app).post('/api/v1/auth/login').send({ mobile: '9000000098', password: 'adminpass123' })).body.accessToken;
    const item = (await request(app).post('/api/v1/master-products/admin').set(as(admin)).send({ unit: 'PIECE', name: 'Parle-G', sizeLabel: '100 g' })).body;
    const picked = await request(app)
      .post('/api/v1/products/from-master')
      .set(as(shop.ownerToken))
      .send({ items: [{ masterProductId: item.id, mrp: '10.00', purchasePrice: '8.00', sellingPrice: '10.00', openingStock: '10', minStockThreshold: '2' }] });
    expect(picked.status).toBe(201);
    await createProduct(shop.ownerToken, { name: 'Loose Poha' });

    const list = (await request(app).get('/api/v1/products/missing-names').set(as(shop.ownerToken))).body;
    expect(list.data.map((p: { name: string }) => p.name)).toEqual(['Loose Poha']);

    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9822000031');
    expect((await request(app).get('/api/v1/products/missing-names').set(as(staff))).status).toBe(403);
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9822000032');
    expect((await request(app).get('/api/v1/products/missing-names').set(as(manager))).body.total).toBe(1);
  });
});

describe('names on the bill', () => {
  it('invoice lines carry the Hindi and Marathi names', async () => {
    const shop = await buildShop('NLF');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar' });
    await request(app).put(`/api/v1/products/${sugar.id}`).set(as(shop.ownerToken)).send({ nameMr: 'साखर', nameHi: 'चीनी' });
    const customer = await registerCustomer('NLF', '9822000041');
    const order = (await request(app).post('/api/v1/orders').set(as(customer)).send({ items: [{ productId: sugar.id, quantity: '1.000' }], paymentMethod: 'CASH' })).body;
    await request(app).post(`/api/v1/payments/${order.id}/mark-cash-paid`).set(as(shop.ownerToken));
    const invoice = (await request(app).get(`/api/v1/invoices/${order.id}`).set(as(customer))).body;
    expect(invoice.items[0]).toMatchObject({ productName: 'Sugar', productNameMr: 'साखर', productNameHi: 'चीनी' });
  });
});
