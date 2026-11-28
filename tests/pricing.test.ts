import request from 'supertest';
import { pool } from '../src/config/database';
import { priceLine } from '../src/modules/pricing/engine';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const setTiers = (token: string, productId: number, tiers: { minQuantity: string; unitPrice: string }[]) =>
  request(app).put(`/api/v1/products/${productId}/price-tiers`).set(as(token)).send({ tiers });
const checkout = (token: string, items: { productId: number; quantity: string }[]) =>
  request(app).post('/api/v1/orders').set(as(token)).send({ paymentMethod: 'CASH', items });
const quote = (token: string, body: object) => request(app).post('/api/v1/orders/quote').set(as(token)).send(body);
const giveDiscount = (token: string, customerId: number, body: object) => request(app).post(`/api/v1/customers/${customerId}/discounts`).set(as(token)).send(body);
const customerIdOf = async (mobile: string) => {
  const [rows] = await pool.query('SELECT id FROM customers WHERE mobile = ?', [mobile]);
  return (rows as { id: number }[])[0].id;
};

describe('the price engine', () => {
  const sugarSlabs = [
    { minQuantity: '5.000', unitPrice: '35.80' },
    { minQuantity: '10.000', unitPrice: '35.60' },
  ];

  it('the shop’s own example: ₹36 a kg, ₹356 for 10 kg', () => {
    expect(priceLine('36.00', sugarSlabs, [], '1').total).toBe('36.00');
    expect(priceLine('36.00', sugarSlabs, [], '2').total).toBe('72.00');
    expect(priceLine('36.00', sugarSlabs, [], '4.999').total).toBe('179.96');
    expect(priceLine('36.00', sugarSlabs, [], '5').total).toBe('179.00');
    expect(priceLine('36.00', sugarSlabs, [], '10').total).toBe('356.00');
    const twelve = priceLine('36.00', sugarSlabs, [], '12');
    expect(twelve).toMatchObject({ listPrice: '36.00', unitPrice: '35.60', tierMinQuantity: '10.000', total: '427.20' });
  });

  it('takes the single best discount, worked out on the slab price', () => {
    const offer = { id: 1, source: 'OFFER' as const, discountType: 'PERCENT' as const, value: '2' };
    const mine = { id: 9, source: 'CUSTOMER' as const, discountType: 'PERCENT' as const, value: '5' };
    const line = priceLine('36.00', sugarSlabs, [offer, mine], '10');
    // 5% of 35.60 = 1.78 a kg: the customer's 5% beats the 2% offer, and they don't add up.
    expect(line).toMatchObject({ unitPrice: '35.60', discountPerUnit: '1.78', discount: '17.80', total: '338.20' });
    expect(line.appliedDiscount).toMatchObject({ source: 'CUSTOMER', value: '5' });
    // A flat discount never takes a price below zero.
    expect(priceLine('10.00', [], [{ id: 2, source: 'CUSTOMER', discountType: 'FLAT', value: '15' }], '1').total).toBe('0.00');
  });

  it('a slab may also raise the price (e.g. loose sale of a tiny amount is not a slab, but a premium slab is allowed)', () => {
    expect(priceLine('36.00', [{ minQuantity: '50', unitPrice: '37.00' }], [], '50').total).toBe('1850.00');
  });
});

describe('quantity price slabs through the API', () => {
  beforeEach(resetDb);

  it('staff set slabs; customers see them; checkout charges them and records the normal price', async () => {
    const shop = await buildShop('TIERA');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100800001');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', sellingPrice: '36.00', purchasePrice: '33.00', openingStock: '100' });
    const set = await setTiers(staff, sugar.id, [{ minQuantity: '10', unitPrice: '35.6' }, { minQuantity: '5', unitPrice: '35.80' }]);
    expect(set.status).toBe(200);
    expect(set.body.priceTiers).toEqual([{ minQuantity: '5.000', unitPrice: '35.80' }, { minQuantity: '10.000', unitPrice: '35.60' }]);

    const rahul = await registerCustomer('TIERA', '9200800001');
    const seen = await request(app).get(`/api/v1/products/${sugar.id}`).set(as(rahul));
    expect(seen.body.priceTiers).toHaveLength(2);
    expect(seen.body.effectivePrice).toBe('36.00');

    const q = await quote(rahul, { items: [{ productId: sugar.id, quantity: '10' }] });
    expect(q.body.totals.total).toBe('356.00');
    expect(q.body.lines[0]).not.toHaveProperty('available'); // customers never learn the stock level

    const placed = await checkout(rahul, [{ productId: sugar.id, quantity: '10' }]);
    expect(placed.status).toBe(201);
    expect(placed.body.grandTotal).toBe('356.00');
    expect(placed.body.items[0]).toMatchObject({ unitPrice: '35.60', listPrice: '36.00', lineTotal: '356.00', discountSource: null });

    // The same product listed twice counts as one quantity, so the slab still applies.
    const split = await checkout(rahul, [{ productId: sugar.id, quantity: '6' }, { productId: sugar.id, quantity: '4' }]);
    expect(split.body.grandTotal).toBe('356.00');
    expect(split.body.items).toHaveLength(1);

    // Removing all slabs: back to the normal price.
    expect((await setTiers(shop.ownerToken, sugar.id, [])).body.priceTiers).toEqual([]);
    expect((await quote(rahul, { items: [{ productId: sugar.id, quantity: '10' }] })).body.totals.total).toBe('360.00');
  });

  it('refuses bad slabs and anyone who isn’t shop staff', async () => {
    const shop = await buildShop('TIERB');
    const other = await buildShop('TIERC');
    const sugar = await createProduct(shop.ownerToken, { sellingPrice: '36.00' });
    expect((await setTiers(shop.ownerToken, sugar.id, [{ minQuantity: '10', unitPrice: '35' }, { minQuantity: '10.000', unitPrice: '34' }])).status).toBe(400);
    expect((await setTiers(shop.ownerToken, sugar.id, [{ minQuantity: '0', unitPrice: '35' }])).status).toBe(400);
    expect((await setTiers(shop.ownerToken, sugar.id, [{ minQuantity: '10', unitPrice: '0' }])).status).toBe(400);
    expect((await setTiers(shop.ownerToken, sugar.id, [{ minQuantity: '10', unitPrice: '35.555' }])).status).toBe(400);
    const customer = await registerCustomer('TIERB', '9200800002');
    expect((await setTiers(customer, sugar.id, [{ minQuantity: '10', unitPrice: '1' }])).status).toBe(403);
    expect((await setTiers(other.ownerToken, sugar.id, [{ minQuantity: '10', unitPrice: '1' }])).status).toBe(404);
    const [audit] = await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'UPDATE_PRICE_TIERS'");
    expect(Number((audit as { n: number }[])[0].n)).toBe(0);
  });
});

describe('discounts for one customer', () => {
  beforeEach(resetDb);

  it('only that customer gets it, everywhere they are priced; other customers are unaffected', async () => {
    const shop = await buildShop('CDA');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', sellingPrice: '36.00', openingStock: '100' });
    const rice = await createProduct(shop.ownerToken, { name: 'Rice', sellingPrice: '60.00', openingStock: '100' });
    const rahul = await registerCustomer('CDA', '9200800003');
    const priya = await registerCustomer('CDA', '9200800004');
    const rahulId = await customerIdOf('9200800003');

    const add = await giveDiscount(shop.ownerToken, rahulId, { discountType: 'PERCENT', value: '5', note: 'Regular since 2019' });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ product: null, discountType: 'PERCENT', value: '5.00', isActive: true, note: 'Regular since 2019' });

    // Shelf prices: Rahul sees his price, Priya the normal one.
    const rahulRice = await request(app).get(`/api/v1/products/${rice.id}`).set(as(rahul));
    expect(rahulRice.body).toMatchObject({ effectivePrice: '57.00', appliedDiscount: { source: 'CUSTOMER' } });
    expect((await request(app).get(`/api/v1/products/${rice.id}`).set(as(priya))).body.effectivePrice).toBe('60.00');
    // Staff browsing the catalogue see the general price, not any one customer's.
    expect((await request(app).get(`/api/v1/products/${rice.id}`).set(as(shop.ownerToken))).body.effectivePrice).toBe('60.00');

    const r = await checkout(rahul, [{ productId: rice.id, quantity: '2' }, { productId: sugar.id, quantity: '1' }]);
    expect(r.body).toMatchObject({ subtotal: '156.00', discountTotal: '7.80', grandTotal: '148.20' });
    expect(r.body.items.every((i: { discountSource: string }) => i.discountSource === 'CUSTOMER')).toBe(true);
    const p = await checkout(priya, [{ productId: rice.id, quantity: '2' }]);
    expect(p.body.grandTotal).toBe('120.00');

    // The customer can see their own discounts, without the shop's note.
    const mine = await request(app).get('/api/v1/customers/me/discounts').set(as(rahul));
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0]).not.toHaveProperty('note');
    expect((await request(app).get('/api/v1/customers/me/discounts').set(as(priya))).body.data).toEqual([]);
    // And the owner's customer list counts it.
    const list = await request(app).get('/api/v1/customers').set(as(shop.ownerToken));
    expect(list.body.data.find((c: { id: number }) => c.id === rahulId).activeDiscounts).toBe(1);
  });

  it('competes with the shop’s offers: the customer gets the single best, never both', async () => {
    const shop = await buildShop('CDB');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', sellingPrice: '36.00', openingStock: '100' });
    await request(app).post(`/api/v1/products/${sugar.id}/discounts`).set(as(shop.ownerToken)).send({ discountType: 'PERCENT', value: '10' });
    const rahul = await registerCustomer('CDB', '9200800005');
    const rahulId = await customerIdOf('9200800005');

    await giveDiscount(shop.ownerToken, rahulId, { discountType: 'PERCENT', value: '5' });
    expect((await quote(rahul, { items: [{ productId: sugar.id, quantity: '1' }] })).body.lines[0]).toMatchObject({ total: '32.40', appliedDiscount: { source: 'OFFER' } });

    await giveDiscount(shop.ownerToken, rahulId, { productId: sugar.id, discountType: 'FLAT', value: '4' });
    expect((await quote(rahul, { items: [{ productId: sugar.id, quantity: '1' }] })).body.lines[0]).toMatchObject({ total: '32.00', appliedDiscount: { source: 'CUSTOMER', type: 'FLAT' } });
  });

  it('applies on top of the quantity slab, at the counter too, but not to the shared walk-in record', async () => {
    const shop = await buildShop('CDC');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', sellingPrice: '36.00', openingStock: '100' });
    await setTiers(shop.ownerToken, sugar.id, [{ minQuantity: '10', unitPrice: '35.60' }]);
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100800002');
    const geeta = await request(app).post('/api/v1/customers').set(as(staff)).send({ name: 'Geeta Bai' });
    await giveDiscount(shop.ownerToken, geeta.body.id, { discountType: 'PERCENT', value: '5' });

    // Staff quote for Geeta = the same as her counter sale.
    const q = await quote(staff, { customerId: geeta.body.id, items: [{ productId: sugar.id, quantity: '10' }] });
    expect(q.body.totals.total).toBe('338.20');
    expect(q.body.lines[0].available).toBe('100.000'); // staff may see the stock
    const sale = await request(app).post('/api/v1/orders/counter').set(as(staff)).send({ customerId: geeta.body.id, paidNow: true, items: [{ productId: sugar.id, quantity: '10' }] });
    expect(sale.body.grandTotal).toBe('338.20');

    // Walk-in sale: slab yes, Geeta's discount no.
    const walkIn = await request(app).post('/api/v1/orders/counter').set(as(staff)).send({ paidNow: true, items: [{ productId: sugar.id, quantity: '10' }] });
    expect(walkIn.body.grandTotal).toBe('356.00');
    const [anon] = await pool.query("SELECT id FROM customers WHERE name = 'Walk-in customer' AND shop_id = ?", [shop.shopId]);
    const refused = await giveDiscount(shop.ownerToken, (anon as { id: number }[])[0].id, { discountType: 'PERCENT', value: '5' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('WALK_IN_NO_DISCOUNT');
  });

  it('a customer can’t price themselves as someone else, and a discount outside its dates does nothing', async () => {
    const shop = await buildShop('CDD');
    const rice = await createProduct(shop.ownerToken, { name: 'Rice', sellingPrice: '60.00', openingStock: '100' });
    const rahul = await registerCustomer('CDD', '9200800006');
    await registerCustomer('CDD', '9200800007');
    const priyaId = await customerIdOf('9200800007');
    const rahulId = await customerIdOf('9200800006');
    await giveDiscount(shop.ownerToken, priyaId, { discountType: 'PERCENT', value: '50' });
    // Rahul asks for Priya's prices: ignored, he's priced as himself.
    expect((await quote(rahul, { customerId: priyaId, items: [{ productId: rice.id, quantity: '1' }] })).body.totals.total).toBe('60.00');

    await giveDiscount(shop.ownerToken, rahulId, { discountType: 'PERCENT', value: '20', endsAt: '2020-01-01T00:00:00Z' });
    await giveDiscount(shop.ownerToken, rahulId, { discountType: 'PERCENT', value: '30', startsAt: '2099-01-01T00:00:00Z' });
    expect((await checkout(rahul, [{ productId: rice.id, quantity: '1' }])).body.grandTotal).toBe('60.00');
    const listed = await request(app).get(`/api/v1/customers/${rahulId}/discounts`).set(as(shop.ownerToken));
    expect(listed.body.data.map((d: { isActive: boolean }) => d.isActive)).toEqual([false, false]);
  });

  it('only the owner and manager manage them, only in their own shop, and only sensible ones', async () => {
    const shop = await buildShop('CDE');
    const other = await buildShop('CDF');
    const rice = await createProduct(shop.ownerToken, { sellingPrice: '60.00' });
    const otherRice = await createProduct(other.ownerToken, { sellingPrice: '60.00' });
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100800003');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100800004');
    const rahul = await registerCustomer('CDE', '9200800008');
    const rahulId = await customerIdOf('9200800008');

    expect((await giveDiscount(manager, rahulId, { discountType: 'PERCENT', value: '5' })).status).toBe(201);
    expect((await giveDiscount(staff, rahulId, { discountType: 'PERCENT', value: '5' })).status).toBe(403);
    expect((await giveDiscount(rahul, rahulId, { discountType: 'PERCENT', value: '90' })).status).toBe(403);
    expect((await request(app).get(`/api/v1/customers/${rahulId}/discounts`).set(as(staff))).status).toBe(403);
    // Another shop can't see or touch Rahul (404, not 403), nor use its own product on him.
    expect((await giveDiscount(other.ownerToken, rahulId, { discountType: 'PERCENT', value: '5' })).status).toBe(404);
    expect((await request(app).get(`/api/v1/customers/${rahulId}/discounts`).set(as(other.ownerToken))).status).toBe(404);
    expect((await giveDiscount(shop.ownerToken, rahulId, { productId: otherRice.id, discountType: 'PERCENT', value: '5' })).status).toBe(404);

    expect((await giveDiscount(shop.ownerToken, rahulId, { discountType: 'FLAT', value: '5' })).status).toBe(400); // ₹ off needs one product
    expect((await giveDiscount(shop.ownerToken, rahulId, { discountType: 'PERCENT', value: '150' })).status).toBe(400);
    expect((await giveDiscount(shop.ownerToken, rahulId, { productId: rice.id, discountType: 'FLAT', value: '0' })).status).toBe(400);

    const listed = await request(app).get(`/api/v1/customers/${rahulId}/discounts`).set(as(shop.ownerToken));
    const id = listed.body.data[0].id;
    expect((await request(app).delete(`/api/v1/customers/${rahulId}/discounts/${id}`).set(as(other.ownerToken))).status).toBe(404);
    expect((await request(app).delete(`/api/v1/customers/${rahulId}/discounts/${id}`).set(as(shop.ownerToken))).status).toBe(204);
    const [audit] = await pool.query("SELECT action FROM audit_logs WHERE action LIKE 'CUSTOMER_DISCOUNT%' ORDER BY id");
    expect((audit as { action: string }[]).map((a) => a.action)).toEqual(['CUSTOMER_DISCOUNT_ADDED', 'CUSTOMER_DISCOUNT_REMOVED']);
  });
});

describe('discount values with too many decimals', () => {
  beforeEach(resetDb);
  it('are a validation error, not a server error', async () => {
    const shop = await buildShop('CDG');
    const rice = await createProduct(shop.ownerToken, { sellingPrice: '60.00' });
    await registerCustomer('CDG', '9200800009');
    const id = await customerIdOf('9200800009');
    expect((await request(app).post(`/api/v1/products/${rice.id}/discounts`).set(as(shop.ownerToken)).send({ discountType: 'PERCENT', value: '5.555' })).status).toBe(400);
    expect((await giveDiscount(shop.ownerToken, id, { discountType: 'PERCENT', value: '5.555' })).status).toBe(400);
  });
});
