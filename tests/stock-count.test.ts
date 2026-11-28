import request from 'supertest';
import { stockLeft } from '../src/modules/products/service';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const count = (token: string, items: { productId: number; countedStock: string }[], reason?: string) =>
  request(app).post('/api/v1/inventory/count').set(as(token)).send({ items, reason });
const stockOf = async (token: string, id: number) => (await request(app).get(`/api/v1/inventory/${id}`).set(as(token))).body.currentStock;

beforeEach(resetDb);
afterAll(closeDb);

describe('Stock adjustment: type what is on the shelf', () => {
  it('sets stock to what was counted, logs only the difference, and skips products already right', async () => {
    const shop = await buildShop('CNTA');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', purchasePrice: '40.00', openingStock: '100' });
    const soap = await createProduct(shop.ownerToken, { name: 'Soap', unit: 'PIECE', openingStock: '12' });
    const salt = await createProduct(shop.ownerToken, { name: 'Salt', unit: 'KG', openingStock: '20' });

    const res = await count(shop.ownerToken, [
      { productId: sugar.id, countedStock: '99.850' }, // a few grams over across many orders
      { productId: soap.id, countedStock: '14' }, // two found in the back
      { productId: salt.id, countedStock: '20' }, // already right
    ], 'Weekly count');
    expect(res.status).toBe(200);
    expect(res.body.unchanged).toBe(1);
    expect(res.body.changed).toEqual([
      { productId: sugar.id, name: 'Sugar', before: '100.000', after: '99.850', change: '-0.150' },
      { productId: soap.id, name: 'Soap', before: '12.000', after: '14.000', change: '2.000' },
    ]);
    expect(await stockOf(shop.ownerToken, sugar.id)).toBe('99.850');
    expect(await stockOf(shop.ownerToken, soap.id)).toBe('14.000');

    const history = (await request(app).get(`/api/v1/inventory/${sugar.id}/transactions`).set(as(shop.ownerToken))).body.data;
    expect(history[0]).toMatchObject({ type: 'ADJUSTMENT', quantity: '-0.150', balanceAfter: '99.850', reason: 'Weekly count' });
    const saltHistory = (await request(app).get(`/api/v1/inventory/${salt.id}/transactions`).set(as(shop.ownerToken))).body.data;
    expect(saltHistory.every((t: { type: string }) => t.type !== 'ADJUSTMENT')).toBe(true);

    // Batches follow: the shelf's batches add up to the new stock.
    const inv = (await request(app).get(`/api/v1/inventory/${sugar.id}`).set(as(shop.ownerToken))).body;
    const onHand = inv.batches.reduce((s: number, b: { quantityLeft?: string; remaining?: string }) => s + Number(b.quantityLeft ?? b.remaining ?? 0), 0);
    expect(onHand).toBeCloseTo(99.85, 3);
  });

  it('lets staff do it, changes nothing when one product is wrong, and never touches another shop', async () => {
    const shop = await buildShop('CNTB');
    const other = await buildShop('CNTC');
    const mine = await createProduct(shop.ownerToken, { name: 'Rice', unit: 'KG', openingStock: '50' });
    const theirs = await createProduct(other.ownerToken, { name: 'Rice', unit: 'KG', openingStock: '50' });
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980001');

    const bad = await count(staff, [{ productId: mine.id, countedStock: '45' }, { productId: theirs.id, countedStock: '0' }]);
    expect(bad.status).toBe(404);
    expect(await stockOf(shop.ownerToken, mine.id)).toBe('50.000');
    expect(await stockOf(other.ownerToken, theirs.id)).toBe('50.000');

    expect((await count(staff, [{ productId: mine.id, countedStock: '45' }])).status).toBe(200);
    expect(await stockOf(shop.ownerToken, mine.id)).toBe('45.000');

    expect((await count(staff, [{ productId: mine.id, countedStock: '-1' }])).status).toBe(400);
    expect((await count(staff, [{ productId: mine.id, countedStock: '1' }, { productId: mine.id, countedStock: '2' }])).status).toBe(400);
    const customer = await registerCustomer('CNTB', '9200980001');
    expect((await count(customer, [{ productId: mine.id, countedStock: '1' }])).status).toBe(403);
  });
});

describe('Customers see how much is left', () => {
  it('rounds down so a customer is never promised more than is there', () => {
    expect(stockLeft('10.000', 'PIECE')).toBe('10');
    expect(stockLeft('10.999', 'PIECE')).toBe('10');
    expect(stockLeft('99.998', 'KG')).toBe('99.9');
    expect(stockLeft('4.050', 'KG')).toBe('4');
    expect(stockLeft('0.000', 'KG')).toBe('0');
  });

  it('shows stock left and "few left" at or below the minimum, without the exact figure or minimum', async () => {
    const shop = await buildShop('CNTD');
    const soap = await createProduct(shop.ownerToken, { name: 'Soap', unit: 'PIECE', openingStock: '10', minStockThreshold: '5' });
    const customer = await registerCustomer('CNTD', '9200980002');
    let view = (await request(app).get(`/api/v1/products/${soap.id}`).set(as(customer))).body;
    expect(view).toMatchObject({ stockLeft: '10', fewLeft: false, inStock: true });
    expect(view).not.toHaveProperty('currentStock');
    expect(view).not.toHaveProperty('minStockThreshold');

    await count(shop.ownerToken, [{ productId: soap.id, countedStock: '3' }]);
    view = (await request(app).get(`/api/v1/products/${soap.id}`).set(as(customer))).body;
    expect(view).toMatchObject({ stockLeft: '3', fewLeft: true });
  });
});
