import request from 'supertest';
import { pool } from '../src/config/database';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const sell = (token: string, productId: number, quantity: string) =>
  request(app).post('/api/v1/orders/counter').set(as(token)).send({ items: [{ productId, quantity }], paidNow: true });
const receive = (token: string, productId: number, body: object) =>
  request(app).post(`/api/v1/inventory/${productId}/adjust`).set(as(token)).send({ type: 'PURCHASE', ...body });
const profitToday = async (token: string) => (await request(app).get('/api/v1/reports/profit').query({ range: 'today' }).set(as(token))).body.totals;
const wait = () => new Promise((r) => setTimeout(r, 300)); // notifications are written just after the change

describe('purchase prices: owner and managers only, unless the owner lets staff see them', () => {
  beforeEach(resetDb);

  it('staff never receive purchase prices, profit or batch costs; managers and the owner do', async () => {
    const shop = await buildShop('CA1');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9200100001');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9200100002');
    const p = await createProduct(shop.ownerToken, { purchasePrice: '40.00', sellingPrice: '50.00', openingStock: '10' });

    const forStaff = await request(app).get(`/api/v1/products/${p.id}`).set(as(staff));
    expect(forStaff.status).toBe(200);
    expect(forStaff.body.purchasePrice).toBeNull();
    expect(forStaff.body.profitPerUnit).toBeNull();
    expect(forStaff.body.marginPercent).toBeNull();
    expect(forStaff.body.costsHidden).toBe(true);
    expect(forStaff.body.sellingPrice).toBe('50.00'); // selling price is still shown

    const list = await request(app).get('/api/v1/products').set(as(staff));
    expect(JSON.stringify(list.body)).not.toContain('"purchasePrice":"40.00"');

    const stockForStaff = await request(app).get(`/api/v1/inventory/${p.id}`).set(as(staff));
    expect(stockForStaff.body.batches[0].quantityLeft).toBe('10.000');
    expect(stockForStaff.body.batches[0].purchasePrice).toBeNull();

    expect((await request(app).get(`/api/v1/products/${p.id}`).set(as(manager))).body.purchasePrice).toBe('40.00');
    expect((await request(app).get(`/api/v1/inventory/${p.id}`).set(as(manager))).body.batches[0].purchasePrice).toBe('40.00');

    const me = await request(app).get('/api/v1/shops/me').set(as(staff));
    expect(me.body.youCanSeeCosts).toBe(false);
    expect((await request(app).get('/api/v1/shops/me').set(as(manager))).body.youCanSeeCosts).toBe(true);
  });

  it('a cost sent by staff is ignored: their delivery waits for the owner, who is told', async () => {
    const shop = await buildShop('CA2');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9200200001');
    const p = await createProduct(shop.ownerToken, { name: 'Sugar', purchasePrice: '40.00', openingStock: '5' });

    // Even a made-up cost (or a new product price) from staff is not saved.
    const r = await receive(staff, p.id, { quantity: '20', purchasePrice: '1.00' });
    expect(r.status).toBe(200);
    const [[product]] = (await pool.query('SELECT purchase_price FROM products WHERE id = ?', [p.id])) as unknown as [{ purchase_price: string }[]];
    expect(product.purchase_price).toBe('40.00');

    const missing = await request(app).get('/api/v1/inventory/missing-costs').set(as(shop.ownerToken));
    expect(missing.status).toBe(200);
    expect(missing.body.data).toHaveLength(1);
    expect(missing.body.data[0]).toMatchObject({ name: 'Sugar', quantityReceived: '20.000', lastPurchasePrice: '40.00', recordedBy: 'Test SHOP_STAFF' });
    expect((await request(app).get('/api/v1/inventory/missing-costs/count').set(as(shop.ownerToken))).body.count).toBe(1);

    // Staff can't open the list or fill it in.
    expect((await request(app).get('/api/v1/inventory/missing-costs').set(as(staff))).status).toBe(403);
    expect((await request(app).get('/api/v1/inventory/missing-costs/count').set(as(staff))).body.count).toBe(0);
    expect((await request(app).put(`/api/v1/inventory/batches/${missing.body.data[0].batchId}/cost`).set(as(staff)).send({ purchasePrice: '42.00' })).status).toBe(403);

    await wait();
    const notes = (await request(app).get('/api/v1/notifications').set(as(shop.ownerToken))).body.data as { type: string; message: string }[];
    expect(notes.find((n) => n.type === 'COST_MISSING')?.message).toContain('20 KG Sugar');
    const staffNotes = (await request(app).get('/api/v1/notifications').set(as(staff))).body.data as { type: string }[];
    expect(staffNotes.some((n) => n.type === 'COST_MISSING')).toBe(false);
  });

  it('filling the cost in later puts the right cost on sales already made from that stock', async () => {
    const shop = await buildShop('CA3');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9200300001');
    const p = await createProduct(shop.ownerToken, { unit: 'PIECE', purchasePrice: '80.00', sellingPrice: '100.00', openingStock: '2' });
    await receive(staff, p.id, { quantity: '10' });

    // 2 from the old stock (₹80) + 3 from the staff delivery (cost not known yet).
    expect((await sell(staff, p.id, '5')).status).toBe(201);
    const before = await profitToday(shop.ownerToken);
    expect(before.uncostedLines).toBe(1);

    const [{ batchId }] = (await request(app).get('/api/v1/inventory/missing-costs').set(as(shop.ownerToken))).body.data;
    const fill = await request(app).put(`/api/v1/inventory/batches/${batchId}/cost`).set(as(shop.ownerToken)).send({ purchasePrice: '85.00' });
    expect(fill.status).toBe(200);
    expect(fill.body).toMatchObject({ salesUpdated: 1, stillToFill: 0 });

    const after = await profitToday(shop.ownerToken);
    expect(after.uncostedLines).toBe(0);
    expect(after.cost).toBe('415.00'); // 2 × 80 + 3 × 85
    expect(after.profit).toBe('85.00'); // 500 − 415

    // The newest delivery's price becomes the product's purchase price.
    expect((await request(app).get(`/api/v1/products/${p.id}`).set(as(shop.ownerToken))).body.purchasePrice).toBe('85.00');
    // Filled once only.
    expect((await request(app).put(`/api/v1/inventory/batches/${batchId}/cost`).set(as(shop.ownerToken)).send({ purchasePrice: '90.00' })).status).toBe(409);
    expect((await request(app).put(`/api/v1/inventory/batches/${batchId}/cost`).set(as(shop.ownerToken)).send({ purchasePrice: 'abc' })).status).toBe(400);
  });

  it('staff can add a product without a purchase price; the owner and managers still must give one', async () => {
    const shop = await buildShop('CA4');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9200400001');
    const body = { productCode: 'P-1', name: 'Tata Salt', unit: 'KG', sellingPrice: '30.00', openingStock: '50' };

    const byStaff = await request(app).post('/api/v1/products').set(as(staff)).send({ ...body, purchasePrice: '5.00' });
    expect(byStaff.status).toBe(201);
    const [[row]] = (await pool.query('SELECT purchase_price FROM products WHERE id = ?', [byStaff.body.id])) as unknown as [{ purchase_price: string | null }[]];
    expect(row.purchase_price).toBeNull();
    expect((await request(app).get('/api/v1/inventory/missing-costs').set(as(shop.ownerToken))).body.data[0]).toMatchObject({ name: 'Tata Salt', source: 'OPENING' });

    const byOwner = await request(app).post('/api/v1/products').set(as(shop.ownerToken)).send({ ...body, productCode: 'P-2' });
    expect(byOwner.status).toBe(400);
    expect(byOwner.body.error.code).toBe('PURCHASE_PRICE_REQUIRED');

    // Staff editing a product can't change its purchase price either.
    const p = await createProduct(shop.ownerToken, { purchasePrice: '40.00' });
    expect((await request(app).put(`/api/v1/products/${p.id}`).set(as(staff)).send({ purchasePrice: '1.00', name: 'Sugar (loose)' })).status).toBe(200);
    expect((await request(app).get(`/api/v1/products/${p.id}`).set(as(shop.ownerToken))).body).toMatchObject({ purchasePrice: '40.00', name: 'Sugar (loose)' });
  });

  it('voice: the owner is asked for the purchase price if they leave it out (staff don\'t use voice for products)', async () => {
    const shop = await buildShop('CA5');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9200500001');
    const text = 'Add Tata Salt, one kilogram, selling price 30 rupees, stock 50';
    const owner = await request(app).post('/api/v1/voice/command').set(as(shop.ownerToken)).send({ text });
    expect(owner.status).toBe(400);
    expect(owner.body.error.message).toMatch(/purchase price/);
    expect((await request(app).post('/api/v1/voice/command').set(as(staff)).send({ text })).status).toBe(403);
  });

  it('when the owner switches it on, staff see and enter purchase prices like a manager', async () => {
    const shop = await buildShop('CA6');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9200600001');
    const p = await createProduct(shop.ownerToken, { purchasePrice: '40.00', openingStock: '5' });

    // Only the owner can change the setting.
    expect((await request(app).patch('/api/v1/shops/me').set(as(staff)).send({ staffCanSeeCosts: true })).status).toBe(403);
    const on = await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ staffCanSeeCosts: true });
    expect(on.status).toBe(200);
    expect(on.body.staffCanSeeCosts).toBe(true);

    expect((await request(app).get(`/api/v1/products/${p.id}`).set(as(staff))).body.purchasePrice).toBe('40.00');
    await receive(staff, p.id, { quantity: '10', purchasePrice: '42.00' });
    expect((await request(app).get(`/api/v1/inventory/${p.id}`).set(as(staff))).body.batches.map((b: { purchasePrice: string }) => b.purchasePrice)).toEqual(['40.00', '42.00']);
    expect((await request(app).get('/api/v1/inventory/missing-costs').set(as(staff))).body.data).toHaveLength(0);
  });

  it('a shop can never fill in or see another shop\'s missing costs', async () => {
    const a = await buildShop('CA7A');
    const b = await buildShop('CA7B');
    const staffA = await createShopUser(a.shopId, 'SHOP_STAFF', '9200700001');
    const p = await createProduct(a.ownerToken, { openingStock: '0' });
    await receive(staffA, p.id, { quantity: '3' });
    const [{ batchId }] = (await request(app).get('/api/v1/inventory/missing-costs').set(as(a.ownerToken))).body.data;

    expect((await request(app).get('/api/v1/inventory/missing-costs').set(as(b.ownerToken))).body.data).toHaveLength(0);
    expect((await request(app).put(`/api/v1/inventory/batches/${batchId}/cost`).set(as(b.ownerToken)).send({ purchasePrice: '1.00' })).status).toBe(404);
  });
});
