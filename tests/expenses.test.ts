import request from 'supertest';
import { pool } from '../src/config/database';
import { remindDueBills } from '../src/modules/expenses/service';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createProduct, createShopUser, registerCustomer } from './fixtures';

afterAll(closeDb);

const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const today = async () => ((await pool.query("SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS d")) as unknown as [{ d: string }[]])[0][0].d;
const thisMonth = async () => (await today()).slice(0, 7);
const lastMonth = async () =>
  ((await pool.query("SELECT to_char(CURRENT_DATE - INTERVAL '1 month', 'YYYY-MM') AS m")) as unknown as [{ m: string }[]])[0][0].m;
const add = (t: string, body: object) => request(app).post('/api/v1/expenses').set(as(t)).send(body);
const month = (t: string, m?: string) => request(app).get('/api/v1/expenses').query(m ? { month: m } : {}).set(as(t));
const wait = () => new Promise((r) => setTimeout(r, 300));

describe('expenses', () => {
  beforeEach(resetDb);

  it('records expenses and totals them by category against last month', async () => {
    const shop = await buildShop('EXA');
    const lm = await lastMonth();
    expect((await add(shop.ownerToken, { category: 'Electricity bill', amount: '1840', method: 'UPI' })).status).toBe(201);
    await add(shop.ownerToken, { category: 'Tea and snacks', amount: '60', method: 'CASH', note: 'Chai for the team' });
    await add(shop.ownerToken, { category: 'Tea and snacks', amount: '40.50', method: 'CASH' });
    await add(shop.ownerToken, { category: 'Electricity bill', amount: '1500', method: 'UPI', paidOn: `${lm}-08` });

    const r = await month(shop.ownerToken);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ month: await thisMonth(), total: '1940.50', lastMonthTotal: '1500.00', change: '440.50' });
    expect(r.body.expenses).toHaveLength(3);
    expect(r.body.expenses.find((e: { note: string }) => e.note === 'Chai for the team')).toMatchObject({ amount: '60.00', method: 'CASH', paidOn: await today(), recordedBy: 'Owner' });
    expect(r.body.byCategory).toEqual([
      { category: 'Electricity bill', total: '1840.00', count: 1, lastMonth: '1500.00' },
      { category: 'Tea and snacks', total: '100.50', count: 2, lastMonth: '0.00' },
    ]);
    expect((await month(shop.ownerToken, lm)).body.total).toBe('1500.00');
  });

  it('checks what is typed', async () => {
    const shop = await buildShop('EXB');
    expect((await add(shop.ownerToken, { category: '', amount: '10', method: 'CASH' })).status).toBe(400);
    expect((await add(shop.ownerToken, { category: 'Rent', amount: '0', method: 'CASH' })).status).toBe(400);
    expect((await add(shop.ownerToken, { category: 'Rent', amount: 'abc', method: 'CASH' })).status).toBe(400);
    expect((await add(shop.ownerToken, { category: 'Rent', amount: '10', method: 'CHEQUE' })).status).toBe(400);
    const future = await add(shop.ownerToken, { category: 'Rent', amount: '10', method: 'CASH', paidOn: '2099-01-01' });
    expect(future.status).toBe(400);
    expect(future.body.error.code).toBe('FUTURE_DATE');
  });

  it('can be corrected and removed; removing keeps it out of the totals', async () => {
    const shop = await buildShop('EXC');
    const e = await add(shop.ownerToken, { category: 'Repairs', amount: '500', method: 'CASH' });
    const fixed = await request(app).patch(`/api/v1/expenses/${e.body.id}`).set(as(shop.ownerToken)).send({ amount: '450', note: 'Fan repair' });
    expect(fixed.body).toMatchObject({ amount: '450.00', note: 'Fan repair', category: 'Repairs' });
    expect((await request(app).delete(`/api/v1/expenses/${e.body.id}`).set(as(shop.ownerToken))).status).toBe(204);
    expect((await month(shop.ownerToken)).body.total).toBe('0.00');
    const [audit] = await pool.query("SELECT action FROM audit_logs WHERE entity_type = 'EXPENSE' ORDER BY id");
    expect((audit as { action: string }[]).map((a) => a.action)).toEqual(['EXPENSE_ADDED', 'EXPENSE_UPDATED', 'EXPENSE_REMOVED']);
  });

  it('owner and managers only; each shop sees only its own', async () => {
    const a = await buildShop('EXD');
    const b = await buildShop('EXE');
    const manager = await createShopUser(a.shopId, 'SHOP_MANAGER', '9101000001');
    const staff = await createShopUser(a.shopId, 'SHOP_STAFF', '9101000002');
    const cust = await registerCustomer('EXD', '9822100001');
    expect((await add(manager, { category: 'Rent', amount: '9000', method: 'BANK' })).status).toBe(201);
    expect((await month(staff)).status).toBe(403);
    expect((await add(staff, { category: 'Rent', amount: '1', method: 'CASH' })).status).toBe(403);
    expect((await month(cust)).status).toBe(403);
    expect((await month(b.ownerToken)).body.total).toBe('0.00');
    const id = (await month(a.ownerToken)).body.expenses[0].id;
    expect((await request(app).patch(`/api/v1/expenses/${id}`).set(as(b.ownerToken)).send({ amount: '1' })).status).toBe(404);
    expect((await request(app).delete(`/api/v1/expenses/${id}`).set(as(b.ownerToken))).status).toBe(404);
  });
});

describe('monthly bills', () => {
  beforeEach(resetDb);

  const addBill = (t: string, body: object) => request(app).post('/api/v1/expenses/bills').set(as(t)).send(body);
  const backdate = (id: number) => pool.query("UPDATE recurring_bills SET created_at = now() - INTERVAL '3 months' WHERE id = ?", [id]);

  it('show as due each month until paid; paying records the expense once per month', async () => {
    const shop = await buildShop('EXF');
    const rent = await addBill(shop.ownerToken, { name: 'Shop rent', category: 'Rent', amount: '15000', dayOfMonth: 1, method: 'BANK' });
    const light = await addBill(shop.ownerToken, { name: 'MSEB electricity', category: 'Electricity bill', dayOfMonth: 28 }); // amount changes
    expect(rent.status).toBe(201);
    await backdate(rent.body.id);
    await backdate(light.body.id);
    const m = await thisMonth();

    const due = (await month(shop.ownerToken)).body.due;
    expect(due.map((d: { name: string }) => d.name)).toEqual(['Shop rent', 'MSEB electricity']);
    expect(due[0]).toMatchObject({ amount: '15000.00', dueOn: `${m}-01`, method: 'BANK' });
    expect(['LATE', 'TODAY']).toContain(due[0].state);
    expect(due[1].amount).toBeNull();

    const pay = await request(app).post(`/api/v1/expenses/bills/${rent.body.id}/pay`).set(as(shop.ownerToken)).send({ month: m, amount: '15000', method: 'BANK' });
    expect(pay.status).toBe(201);
    expect(pay.body).toMatchObject({ category: 'Rent', note: 'Shop rent', billId: rent.body.id, billMonth: m });
    const again = await request(app).post(`/api/v1/expenses/bills/${rent.body.id}/pay`).set(as(shop.ownerToken)).send({ month: m, amount: '15000', method: 'BANK' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/already paid/);

    const after = (await month(shop.ownerToken)).body;
    expect(after.due.map((d: { name: string }) => d.name)).toEqual(['MSEB electricity']);
    expect(after.total).toBe('15000.00');

    // Removing the payment makes it due again.
    await request(app).delete(`/api/v1/expenses/${pay.body.id}`).set(as(shop.ownerToken));
    expect((await month(shop.ownerToken)).body.due).toHaveLength(2);
    // Last month is also due (it was added 3 months ago).
    expect((await month(shop.ownerToken, await lastMonth())).body.due).toHaveLength(2);
  });

  it('a bill added after its day this month starts next month; a stopped bill is never due', async () => {
    const shop = await buildShop('EXG');
    const d = Number((await today()).slice(8, 10));
    const passed = await addBill(shop.ownerToken, { name: 'WiFi', category: 'Internet / WiFi', amount: '600', dayOfMonth: 1 });
    const due = (await month(shop.ownerToken)).body.due as { name: string }[];
    if (d > 1) expect(due.map((x) => x.name)).not.toContain('WiFi');
    const stopped = await addBill(shop.ownerToken, { name: 'Old phone', category: 'Mobile recharge', amount: '299', dayOfMonth: 28 });
    await backdate(stopped.body.id);
    await request(app).patch(`/api/v1/expenses/bills/${stopped.body.id}`).set(as(shop.ownerToken)).send({ active: false });
    expect(((await month(shop.ownerToken)).body.due as { name: string }[]).map((x) => x.name)).not.toContain('Old phone');
    const bills = (await request(app).get('/api/v1/expenses/bills').set(as(shop.ownerToken))).body.data;
    expect(bills.map((b: { name: string; active: boolean }) => [b.name, b.active])).toEqual([['WiFi', true], ['Old phone', false]]);
    expect(passed.status).toBe(201);
    expect((await addBill(shop.ownerToken, { name: 'X', category: 'Rent', dayOfMonth: 31 })).status).toBe(400);
  });

  it('reminds the owner and managers once a month on the day, not staff, and not when paid', async () => {
    const shop = await buildShop('EXH');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9101000011');
    const staff = await createShopUser(shop.shopId, 'SHOP_STAFF', '9101000012');
    const rent = await addBill(shop.ownerToken, { name: 'Shop rent', category: 'Rent', amount: '15000', dayOfMonth: 1 });
    const paid = await addBill(shop.ownerToken, { name: 'WiFi', category: 'Internet / WiFi', amount: '600', dayOfMonth: 1 });
    await backdate(rent.body.id);
    await backdate(paid.body.id);
    await request(app).post(`/api/v1/expenses/bills/${paid.body.id}/pay`).set(as(shop.ownerToken)).send({ month: await thisMonth(), amount: '600', method: 'UPI' });

    expect(await remindDueBills()).toBe(1);
    expect(await remindDueBills()).toBe(0); // once a month
    await wait();
    const notes = async (t: string) => ((await request(app).get('/api/v1/notifications').set(as(t))).body.data as { type: string; message: string }[]).filter((n) => n.type === 'BILL_DUE');
    expect((await notes(shop.ownerToken))[0].message).toContain('Shop rent (₹15000.00) is due');
    expect(await notes(manager)).toHaveLength(1);
    expect(await notes(staff)).toHaveLength(0);
  });
});

describe('net profit', () => {
  beforeEach(resetDb);

  it('profit on goods, minus expenses, minus salaries paid (owner); managers see it without salaries', async () => {
    const shop = await buildShop('EXN');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9101000021');
    const [[{ id: managerId }]] = (await pool.query("SELECT id FROM users WHERE mobile = '9101000021'")) as unknown as [{ id: number }[]];
    const p = await createProduct(shop.ownerToken, { unit: 'PIECE', purchasePrice: '80.00', sellingPrice: '100.00', openingStock: '50' });
    await request(app).post('/api/v1/orders/counter').set(as(shop.ownerToken)).send({ items: [{ productId: p.id, quantity: '10' }], paidNow: true }); // profit 200
    await add(shop.ownerToken, { category: 'Electricity bill', amount: '50', method: 'UPI' });
    await add(shop.ownerToken, { category: 'Tea and snacks', amount: '20', method: 'CASH' });
    const m = await thisMonth();
    await request(app).post(`/api/v1/team/${managerId}/payments`).set(as(shop.ownerToken)).send({ month: m, kind: 'ADVANCE', amount: '100', method: 'CASH', paidOn: await today() });
    await request(app).post(`/api/v1/team/${managerId}/payments`).set(as(shop.ownerToken)).send({ month: m, kind: 'DEDUCTION', amount: '30' }); // not money paid

    const owner = (await request(app).get('/api/v1/reports/profit').set(as(shop.ownerToken))).body.totals;
    expect(owner).toMatchObject({ profit: '200.00', expenses: '70.00', salariesPaid: '100.00', profitAfterExpenses: '130.00', netProfit: '30.00' });
    const mgr = (await request(app).get('/api/v1/reports/profit').set(as(manager))).body.totals;
    expect(mgr).toMatchObject({ profit: '200.00', expenses: '70.00', salariesPaid: null, profitAfterExpenses: '130.00', netProfit: null });

    const dash = (await request(app).get('/api/v1/reports/dashboard').set(as(shop.ownerToken))).body.thisMonth;
    expect(dash).toMatchObject({ sales: '1000.00', profit: '200.00', expenses: '70.00', salariesPaid: '100.00', netProfit: '30.00' });
    expect((await request(app).get('/api/v1/reports/dashboard').set(as(manager))).body.thisMonth.netProfit).toBeNull();

    // A date range outside this month has none of it.
    const old = (await request(app).get('/api/v1/reports/profit').query({ dateFrom: '2020-01-01', dateTo: '2020-01-31' }).set(as(shop.ownerToken))).body.totals;
    expect(old).toMatchObject({ expenses: '0.00', salariesPaid: '0.00', netProfit: '0.00' });
  });
});
