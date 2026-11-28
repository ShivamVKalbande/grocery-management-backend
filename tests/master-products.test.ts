import request from 'supertest';
import { app, closeDb, resetDb } from './helpers';
import { buildShop, registerCustomer } from './fixtures';
import { pool } from '../src/config/database';
import { hashPassword } from '../src/utils/password';

const as = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeEach(resetDb);
afterAll(closeDb);

async function adminToken(): Promise<string> {
  await pool.query("INSERT INTO users (name, mobile, password_hash, is_platform_admin) VALUES ('Admin', '9000000099', :h, TRUE)", { h: await hashPassword('adminpass123') });
  return (await request(app).post('/api/v1/auth/login').send({ mobile: '9000000099', password: 'adminpass123' })).body.accessToken;
}
const adminAdd = (admin: string, body: object) => request(app).post('/api/v1/master-products/admin').set(as(admin)).send({ unit: 'PIECE', ...body });
const list = async (token: string, q = '') => (await request(app).get(`/api/v1/master-products?${q}`).set(as(token))).body;
const pick = (token: string, items: object[]) => request(app).post('/api/v1/products/from-master').set(as(token)).send({ items });

describe('Master product list', () => {
  it('the admin adds items (details only); every shop sees them and adds its own price and stock', async () => {
    const admin = await adminToken();
    const salt = (await adminAdd(admin, { name: 'Tata Salt', sizeLabel: '1 kg', nameMr: 'टाटा मीठ', nameHi: 'टाटा नमक', brand: 'Tata', categoryName: 'Grocery', keywords: 'salt, namak' })).body;
    expect(salt).toMatchObject({ status: 'APPROVED', name: 'Tata Salt', sizeLabel: '1 kg' });
    expect(salt).not.toHaveProperty('sellingPrice');

    const shiv = await buildShop('MPA');
    const ganesh = await buildShop('MPB');
    expect((await list(shiv.ownerToken)).data.map((m: { name: string }) => m.name)).toEqual(['Tata Salt']);

    const added = await pick(shiv.ownerToken, [{ masterProductId: salt.id, mrp: '28.00', purchasePrice: '22.00', sellingPrice: '26.00', openingStock: '40', minStockThreshold: '5' }]);
    expect(added.status).toBe(201);
    const p = added.body.data[0];
    expect(p).toMatchObject({ name: 'Tata Salt', nameMr: 'टाटा मीठ', sizeLabel: '1 kg', unit: 'PIECE', masterProductId: salt.id, sellingPrice: '26.00', mrp: '28.00', currentStock: '40.000', productCode: 'TATA-SALT-1-KG' });
    // The category is the shop's own, created from the master item's category name.
    const cats = (await request(app).get('/api/v1/categories').set(as(shiv.ownerToken))).body;
    expect((cats.data ?? cats).map((c: { name: string }) => c.name)).toEqual(['Grocery']);

    // Ganesh adds the same item at its own price; neither shop sees the other's price.
    await pick(ganesh.ownerToken, [{ masterProductId: salt.id, purchasePrice: '21.00', sellingPrice: '25.00', openingStock: '10' }]);
    expect((await list(shiv.ownerToken)).data[0].myProductId).toBe(p.id);
    const shivProducts = (await request(app).get('/api/v1/products').set(as(shiv.ownerToken))).body.data;
    expect(shivProducts.map((x: { sellingPrice: string }) => x.sellingPrice)).toEqual(['26.00']);

    // The same item twice, or a price above the MRP, is refused and nothing is added.
    const again = await pick(shiv.ownerToken, [{ masterProductId: salt.id, purchasePrice: '1.00', sellingPrice: '2.00' }]);
    expect(again.status).toBe(400);
    expect(again.body.error.message).toMatch(/already in your shop/);
    const salt2 = (await adminAdd(admin, { name: 'Tata Salt', sizeLabel: '500 g' })).body;
    expect((await pick(ganesh.ownerToken, [{ masterProductId: salt2.id, mrp: '12.00', purchasePrice: '10.00', sellingPrice: '14.00' }])).body.error.code).toBe('CANNOT_ADD');

    // Customers never see the master list.
    const rahul = await registerCustomer('MPA', '9200770001');
    expect((await request(app).get('/api/v1/master-products').set(as(rahul))).status).toBe(403);
  });

  it('a shop suggestion: that shop uses it at once, others only after approval; a rejected one shows the reason', async () => {
    const admin = await adminToken();
    const shiv = await buildShop('MPC');
    const ganesh = await buildShop('MPD');
    const s = await request(app).post('/api/v1/master-products').set(as(shiv.staffToken ?? shiv.ownerToken)).send({ name: 'Kolhapuri Gul', unit: 'KG', nameMr: 'कोल्हापुरी गूळ', categoryName: 'Grocery' });
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ status: 'PENDING', mine: true });

    expect((await list(shiv.ownerToken)).data.map((m: { name: string; status: string }) => `${m.name}:${m.status}`)).toEqual(['Kolhapuri Gul:PENDING']);
    expect((await list(ganesh.ownerToken)).data).toEqual([]);
    expect((await pick(shiv.ownerToken, [{ masterProductId: s.body.id, purchasePrice: '60.00', sellingPrice: '70.00', openingStock: '25' }])).status).toBe(201);
    expect((await pick(ganesh.ownerToken, [{ masterProductId: s.body.id, purchasePrice: '60.00', sellingPrice: '70.00' }])).status).toBe(400);

    // The shop can fix its own suggestion until it's approved; the fix reaches its product.
    await request(app).put(`/api/v1/master-products/${s.body.id}`).set(as(shiv.ownerToken)).send({ nameHi: 'कोल्हापुरी गुड़' });
    expect((await request(app).get('/api/v1/products').set(as(shiv.ownerToken))).body.data[0].nameHi).toBe('कोल्हापुरी गुड़');

    const queue = (await request(app).get('/api/v1/master-products/admin?status=PENDING').set(as(admin))).body;
    expect(queue).toMatchObject({ waitingForApproval: 1, data: [{ name: 'Kolhapuri Gul', createdByShop: { name: expect.any(String) }, usedByShops: 1 }] });

    const rejected = await request(app).post(`/api/v1/master-products/admin/${s.body.id}/reject`).set(as(admin)).send({ reason: 'Please add the pack size' });
    expect(rejected.body).toMatchObject({ status: 'REJECTED', rejectReason: 'Please add the pack size' });
    expect((await list(shiv.ownerToken)).data[0]).toMatchObject({ status: 'REJECTED', rejectReason: 'Please add the pack size' });
    // Fixing it sends it back for review.
    const fixed = await request(app).put(`/api/v1/master-products/${s.body.id}`).set(as(shiv.ownerToken)).send({ sizeLabel: '1 kg' });
    expect(fixed.body).toMatchObject({ status: 'PENDING', sizeLabel: '1 kg' });
    expect((await request(app).post(`/api/v1/master-products/admin/${s.body.id}/approve`).set(as(admin))).body.status).toBe('APPROVED');
    expect((await list(ganesh.ownerToken)).data.map((m: { name: string }) => m.name)).toEqual(['Kolhapuri Gul']);
    // Approved: only the admin can change it now.
    expect((await request(app).put(`/api/v1/master-products/${s.body.id}`).set(as(shiv.ownerToken)).send({ name: 'X' })).status).toBe(409);
    // Shop products follow the size from the master item.
    expect((await request(app).get('/api/v1/products').set(as(shiv.ownerToken))).body.data[0].sizeLabel).toBe('1 kg');
  });

  it('admin fixes reach every shop; shops can’t rename a master item themselves', async () => {
    const admin = await adminToken();
    const item = (await adminAdd(admin, { name: 'Parle G', sizeLabel: '80 g', nameMr: 'पार्ले जी' })).body;
    const shiv = await buildShop('MPE');
    const ganesh = await buildShop('MPF');
    const a = (await pick(shiv.ownerToken, [{ masterProductId: item.id, purchasePrice: '4.00', sellingPrice: '5.00' }])).body.data[0];
    await pick(ganesh.ownerToken, [{ masterProductId: item.id, purchasePrice: '4.00', sellingPrice: '5.00' }]);

    await request(app).put(`/api/v1/master-products/admin/${item.id}`).set(as(admin)).send({ name: 'Parle-G Gold', nameMr: 'पार्ले-जी गोल्ड' });
    for (const shop of [shiv, ganesh]) {
      expect((await request(app).get('/api/v1/products').set(as(shop.ownerToken))).body.data[0]).toMatchObject({ name: 'Parle-G Gold', nameMr: 'पार्ले-जी गोल्ड' });
    }
    const edited = await request(app).put(`/api/v1/products/${a.id}`).set(as(shiv.ownerToken)).send({ name: 'My biscuits', sellingPrice: '6.00' });
    expect(edited.body).toMatchObject({ name: 'Parle-G Gold', sellingPrice: '6.00' });
    // The unit can't change once shops stock it.
    expect((await request(app).put(`/api/v1/master-products/admin/${item.id}`).set(as(admin)).send({ unit: 'KG' })).body.error.code).toBe('UNIT_IN_USE');
    expect((await request(app).delete(`/api/v1/master-products/admin/${item.id}`).set(as(admin))).status).toBe(409);
  });

  it('sizes: a master size goes under the shop’s own product for the main item', async () => {
    const admin = await adminToken();
    const lux = (await adminAdd(admin, { name: 'Lux Soap', sizeLabel: '100 g', nameMr: 'लक्स साबण', categoryName: 'Personal Care' })).body;
    const lux200 = (await adminAdd(admin, { name: 'ignored', sizeOf: lux.id, sizeLabel: '200 g' })).body;
    expect(lux200).toMatchObject({ name: 'Lux Soap', nameMr: 'लक्स साबण', sizeOf: lux.id, categoryName: 'Personal Care' });
    expect((await adminAdd(admin, { name: 'Lux Soap', sizeOf: lux.id })).body.error.code).toBe('SIZE_REQUIRED');

    const shop = await buildShop('MPG');
    const res = await pick(shop.ownerToken, [
      { masterProductId: lux200.id, mrp: '65.00', purchasePrice: '54.00', sellingPrice: '62.00', openingStock: '12' },
      { masterProductId: lux.id, mrp: '35.00', purchasePrice: '28.00', sellingPrice: '33.00', openingStock: '24' },
    ]);
    expect(res.status).toBe(201);
    const [main, size] = res.body.data;
    expect(main).toMatchObject({ sizeLabel: '100 g', sizeOf: null });
    expect(size).toMatchObject({ sizeLabel: '200 g', sizeOf: main.id });

    const rahul = await registerCustomer('MPG', '9200770002');
    const card = (await request(app).get('/api/v1/products').set(as(rahul))).body.data[0];
    expect(card.sizes.map((s: { sizeLabel: string }) => s.sizeLabel)).toEqual(['100 g', '200 g']);
  });

  it('duplicates: a suggestion matching an approved item is stopped, or merged by the admin', async () => {
    const admin = await adminToken();
    const salt = (await adminAdd(admin, { name: 'Tata Salt', sizeLabel: '1 kg' })).body;
    const shop = await buildShop('MPH');
    const dupe = await request(app).post('/api/v1/master-products').set(as(shop.ownerToken)).send({ name: 'tata salt', sizeLabel: '1 KG', unit: 'PIECE' });
    expect(dupe.status).toBe(409);
    expect(dupe.body.error).toMatchObject({ code: 'MASTER_EXISTS', details: { existingId: salt.id } });

    // A slightly different spelling gets through as a suggestion; the admin merges it into the real one.
    const s = (await request(app).post('/api/v1/master-products').set(as(shop.ownerToken)).send({ name: 'Tata Salt', sizeLabel: '1kg', unit: 'PIECE' })).body;
    await pick(shop.ownerToken, [{ masterProductId: s.id, purchasePrice: '22.00', sellingPrice: '26.00' }]);
    const queue = (await request(app).get('/api/v1/master-products/admin?status=PENDING').set(as(admin))).body;
    expect(queue.data[0].similar.map((x: { id: number }) => x.id)).toEqual([salt.id]);
    const merged = await request(app).post(`/api/v1/master-products/admin/${s.id}/merge`).set(as(admin)).send({ intoId: salt.id });
    expect(merged.status).toBe(200);
    const mine = (await request(app).get('/api/v1/products').set(as(shop.ownerToken))).body.data[0];
    expect(mine).toMatchObject({ masterProductId: salt.id, sizeLabel: '1 kg', sellingPrice: '26.00' });
    expect((await list(shop.ownerToken)).data.map((m: { id: number }) => m.id)).toEqual([salt.id]);
  });

  it('CSV import: rows with one name become sizes; items already there are skipped', async () => {
    const admin = await adminToken();
    await adminAdd(admin, { name: 'Tata Salt', sizeLabel: '1 kg' });
    const csv = [
      'name,size,name_marathi,brand,category,unit,other_words',
      'Lux Soap,100 g,लक्स साबण,Lux,Personal Care,PIECE,soap',
      'Lux Soap,200 g,,,,PIECE,',
      'Tata Salt,1 kg,,,,PIECE,',
      'Tata Salt,500 g,,,,PIECE,',
      'Bad unit,,,,,BOX,',
    ].join('\n');
    const dry = (await request(app).post('/api/v1/master-products/admin/import').set(as(admin)).send({ csv })).body;
    expect(dry.summary).toEqual({ create: 3, skip: 1, errors: 1 });
    expect(dry.rows[4].errors[0]).toMatch(/unit/);

    const ok = (await request(app).post('/api/v1/master-products/admin/import').set(as(admin)).send({ csv: csv.split('\n').slice(0, 5).join('\n'), apply: true })).body;
    expect(ok).toMatchObject({ applied: true, summary: { create: 3, skip: 1, errors: 0 } });
    const all = (await request(app).get('/api/v1/master-products/admin?q=lux').set(as(admin))).body.data;
    expect(all.map((m: { sizeLabel: string; nameMr: string; sizeOf: number | null }) => [m.sizeLabel, m.nameMr, m.sizeOf === null])).toEqual([
      ['100 g', 'लक्स साबण', true],
      ['200 g', 'लक्स साबण', false],
    ]);
    const salts = (await request(app).get('/api/v1/master-products/admin?q=tata').set(as(admin))).body.data;
    expect(salts.map((m: { sizeLabel: string; sizeOf: number | null }) => [m.sizeLabel, m.sizeOf === null])).toEqual([['1 kg', true], ['500 g', false]]);

    const shop = await buildShop('MPI');
    expect((await request(app).get('/api/v1/master-products/admin').set(as(shop.ownerToken))).status).toBe(403);
  });
});
