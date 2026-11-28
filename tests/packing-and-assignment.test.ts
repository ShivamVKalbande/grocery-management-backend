import request from 'supertest';
import { pool } from '../src/config/database';
import { allowedDifference } from '../src/modules/orders/packing';
import { pickLeastBusy } from '../src/modules/orders/assignment';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const order = (token: string, productId: number, quantity: string) =>
  request(app).post('/api/v1/orders').set(as(token)).send({ paymentMethod: 'CASH', items: [{ productId, quantity }] });
const move = (token: string, id: number, status: string) => request(app).patch(`/api/v1/orders/${id}/status`).set(as(token)).send({ status });
const pack = (token: string, id: number, productId: number, packedQuantity: string, approveOverLimit?: boolean) =>
  request(app).put(`/api/v1/orders/${id}/packing`).set(as(token)).send({ items: [{ productId, packedQuantity }], ...(approveOverLimit ? { approveOverLimit } : {}) });
const stockOf = async (token: string, productId: number) => (await request(app).get(`/api/v1/inventory/${productId}`).set(as(token))).body.currentStock;
const userIdOf = async (mobile: string) => ((await pool.query('SELECT id FROM users WHERE mobile = ?', [mobile])) as unknown as [{ id: number }[]])[0][0].id;

describe('packed weight: the customer pays for what they ordered, stock follows what was weighed out', () => {
  beforeEach(resetDb);

  it('works out the allowed difference from the percentage, never rounding it up', () => {
    expect(allowedDifference('10.000', '1.00')).toBe('0.100'); // 1% of 10 kg = 100 g
    expect(allowedDifference('10.000', '0.20')).toBe('0.020'); // 20 g
    expect(allowedDifference('0.250', '1.00')).toBe('0.002'); // 2.5 g → 2 g
  });

  it('10 kg ordered, 10.010 kg packed: bill stays ₹460, stock goes down 10.010, the extra 10 g counts as a cost', async () => {
    const shop = await buildShop('PACKA');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', purchasePrice: '40.00', sellingPrice: '46.00', openingStock: '50' });
    const rahul = await registerCustomer('PACKA', '9200970001');
    const placed = await order(rahul, sugar.id, '10');
    expect(placed.body.grandTotal).toBe('460.00');
    // Packing only after the shop accepts.
    expect((await pack(shop.ownerToken, placed.body.id, sugar.id, '10.010')).body.error.code).toBe('NOT_PACKABLE');
    await move(shop.ownerToken, placed.body.id, 'ACCEPTED');

    const profitBefore = (await request(app).get('/api/v1/reports/profit').set(as(shop.ownerToken))).body.totals;
    const res = await pack(shop.ownerToken, placed.body.id, sugar.id, '10.010');
    expect(res.status).toBe(200);
    expect(res.body.grandTotal).toBe('460.00');
    expect(res.body.items[0]).toMatchObject({ quantity: '10.000', packedQuantity: '10.010', weighed: true, tolerancePercent: '1.00', allowedDifference: '0.100' });
    expect(await stockOf(shop.ownerToken, sugar.id)).toBe('39.990');
    const history = (await request(app).get(`/api/v1/inventory/${sugar.id}/transactions`).set(as(shop.ownerToken))).body.data;
    expect(history[0]).toMatchObject({ type: 'ADJUSTMENT', quantity: '-0.010' });
    expect(history[0].reason).toMatch(/Packed 10.01 KG for 10 ordered/);
    const profitAfter = (await request(app).get('/api/v1/reports/profit').set(as(shop.ownerToken))).body.totals;
    expect(Number(profitAfter.cost) - Number(profitBefore.cost)).toBeCloseTo(0.4, 2); // 10 g at ₹40/kg

    // Weighed again: 9.995 kg. Only the change since last time moves (15 g back on the shelf).
    await pack(shop.ownerToken, placed.body.id, sugar.id, '9.995');
    expect(await stockOf(shop.ownerToken, sugar.id)).toBe('40.005');
    const [[line]] = (await pool.query('SELECT packing_cost FROM order_items WHERE order_id = ?', [placed.body.id])) as unknown as [{ packing_cost: string }[]];
    expect(line.packing_cost).toBe('-0.20'); // 5 g less than ordered, at ₹40/kg

    // The customer sees none of this.
    const mine = await request(app).get(`/api/v1/orders/${placed.body.id}`).set(as(rahul));
    expect(mine.body.items[0]).not.toHaveProperty('packedQuantity');
    expect(mine.body).not.toHaveProperty('assignedTo');
  });

  it('beyond the allowed difference: staff must weigh again; the owner or a manager can approve it', async () => {
    const shop = await buildShop('PACKB');
    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ weighTolerancePercent: '0.2' }); // 20 g per 10 kg
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100970001');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100970002');
    const rice = await createProduct(shop.ownerToken, { name: 'Rice', unit: 'KG', purchasePrice: '50.00', sellingPrice: '60.00', openingStock: '50' });
    const rahul = await registerCustomer('PACKB', '9200970002');
    const placed = await order(rahul, rice.id, '10');
    await move(staff, placed.body.id, 'ACCEPTED');

    expect((await pack(staff, placed.body.id, rice.id, '10.020')).status).toBe(200); // exactly the limit is fine
    const over = await pack(staff, placed.body.id, rice.id, '10.050');
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('OVER_WEIGH_LIMIT');
    expect(over.body.error.message).toMatch(/0.05 KG more than the 10 ordered.*0.02 KG \(0.2%\).*ask the owner or a manager/);
    expect((await pack(staff, placed.body.id, rice.id, '10.050', true)).status).toBe(403);
    expect((await pack(manager, placed.body.id, rice.id, '10.050', true)).status).toBe(200);
    expect(await stockOf(shop.ownerToken, rice.id)).toBe('39.950');

    // A product can have its own limit.
    await request(app).put(`/api/v1/products/${rice.id}`).set(as(shop.ownerToken)).send({ weighTolerancePercent: '1' });
    const second = await order(rahul, rice.id, '10');
    await move(staff, second.body.id, 'ACCEPTED');
    expect((await pack(staff, second.body.id, rice.id, '10.090')).status).toBe(200);
  });

  it('cancelling a packed order puts back what was really packed; pieces have no weight; finished orders are locked', async () => {
    const shop = await buildShop('PACKC');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', purchasePrice: '40.00', sellingPrice: '46.00', openingStock: '50' });
    const soap = await createProduct(shop.ownerToken, { name: 'Soap', unit: 'PIECE', purchasePrice: '30.00', sellingPrice: '35.00', openingStock: '20' });
    const rahul = await registerCustomer('PACKC', '9200970003');
    const placed = await order(rahul, sugar.id, '5');
    await move(shop.ownerToken, placed.body.id, 'ACCEPTED');
    await pack(shop.ownerToken, placed.body.id, sugar.id, '5.030');
    expect(await stockOf(shop.ownerToken, sugar.id)).toBe('44.970');
    await move(shop.ownerToken, placed.body.id, 'CANCELLED');
    expect(await stockOf(shop.ownerToken, sugar.id)).toBe('50.000');
    const [[sum]] = (await pool.query('SELECT SUM(quantity_left) AS s FROM stock_batches WHERE product_id = ?', [sugar.id])) as unknown as [{ s: string }[]];
    expect(sum.s).toBe('50.000'); // batches agree with the stock figure

    const soapOrder = await order(rahul, soap.id, '2');
    await move(shop.ownerToken, soapOrder.body.id, 'ACCEPTED');
    expect((await pack(shop.ownerToken, soapOrder.body.id, soap.id, '2.001')).body.error.code).toBe('NOT_WEIGHED');

    const done = await order(rahul, sugar.id, '1');
    for (const s of ['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'COMPLETED']) await move(shop.ownerToken, done.body.id, s);
    expect((await pack(shop.ownerToken, done.body.id, sugar.id, '1.005')).body.error.code).toBe('NOT_PACKABLE');
    expect((await pack(rahul, done.body.id, sugar.id, '1.005')).status).toBe(403);
  });
});

describe('assigning orders to staff', () => {
  beforeEach(resetDb);

  it('picks the staff member with the fewest open orders; ties go to whoever waited longest', () => {
    const w = (userId: number, role: 'SHOP_STAFF' | 'SHOP_MANAGER' | 'SHOP_OWNER', openOrders: number) => ({ userId, name: `U${userId}`, role, openOrders, lastAssignedAt: null });
    // Already sorted least busy first by the query; managers only when there's no staff.
    expect(pickLeastBusy([w(1, 'SHOP_OWNER', 0), w(3, 'SHOP_STAFF', 1), w(2, 'SHOP_STAFF', 4)])?.userId).toBe(3);
    expect(pickLeastBusy([w(1, 'SHOP_OWNER', 0), w(5, 'SHOP_MANAGER', 2)])?.userId).toBe(5);
    expect(pickLeastBusy([w(1, 'SHOP_OWNER', 0)])).toBeNull();
  });

  it('the example: X has 4 open orders, Y has 1, so the next order goes to Y automatically, and Y is told', async () => {
    const shop = await buildShop('ASGA');
    const x = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980001');
    const y = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980002');
    const xId = await userIdOf('9100980001');
    const yId = await userIdOf('9100980002');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', openingStock: '100' });
    const rahul = await registerCustomer('ASGA', '9200980001');

    // Off by default: nobody gets it.
    const first = await order(rahul, sugar.id, '1');
    expect((await request(app).get(`/api/v1/orders/${first.body.id}`).set(as(shop.ownerToken))).body.assignedTo).toBeNull();

    // Set the scene by hand: 4 for X, 1 for Y.
    const ids: number[] = [first.body.id];
    for (let i = 0; i < 4; i++) ids.push((await order(rahul, sugar.id, '1')).body.id);
    for (const id of ids.slice(0, 4)) await request(app).patch(`/api/v1/orders/${id}/assign`).set(as(shop.ownerToken)).send({ userId: xId });
    await request(app).patch(`/api/v1/orders/${ids[4]}/assign`).set(as(shop.ownerToken)).send({ userId: yId });
    const load = (await request(app).get('/api/v1/orders/workload').set(as(shop.ownerToken))).body.data;
    expect(load.find((m: { userId: number }) => m.userId === xId)).toMatchObject({ openOrders: 4, suggested: false });
    expect(load.find((m: { userId: number }) => m.userId === yId)).toMatchObject({ openOrders: 1, suggested: true });

    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ autoAssignOrders: true });
    const next = await order(rahul, sugar.id, '1');
    const seen = await request(app).get(`/api/v1/orders/${next.body.id}`).set(as(shop.ownerToken));
    expect(seen.body.assignedTo).toMatchObject({ userId: yId, name: 'Test SHOP_STAFF' });

    // Y (and only Y) gets a notification; X's list shows only X's orders when asking for "mine".
    await new Promise((r) => setTimeout(r, 300)); // notifications are written just after the order
    const yNotes = (await request(app).get('/api/v1/notifications').set(as(y))).body.data;
    expect(yNotes.find((n: { type: string }) => n.type === 'ORDER_ASSIGNED')).toMatchObject({ forYouOnly: true, title: 'Order assigned to you' });
    // X got notes for the four the owner gave X by hand, but not for this one.
    const xNotes = (await request(app).get('/api/v1/notifications').set(as(x))).body.data as { type: string; message: string }[];
    expect(xNotes.filter((n) => n.type === 'ORDER_ASSIGNED')).toHaveLength(4);
    expect(xNotes.some((n) => n.type === 'ORDER_ASSIGNED' && n.message.includes(next.body.orderNumber))).toBe(false);
    expect(yNotes.find((n: { type: string }) => n.type === 'ORDER_ASSIGNED').message).toContain(next.body.orderNumber);
    const xMine = (await request(app).get('/api/v1/orders?assigned=me').set(as(x))).body.data;
    expect(xMine).toHaveLength(4);
    expect(xMine.every((o: { assignedTo: { userId: number } }) => o.assignedTo.userId === xId)).toBe(true);

    // Y now has 2, X 4: the one after goes to Y again; then they'd be level only after more orders.
    const after = await order(rahul, sugar.id, '1');
    expect((await request(app).get(`/api/v1/orders/${after.body.id}`).set(as(shop.ownerToken))).body.assignedTo.userId).toBe(yId);
  });

  it('staff can take an unassigned order for themselves, but not someone else’s, and can’t assign others', async () => {
    const shop = await buildShop('ASGB');
    const x = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980003');
    const y = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980004');
    const xId = await userIdOf('9100980003');
    const yId = await userIdOf('9100980004');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', openingStock: '100' });
    const rahul = await registerCustomer('ASGB', '9200980002');
    const o = (await order(rahul, sugar.id, '1')).body.id;

    expect((await request(app).get('/api/v1/orders?assigned=none').set(as(x))).body.data).toHaveLength(1);
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(x)).send({ userId: yId })).status).toBe(403);
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(x)).send({ userId: xId })).body.assignedTo.userId).toBe(xId);
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(y)).send({ userId: yId })).body.error.code).toBe('ALREADY_ASSIGNED');
    // The owner can move it, and a customer can't touch any of this.
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(shop.ownerToken)).send({ userId: yId })).body.assignedTo.userId).toBe(yId);
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(rahul)).send({ userId: null })).status).toBe(403);
    expect((await request(app).get('/api/v1/orders/workload').set(as(rahul))).status).toBe(403);
    // Finished orders stay with whoever handled them.
    for (const s of ['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'COMPLETED']) await move(y, o, s);
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(shop.ownerToken)).send({ userId: xId })).body.error.code).toBe('ORDER_CLOSED');
  });

  it('only real, active members of this shop can be given an order', async () => {
    const shop = await buildShop('ASGC');
    const other = await buildShop('ASGD');
    await createShopUser(other.shopId, 'SHOP_STAFF', '9100980005');
    const outsider = await userIdOf('9100980005');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', openingStock: '100' });
    const rahul = await registerCustomer('ASGC', '9200980003');
    const o = (await order(rahul, sugar.id, '1')).body.id;
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(shop.ownerToken)).send({ userId: outsider })).status).toBe(404);
    expect((await request(app).patch(`/api/v1/orders/${o}/assign`).set(as(other.ownerToken)).send({ userId: outsider })).status).toBe(404);
  });

  it('removing a staff member gives their open orders to the least busy colleague (or back to nobody)', async () => {
    const shop = await buildShop('ASGE');
    await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980006');
    await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980007');
    const xId = await userIdOf('9100980006');
    const yId = await userIdOf('9100980007');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', openingStock: '100' });
    const rahul = await registerCustomer('ASGE', '9200980004');
    const a = (await order(rahul, sugar.id, '1')).body.id;
    const b = (await order(rahul, sugar.id, '1')).body.id;
    for (const id of [a, b]) await request(app).patch(`/api/v1/orders/${id}/assign`).set(as(shop.ownerToken)).send({ userId: xId });

    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ autoAssignOrders: true });
    await request(app).patch(`/api/v1/team/${xId}`).set(as(shop.ownerToken)).send({ status: 'INACTIVE' });
    for (const id of [a, b]) expect((await request(app).get(`/api/v1/orders/${id}`).set(as(shop.ownerToken))).body.assignedTo.userId).toBe(yId);

    await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ autoAssignOrders: false });
    await request(app).patch(`/api/v1/team/${yId}`).set(as(shop.ownerToken)).send({ status: 'INACTIVE' });
    for (const id of [a, b]) expect((await request(app).get(`/api/v1/orders/${id}`).set(as(shop.ownerToken))).body.assignedTo).toBeNull();
  });

  it('a counter order belongs to the person who made it; shop settings validate', async () => {
    const shop = await buildShop('ASGF');
    const x = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100980008');
    const xId = await userIdOf('9100980008');
    const sugar = await createProduct(shop.ownerToken, { name: 'Sugar', unit: 'KG', openingStock: '100' });
    const sale = await request(app).post('/api/v1/orders/counter').set(as(x)).send({ items: [{ productId: sugar.id, quantity: '1' }], paidNow: false });
    expect((await request(app).get(`/api/v1/orders/${sale.body.id}`).set(as(shop.ownerToken))).body.assignedTo.userId).toBe(xId);
    expect((await request(app).patch('/api/v1/shops/me').set(as(shop.ownerToken)).send({ weighTolerancePercent: '50' })).status).toBe(400);
    expect((await request(app).patch('/api/v1/shops/me').set(as(x)).send({ autoAssignOrders: true })).status).toBe(403);
    const me = await request(app).get('/api/v1/shops/me').set(as(shop.ownerToken));
    expect(me.body).toMatchObject({ weighTolerancePercent: '1.00', autoAssignOrders: false });
  });
});

describe('an order given out automatically is on that staff member\'s list', () => {
  beforeEach(resetDb);

  it('after the customer orders and the owner accepts, it is under the staff member\'s "Mine"', async () => {
    const shop = await buildShop('AUTOV');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100950001');
    const other = await createShopUser(shop.shopId, 'SHOP_STAFF', '9100950002');
    await request(app).patch('/api/v1/shops/me').set({ Authorization: `Bearer ${shop.ownerToken}` }).send({ autoAssignOrders: true });
    const p = await createProduct(shop.ownerToken, { openingStock: '50' });
    const cust = await registerCustomer('AUTOV', '9822950001');
    const o = await request(app).post('/api/v1/orders').set({ Authorization: `Bearer ${cust}` }).send({ items: [{ productId: p.id, quantity: '1' }], paymentMethod: 'CASH' });
    await request(app).patch(`/api/v1/orders/${o.body.id}/status`).set({ Authorization: `Bearer ${shop.ownerToken}` }).send({ status: 'ACCEPTED' });

    const owner = await request(app).get(`/api/v1/orders/${o.body.id}`).set({ Authorization: `Bearer ${shop.ownerToken}` });
    const who = owner.body.assignedTo.userId as number;
    const [mineToken, otherToken] = who === (await request(app).get('/api/v1/team').set({ Authorization: `Bearer ${shop.ownerToken}` })).body.data.find((m: { mobile: string }) => m.mobile === '9100950001').userId ? [staff, other] : [other, staff];

    const mine = await request(app).get('/api/v1/orders').query({ assigned: 'me' }).set({ Authorization: `Bearer ${mineToken}` });
    expect(mine.body.data.map((x: { id: number }) => x.id)).toEqual([o.body.id]);
    expect(mine.body.data[0].status).toBe('ACCEPTED');
    // The other staff member doesn't have it under "Mine".
    expect((await request(app).get('/api/v1/orders').query({ assigned: 'me' }).set({ Authorization: `Bearer ${otherToken}` })).body.data).toHaveLength(0);
  });
});
