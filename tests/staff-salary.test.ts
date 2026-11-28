import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, createShopUser } from './fixtures';

const as = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeEach(resetDb);
afterAll(closeDb);

async function teamWithStaff(code: string) {
  const shop = await buildShop(code);
  const ravi = await createShopUser(shop.shopId, 'SHOP_STAFF', `91008${code.charCodeAt(2)}01`.padEnd(10, '1').slice(0, 10));
  const team = (await request(app).get('/api/v1/team').set(as(shop.ownerToken))).body.data;
  const raviId = team.find((m: { role: string }) => m.role === 'SHOP_STAFF').userId as number;
  return { shop, ravi, raviId };
}

describe('Staff details and salary (owner only)', () => {
  it('keeps details and a salary history: a raise from a month leaves earlier months alone', async () => {
    const { shop, raviId } = await teamWithStaff('SLA');
    const base = `/api/v1/team/${raviId}`;
    const saved = await request(app).put(`${base}/profile`).set(as(shop.ownerToken)).send({
      joiningDate: '2026-04-01', address: 'Shivaji Nagar, Pune', emergencyContactName: 'Sunita', emergencyContactPhone: '9876543210', idProofType: 'Aadhaar', idProofNumber: 'XXXX-1234',
    });
    expect(saved.body.profile).toMatchObject({ joiningDate: '2026-04-01', emergencyContactName: 'Sunita', idProofType: 'Aadhaar' });
    expect((await request(app).put(`${base}/profile`).set(as(shop.ownerToken)).send({ emergencyContactPhone: '123' })).status).toBe(400);

    await request(app).post(`${base}/salary`).set(as(shop.ownerToken)).send({ monthlyAmount: '12000', effectiveFrom: '2026-04' });
    const raised = await request(app).post(`${base}/salary`).set(as(shop.ownerToken)).send({ monthlyAmount: '13500', effectiveFrom: '2026-10', note: 'Diwali raise' });
    expect(raised.body.salaryHistory.map((h: { monthlyAmount: string; effectiveFrom: string }) => `${h.effectiveFrom}:${h.monthlyAmount}`)).toEqual(['2026-10:13500.00', '2026-04:12000.00']);
    expect(raised.body.currentSalary).toBe('13500.00');

    const sept = (await request(app).get('/api/v1/team/salaries?month=2026-09').set(as(shop.ownerToken))).body;
    expect(sept.data[0]).toMatchObject({ salary: '12000.00', due: '12000.00', paid: '0.00', balance: '12000.00' });
    const oct = (await request(app).get('/api/v1/team/salaries?month=2026-10').set(as(shop.ownerToken))).body;
    expect(oct.data[0].salary).toBe('13500.00');
    const march = (await request(app).get('/api/v1/team/salaries?month=2026-03').set(as(shop.ownerToken))).body;
    expect(march.data[0]).toMatchObject({ salary: null, due: '0.00' });
  });

  it('a month of payments: advance, bonus, deduction, salary → what is still due', async () => {
    const { shop, raviId } = await teamWithStaff('SLB');
    const base = `/api/v1/team/${raviId}`;
    await request(app).post(`${base}/salary`).set(as(shop.ownerToken)).send({ monthlyAmount: '12000', effectiveFrom: '2026-01' });
    const pay = (body: object) => request(app).post(`${base}/payments`).set(as(shop.ownerToken)).send({ month: '2026-11', paidOn: '2026-11-10', ...body });

    expect((await pay({ kind: 'ADVANCE', amount: '2000', method: 'UPI', note: 'Medical' })).status).toBe(201);
    await pay({ kind: 'BONUS', amount: '1000', method: 'CASH', note: 'Diwali' });
    await pay({ kind: 'DEDUCTION', amount: '400', note: '1 day leave' });
    let month = (await pay({ kind: 'SALARY', amount: '8000', method: 'BANK', paidOn: '2026-12-01' })).body;
    // due = 12000 + 1000 − 400 = 12600; paid = 2000 + 8000 = 10000; balance 2600
    expect(month.summary).toMatchObject({ salary: '12000.00', bonus: '1000.00', deductions: '400.00', advances: '2000.00', salaryPaid: '8000.00', due: '12600.00', paid: '10000.00', balance: '2600.00' });
    expect(month.data.map((p: { kind: string; method: string | null }) => `${p.kind}:${p.method}`)).toEqual(['ADVANCE:UPI', 'BONUS:CASH', 'DEDUCTION:null', 'SALARY:BANK']);

    // Paying means saying how; a deduction doesn't.
    expect((await pay({ kind: 'SALARY', amount: '100' })).status).toBe(400);
    expect((await pay({ kind: 'SALARY', amount: '0', method: 'CASH' })).status).toBe(400);

    // Removing a mistaken entry.
    month = (await request(app).delete(`${base}/payments/${month.data[0].id}`).set(as(shop.ownerToken))).body;
    expect(month.summary.balance).toBe('4600.00');
    // Other months are separate.
    expect((await request(app).get(`${base}/payments?month=2026-10`).set(as(shop.ownerToken))).body.data).toEqual([]);

    const all = (await request(app).get('/api/v1/team/salaries?month=2026-11').set(as(shop.ownerToken))).body;
    expect(all.totals).toEqual({ due: '12600.00', paid: '8000.00', balance: '4600.00' });
  });

  it('only the owner, only their own staff', async () => {
    const { shop, ravi, raviId } = await teamWithStaff('SLC');
    const other = await teamWithStaff('SLD');
    const manager = await createShopUser(shop.shopId, 'SHOP_MANAGER', '9100661001');
    for (const token of [ravi, manager]) {
      expect((await request(app).get('/api/v1/team/salaries').set(as(token))).status).toBe(403);
      expect((await request(app).get(`/api/v1/team/${raviId}/details`).set(as(token))).status).toBe(403);
    }
    // Shop B's owner can't see or pay Shop A's staff.
    expect((await request(app).get(`/api/v1/team/${raviId}/details`).set(as(other.shop.ownerToken))).status).toBe(404);
    expect((await request(app).post(`/api/v1/team/${raviId}/payments`).set(as(other.shop.ownerToken)).send({ month: '2026-11', kind: 'ADVANCE', amount: '100', paidOn: '2026-11-01', method: 'CASH' })).status).toBe(404);
    // The owner isn't on the salary list.
    const list = (await request(app).get('/api/v1/team/salaries?month=2026-11').set(as(shop.ownerToken))).body.data;
    expect(list.map((r: { role: string }) => r.role).sort()).toEqual(['SHOP_MANAGER', 'SHOP_STAFF']);
  });
});
