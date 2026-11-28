import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, registerCustomer } from './fixtures';

describe('concurrent checkout', () => {
  beforeEach(resetDb);
  afterAll(closeDb);

  it('lets exactly one of two simultaneous orders for the last unit succeed', async () => {
    const shop = await buildShop('CONCA');
    const product = await createProduct(shop.ownerToken, { openingStock: '1.000' });
    const buyer1 = await registerCustomer('CONCA', '9800000020');
    const buyer2 = await registerCustomer('CONCA', '9800000021');

    const [res1, res2] = await Promise.all([
      request(app).post('/api/v1/orders').set('Authorization', `Bearer ${buyer1}`).send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod: 'CASH' }),
      request(app).post('/api/v1/orders').set('Authorization', `Bearer ${buyer2}`).send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod: 'CASH' }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([201, 409]); // one wins, one is correctly rejected — never both succeeding (oversell)

    const finalStock = await request(app).get(`/api/v1/inventory/${product.id}`).set('Authorization', `Bearer ${shop.ownerToken}`);
    expect(finalStock.body.currentStock).toBe('0.000'); // not negative
  });

  it('generates unique, gapless-looking order numbers under concurrent checkout', async () => {
    const shop = await buildShop('CONCB');
    const product = await createProduct(shop.ownerToken, { openingStock: '100.000' });
    const buyers = await Promise.all(
      Array.from({ length: 5 }, (_, i) => registerCustomer('CONCB', `98000000${30 + i}`))
    );

    const results = await Promise.all(
      buyers.map((token) =>
        request(app).post('/api/v1/orders').set('Authorization', `Bearer ${token}`).send({ items: [{ productId: product.id, quantity: '1.000' }], paymentMethod: 'CASH' })
      )
    );

    expect(results.every((r) => r.status === 201)).toBe(true);
    const orderNumbers = results.map((r) => r.body.orderNumber);
    expect(new Set(orderNumbers).size).toBe(orderNumbers.length); // all unique, no duplicate sequence numbers
  });
});
