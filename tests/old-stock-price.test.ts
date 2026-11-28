import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, registerCustomer } from './fixtures';

const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const product = async (token: string, id: number) => (await request(app).get(`/api/v1/products/${id}`).set(as(token))).body;
const newStock = (token: string, id: number, body: object) => request(app).post(`/api/v1/inventory/${id}/adjust`).set(as(token)).send({ type: 'PURCHASE', ...body });
const order = (token: string, productId: number, quantity: string) =>
  request(app).post('/api/v1/orders').set(as(token)).send({ items: [{ productId, quantity }], paymentMethod: 'CASH' });

beforeEach(resetDb);
afterAll(closeDb);

async function colgateShop(code: string) {
  const shop = await buildShop(code);
  const colgate = await createProduct(shop.ownerToken, { name: 'Colgate', unit: 'PIECE', mrp: '90.00', purchasePrice: '70.00', sellingPrice: '80.00', openingStock: '1' });
  const rahul = await registerCustomer(code, `920099${String(code.charCodeAt(2)).padStart(3, '0')}1`);
  return { shop, colgate, rahul };
}

describe('New stock at a new price: the owner picks when it starts', () => {
  it('"Change price now": everything, old stock too, is ₹85 at once', async () => {
    const { shop, colgate, rahul } = await colgateShop('WPA');
    expect((await newStock(shop.ownerToken, colgate.id, { quantity: '12', purchasePrice: '75.00', sellingPrice: '85.00', priceStarts: 'NOW' })).status).toBe(200);
    expect(await product(rahul, colgate.id)).toMatchObject({ sellingPrice: '85.00' });
    expect((await order(rahul, colgate.id, '2')).body.grandTotal).toBe('170.00');
    expect((await product(shop.ownerToken, colgate.id)).waitingPrice).toBeNull();
  });

  it('no choice given means now (as before)', async () => {
    const { shop, colgate, rahul } = await colgateShop('WPB');
    await newStock(shop.ownerToken, colgate.id, { quantity: '12', sellingPrice: '85.00' });
    expect((await product(rahul, colgate.id)).sellingPrice).toBe('85.00');
  });

  it('"When old stock is sold out": ₹80 stays on screen and on the bill, then ₹85 starts by itself', async () => {
    const { shop, colgate, rahul } = await colgateShop('WPC');
    const res = await newStock(shop.ownerToken, colgate.id, { quantity: '12', purchasePrice: '75.00', sellingPrice: '85.00', mrp: '95.00', priceStarts: 'AFTER_OLD_STOCK' });
    expect(res.status).toBe(200);

    const staff = await product(shop.ownerToken, colgate.id);
    expect(staff).toMatchObject({ sellingPrice: '80.00', mrp: '90.00', purchasePrice: '75.00', waitingPrice: { sellingPrice: '85.00', mrp: '95.00', oldStockLeft: '1.000' } });
    const card = await product(rahul, colgate.id);
    expect(card).toMatchObject({ sellingPrice: '80.00', mrp: '90.00' });
    expect(card).not.toHaveProperty('waitingPrice');

    // An order that uses the last old piece and a new one is charged at the price shown: 2 × ₹80.
    const o = await order(rahul, colgate.id, '2');
    expect(o.body.grandTotal).toBe('160.00');
    expect(o.body.items[0]).not.toHaveProperty('priceSteps');

    // The old stock is gone, so the new price has started.
    expect(await product(rahul, colgate.id)).toMatchObject({ sellingPrice: '85.00', mrp: '95.00' });
    expect((await product(shop.ownerToken, colgate.id)).waitingPrice).toBeNull();
    const notes = (await request(app).get('/api/v1/notifications').set(as(shop.ownerToken))).body.data;
    expect(notes.some((n: { title: string; message: string }) => n.title === 'New price started' && n.message.includes('now ₹85.00 (was ₹80.00)'))).toBe(true);
  });

  it('the new price also starts when the old stock leaves by damage or a stock adjustment', async () => {
    const { shop, colgate, rahul } = await colgateShop('WPD');
    await newStock(shop.ownerToken, colgate.id, { quantity: '12', sellingPrice: '85.00', priceStarts: 'AFTER_OLD_STOCK' });
    await request(app).post(`/api/v1/inventory/${colgate.id}/adjust`).set(as(shop.ownerToken)).send({ type: 'DAMAGE', quantity: '1' });
    expect((await product(rahul, colgate.id)).sellingPrice).toBe('85.00');

    const two = await colgateShop('WPE');
    await newStock(two.shop.ownerToken, two.colgate.id, { quantity: '12', sellingPrice: '85.00', priceStarts: 'AFTER_OLD_STOCK' });
    // Counted 12 on the shelf: the old piece isn't there any more.
    await request(app).post('/api/v1/inventory/count').set(as(two.shop.ownerToken)).send({ items: [{ productId: two.colgate.id, countedStock: '12' }] });
    expect((await product(two.rahul, two.colgate.id)).sellingPrice).toBe('85.00');
  });

  it('start now, cancel, or a price typed on the product form replaces the waiting price', async () => {
    const { shop, colgate, rahul } = await colgateShop('WPF');
    await newStock(shop.ownerToken, colgate.id, { quantity: '12', sellingPrice: '85.00', priceStarts: 'AFTER_OLD_STOCK' });
    const started = await request(app).post(`/api/v1/products/${colgate.id}/waiting-price/start`).set(as(shop.ownerToken));
    expect(started.body).toMatchObject({ sellingPrice: '85.00', waitingPrice: null });

    await newStock(shop.ownerToken, colgate.id, { quantity: '5', sellingPrice: '88.00', priceStarts: 'AFTER_OLD_STOCK' });
    const cancelled = await request(app).delete(`/api/v1/products/${colgate.id}/waiting-price`).set(as(shop.ownerToken));
    expect(cancelled.body).toMatchObject({ sellingPrice: '85.00', waitingPrice: null });
    expect((await request(app).delete(`/api/v1/products/${colgate.id}/waiting-price`).set(as(shop.ownerToken))).status).toBe(409);

    await newStock(shop.ownerToken, colgate.id, { quantity: '5', sellingPrice: '88.00', priceStarts: 'AFTER_OLD_STOCK' });
    // Saving the form with the same price (e.g. just renaming) keeps the waiting price.
    await request(app).put(`/api/v1/products/${colgate.id}`).set(as(shop.ownerToken)).send({ name: 'Colgate 100g', sellingPrice: '85.00', mrp: '90.00' });
    expect((await product(shop.ownerToken, colgate.id)).waitingPrice).toMatchObject({ sellingPrice: '88.00' });
    await request(app).put(`/api/v1/products/${colgate.id}`).set(as(shop.ownerToken)).send({ sellingPrice: '84.00' });
    expect(await product(shop.ownerToken, colgate.id)).toMatchObject({ sellingPrice: '84.00', waitingPrice: null });
    expect((await request(app).post(`/api/v1/products/${colgate.id}/waiting-price/start`).set(as(rahul))).status).toBe(403);
  });

  it('with no old stock there is nothing to wait for; a waiting price above the MRP is refused', async () => {
    const shop = await buildShop('WPG');
    const empty = await createProduct(shop.ownerToken, { name: 'Dettol', unit: 'PIECE', mrp: '60.00', sellingPrice: '50.00', openingStock: '0' });
    await newStock(shop.ownerToken, empty.id, { quantity: '10', sellingPrice: '55.00', priceStarts: 'AFTER_OLD_STOCK' });
    expect(await product(shop.ownerToken, empty.id)).toMatchObject({ sellingPrice: '55.00', waitingPrice: null });

    const p = await createProduct(shop.ownerToken, { name: 'Lux', unit: 'PIECE', mrp: '40.00', sellingPrice: '35.00', openingStock: '3' });
    const bad = await newStock(shop.ownerToken, p.id, { quantity: '10', sellingPrice: '45.00', priceStarts: 'AFTER_OLD_STOCK' });
    expect(bad.status).toBe(400);
    expect((await request(app).get(`/api/v1/inventory/${p.id}`).set(as(shop.ownerToken))).body.currentStock).toBe('3.000');
  });
});

describe('Home page order: offers first, sold-out last', () => {
  it('puts products on offer (shop offer or my own discount) first and out-of-stock at the end', async () => {
    const shop = await buildShop('OLDD');
    const a = await createProduct(shop.ownerToken, { name: 'Apple jam', openingStock: '5' });
    const b = await createProduct(shop.ownerToken, { name: 'Basmati', openingStock: '5' });
    await createProduct(shop.ownerToken, { name: 'Atta', openingStock: '0' });
    const z = await createProduct(shop.ownerToken, { name: 'Zeera', openingStock: '5' });
    await request(app).post(`/api/v1/products/${z.id}/discounts`).set(as(shop.ownerToken)).send({ discountType: 'PERCENT', value: '10' });
    const rahul = await registerCustomer('OLDD', '9200990004');

    const names = async (q: string) => (await request(app).get(`/api/v1/products?${q}`).set(as(rahul))).body.data.map((p: { name: string }) => p.name);
    expect(await names('sort=offers')).toEqual(['Zeera', 'Apple jam', 'Basmati', 'Atta']);
    expect(await names('')).toEqual(['Apple jam', 'Basmati', 'Zeera', 'Atta']); // customers: in stock first, by name
    expect(a.id && b.id).toBeTruthy();
  });
});
