/**
 * Edit and delete on Taxes: equipment, trips typed in by hand and bank rules, over the real router on migrated PostgreSQL.
 * Synthetic rows only; removed in afterEach.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.GATE_BANK_IMPORT = 'true';
jest.setTimeout(60000);

const describeOrSkip = process.env.DATABASE_URL ? describe : describe.skip;
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const NAME = 'Synthetic tax edit';

describeOrSkip('edit and delete on Taxes', () => {
  let db; let server; let baseUrl; let staff;

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/tax', require('../routes/admin-tax'));
    app.use(require('../middleware/errors').errorHandler);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/tax`;
    staff = await db('technicians').insert(['admin', 'technician'].map((role) => ({ name: `${NAME} ${role}`, role, employment_status: 'active', auth_token_version: 1 }))).returning('*');
  });
  afterEach(async () => {
    await db('equipment_register').where('name', 'like', `${NAME}%`).del();
    await db('mileage_log').where({ notes: NAME }).del();
    await db('tax_ledger_rules').where({ note: NAME }).del();
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await db('technicians').whereIn('id', staff.map(({ id }) => id)).del();
    await db.destroy();
  });

  const call = async (method, path, body, role = 'admin') => {
    const token = jwt.sign({ technicianId: staff.find((s) => s.role === role).id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
    const res = await fetch(baseUrl + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return [res.status, await res.json()];
  };

  describe('equipment', () => {
    const add = async (values) => {
      expect((await call('POST', '/equipment', { name: NAME, assetCategory: 'equipment', purchaseDate: '2026-08-29', purchaseCost: 1000, usefulLifeYears: 7, depreciationMethod: 'section_179', section179Elected: true, ...values }))[0]).toBe(200);
      return db('equipment_register').where({ name: NAME }).first();
    };
    const figures = async (id) => {
      const row = await db('equipment_register').where({ id }).first(db.raw('*, purchase_date::text as day, placed_in_service_date::text as in_service'));
      return [row.purchase_cost, row.section_179_elected, row.section_179_amount, row.accumulated_depreciation, row.current_book_value, row.day, row.in_service];
    };

    test('a new cost and date carry the election, the depreciation and the in-service day with them', async () => {
      const { id } = await add();
      expect(await call('PUT', `/equipment/${id}`, { purchaseCost: '1250.50', purchaseDate: '2026-08-30' })).toEqual([200, { success: true }]);
      expect(await figures(id)).toEqual(['1250.50', true, '1250.50', '1250.50', '0.00', '2026-08-30', '2026-08-30']);
    });

    test('leaving Section 179 gives the book value back, and an in-service day of its own stays', async () => {
      const { id } = await add();
      await db('equipment_register').where({ id }).update({ placed_in_service_date: '2026-10-01' });
      expect((await call('PUT', `/equipment/${id}`, { depreciationMethod: 'MACRS', purchaseDate: '2026-08-01' }))[0]).toBe(200);
      expect(await figures(id)).toEqual(['1000.00', false, null, '0.00', '1000.00', '2026-08-01', '2026-10-01']);
    });

    test('a new cost keeps depreciation already on the item, and a new name changes no figure', async () => {
      const { id } = await add({ depreciationMethod: 'MACRS', section179Elected: false });
      await db('equipment_register').where({ id }).update({ accumulated_depreciation: 300, current_book_value: 650 });
      expect((await call('PUT', `/equipment/${id}`, { name: `${NAME} renamed`, purchaseCost: '1000.00' }))[0]).toBe(200);
      expect((await figures(id)).slice(3, 5)).toEqual(['300.00', '650.00']);
      expect((await call('PUT', `/equipment/${id}`, { purchaseCost: 1200 }))[0]).toBe(200);
      expect((await figures(id)).slice(3, 5)).toEqual(['300.00', '900.00']);
    });

    test('a Section 179 election on part of the cost stays, whatever else is corrected', async () => {
      const { id } = await add({ depreciationMethod: 'MACRS', section179Elected: false, purchaseCost: 7000 });
      await db('equipment_register').where({ id }).update({ section_179_elected: true, section_179_amount: 2000, accumulated_depreciation: 2500, current_book_value: 4500 });
      expect((await call('PUT', `/equipment/${id}`, { purchaseCost: 7400, purchaseDate: '2026-08-30', depreciationMethod: 'MACRS' }))[0]).toBe(200);
      expect((await figures(id)).slice(0, 5)).toEqual(['7400.00', true, '2000.00', '2500.00', '4900.00']);
      expect((await call('PUT', `/equipment/${id}`, { purchaseCost: 1500 }))[0]).toBe(200);
      expect((await figures(id)).slice(0, 5)).toEqual(['1500.00', true, '1500.00', '1500.00', '0.00']);
      expect((await call('PUT', `/equipment/${id}`, { depreciationMethod: 'SL' }))[0]).toBe(200);
      expect((await figures(id)).slice(1, 5)).toEqual([false, null, '0.00', '1500.00']);
    });

    test.each([[{ name: ' ' }, 'Enter a name'], [{ purchaseCost: '' }, 'Enter the purchase cost'], [{ purchaseCost: '-5' }, 'Enter the purchase cost'], [{ purchaseDate: '2026-02-31' }, 'Enter the purchase date'],
      [{ purchaseCost: 1250001 }, expect.stringContaining('would exceed 2026 IRS limit')]])('%j is refused and nothing changes', async (body, error) => {
      const { id } = await add();
      const before = await figures(id);
      expect(await call('PUT', `/equipment/${id}`, body)).toEqual([400, { error }]);
      expect(await figures(id)).toEqual(before);
    });
  });

  describe('trips', () => {
    const add = async (values) => (await call('POST', '/mileage', { tripDate: '2026-08-29', distanceMiles: '10', startAddress: 'Shop', purpose: 'business', notes: NAME, ...values }))[1].entry;
    const read = (id) => db('mileage_log').where({ id }).first(db.raw('*, trip_date::text as day'));

    test('an edit recalculates the deduction and keeps what the form does not show', async () => {
      const { id } = await add({ durationMinutes: 25 });
      const rate = Number((await read(id)).irs_rate);
      expect((await call('PATCH', `/mileage/${id}`, { tripDate: '2026-08-30', distanceMiles: '20', startAddress: 'Office', endAddress: '', purpose: 'business' }))[0]).toBe(200);
      const trip = await read(id);
      expect([trip.day, trip.distance_miles, trip.start_address, trip.duration_minutes, trip.notes, Number(trip.deduction_amount)]).toEqual(['2026-08-30', '20.00', 'Office', 25, NAME, Number((20 * rate).toFixed(2))]);
      expect((await call('PATCH', `/mileage/${id}`, { tripDate: '2026-08-30', distanceMiles: '20', purpose: 'personal' }))[0]).toBe(200);
      expect([(await read(id)).is_business, (await read(id)).deduction_amount]).toEqual([false, '0.00']);
      expect((await call('PATCH', `/mileage/${id}`, { tripDate: '2026-08-30', distanceMiles: '0', purpose: 'business' }))[0]).toBe(400);
      expect(await call('PATCH', `/mileage/${id}`, { tripDate: '2026-08-30', distanceMiles: '1000000000000', purpose: 'business' }))
        .toEqual([400, { error: 'Enter a real date, and miles above 0 and up to 9,999.' }]);
      expect(await call('PATCH', '/mileage/nope', { tripDate: '2026-08-30', distanceMiles: '1' })).toEqual([404, { error: 'Trip not found' }]);
    });

    test('a delete removes the trip and keeps what it said in the audit log', async () => {
      const { id } = await add();
      expect((await call('DELETE', `/mileage/${id}`))[0]).toBe(200);
      expect(await read(id)).toBeUndefined();
      const { metadata } = await db('audit_log').where({ resource_id: id, action: 'finance.trip.delete' }).first('metadata');
      expect(metadata.before).toMatchObject({ distance_miles: '10.00', purpose: 'business' });
      expect((await call('DELETE', `/mileage/${id}`))[0]).toBe(404);
    });

    test('a trip from the tracker is neither edited nor deleted', async () => {
      const { id } = await add();
      await db('mileage_log').where({ id }).update({ source: 'bouncie' });
      const refused = [409, { error: 'This trip came from the tracker. Mark it personal instead.' }];
      expect(await call('DELETE', `/mileage/${id}`)).toEqual(refused);
      expect(await call('PATCH', `/mileage/${id}`, { tripDate: '2026-08-30', distanceMiles: '1' })).toEqual(refused);
      expect((await read(id)).distance_miles).toBe('10.00');
    });
  });

  test('a rule of our own is deleted, a built-in one is not', async () => {
    const path = '/bank-import/ledger/rules';
    const [status, { rule }] = await call('POST', path, { pattern: 'synthetic payee', kind: 'personal', note: NAME });
    expect(status).toBe(201);
    expect((await call('DELETE', `${path}/${rule.id}`, undefined, 'technician'))[0]).toBe(403);
    expect((await call('DELETE', `${path}/${rule.id}`))[0]).toBe(200);
    expect((await call('DELETE', `${path}/${rule.id}`))[0]).toBe(404);
    const builtIn = (await call('GET', path))[1].rules.find(({ source }) => source === 'seed');
    expect(await call('DELETE', `${path}/${builtIn.id}`)).toEqual([409, { error: 'This rule is built in. Turn it off instead.' }]);
    expect(await db('tax_ledger_rules').where({ id: builtIn.id }).first('id')).toBeTruthy();
  });
});
