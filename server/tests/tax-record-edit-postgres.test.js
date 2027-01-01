/**
 * Edit and delete on Taxes: equipment, expenses, trips typed in by hand and bank rules, over the real router on migrated PostgreSQL.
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
    await db('bank_transactions').where({ source_file: NAME }).del();
    await db('expenses').where({ notes: NAME }).del();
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

  describe('expenses', () => {
    let meals; let insurance;
    let undo = [];
    afterEach(async () => {
      for (const step of undo) await step();
      undo = [];
    });
    beforeAll(async () => {
      [meals, insurance] = await Promise.all([db('expense_categories').where('name', 'ilike', '%meals%').first(), db('expense_categories').where('name', 'ilike', '%insurance%').first()]);
    });
    const add = async (values) => (await db('expenses').insert({
      description: 'Lunch', vendor_name: 'Deli', amount: 100, tax_deductible_amount: 50, category_id: meals.id, expense_date: '2024-05-10', tax_year: '2024', quarter: 'Q2', notes: NAME, ...values,
    }).returning('id'))[0].id;
    const bankLine = (values) => db('bank_transactions').insert({
      source: 'csv', source_file: NAME, row_hash: `${NAME} ${Math.random()}`, account_label: 'Test', account_type: 'card', txn_date: '2024-05-10', description: 'DELI', amount: 100, direction: 'debit', status: 'created_expense', ...values,
    });
    const saved = async (id) => {
      const row = await db('expenses').where({ id }).first(db.raw('*, expense_date::text as day'));
      return row && [row.description, row.vendor_name, row.amount, row.tax_deductible_amount, row.day, row.tax_year, row.quarter];
    };

    test('a new amount and date carry the deductible, the tax year and the quarter with them', async () => {
      const id = await add();
      expect(await call('PATCH', `/expenses/${id}`, { amount: '80.50', expenseDate: '2023-12-31', vendorName: '' })).toEqual([200, { success: true }]);
      expect(await saved(id)).toEqual(['Lunch', null, '80.50', '40.25', '2023-12-31', '2023', 'Q4']);
      const [kept] = await db('audit_log').where({ resource_id: id, action: 'finance.expense.update' });
      expect(kept.metadata.before).toMatchObject({ amount: '100.00', expense_date: '2024-05-10', vendor_name: 'Deli' });
    });

    test('a deductible set by hand stays, and never goes above the charge', async () => {
      const id = await add({ tax_deductible_amount: 30 });
      await call('PATCH', `/expenses/${id}`, { amount: 90 });
      expect((await saved(id)).slice(2, 4)).toEqual(['90.00', '30.00']);
      await call('PATCH', `/expenses/${id}`, { amount: 20 });
      expect((await saved(id)).slice(2, 4)).toEqual(['20.00', '20.00']);
    });

    test('a new category and amount in one save use the new category', async () => {
      const id = await add();
      expect((await call('PATCH', `/expenses/${id}`, { amount: 60, categoryId: insurance.id }))[0]).toBe(200);
      expect((await saved(id)).slice(2, 4)).toEqual(['60.00', '60.00']);
    });

    test('a deductible set by hand stays when the amount and category change together', async () => {
      const id = await add({ tax_deductible_amount: 30 });
      expect((await call('PATCH', `/expenses/${id}`, { amount: 60, categoryId: insurance.id }))[0]).toBe(200);
      expect((await saved(id)).slice(2, 4)).toEqual(['60.00', '30.00']);
    });

    test('a charge with no deductible saved never deducts more than it cost', async () => {
      const id = await add({ tax_deductible_amount: null });
      expect((await call('PATCH', `/expenses/${id}`, { amount: 80 }))[0]).toBe(200);
      expect((await saved(id)).slice(2, 4)).toEqual(['80.00', null]);
      expect((await call('PATCH', `/expenses/${id}`, { amount: 60, categoryId: insurance.id }))[0]).toBe(200);
      expect((await saved(id)).slice(2, 4)).toEqual(['60.00', '60.00']);
    });

    test('a charge already in the books keeps its date, and takes a new amount', async () => {
      const id = await add();
      const { postJournalEntry } = require('../services/accounting/ledger');
      const accounts = await db('gl_accounts').limit(2).select('id');
      await postJournalEntry({
        entryDate: '2024-05-10', sourceType: 'expense', sourceId: id, idempotencyKey: `${NAME} ${id}`, memo: NAME,
        lines: [{ accountId: accounts[0].id, debitCents: 10000, creditCents: 0 }, { accountId: accounts[1].id, debitCents: 0, creditCents: 10000 }],
      });
      undo.push(() => db('gl_journal_entries').where({ source_id: id }).del());
      const [status, { error }] = await call('PATCH', `/expenses/${id}`, { amount: 90, expenseDate: '2024-06-10' });
      expect([status, error]).toEqual([409, 'This charge is in the books under its old date. Delete it, then add it again with the right date.']);
      expect((await saved(id)).slice(2, 5)).toEqual(['100.00', '50.00', '2024-05-10']);
      expect((await call('PATCH', `/expenses/${id}`, { amount: 90 }))[0]).toBe(200);
    });

    test('a bank charge keeps its amount and date, takes new words, and Delete frees its bank line', async () => {
      const id = await add();
      await bankLine({ matched_expense_id: id });
      const listed = (await call('GET', '/expenses?year=2024'))[1].expenses.find((e) => e.id === id);
      expect(listed.fromBank).toBe(true);
      expect((await call('PATCH', `/expenses/${id}`, { amount: 1 }))[0]).toBe(409);
      expect((await call('PATCH', `/expenses/${id}`, { expenseDate: '2024-05-11' }))[0]).toBe(409);
      expect((await call('PATCH', `/expenses/${id}`, { description: 'Crew lunch' }))[0]).toBe(200);
      expect((await saved(id)).slice(0, 3)).toEqual(['Crew lunch', 'Deli', '100.00']);
      expect(await call('DELETE', `/expenses/${id}`)).toEqual([200, { success: true }]);
      expect((await db('bank_transactions').where({ source_file: NAME }).first()).matched_expense_id).toBeNull();
    });

    test('a charge with a refund taken off it stays', async () => {
      const id = await add();
      await bankLine({ direction: 'credit', status: 'refund_applied', suggestion: { refundAppliedTo: id } });
      expect((await call('PATCH', `/expenses/${id}`, { amount: 1 }))[0]).toBe(409);
      expect((await call('DELETE', `/expenses/${id}`))[0]).toBe(409);
      expect((await saved(id))[2]).toBe('100.00');
    });

    test('a closed month refuses an edit, a delete and a date moved into it', async () => {
      // A month no real charge is in, so a developer's own closed months are never touched.
      const [closed] = await db('gl_periods').insert({ period_month: '1999-02', status: 'locked' }).returning('id');
      undo.push(() => db('gl_periods').where({ id: closed.id }).del());
      const inside = await add({ expense_date: '1999-02-10' });
      const outside = await add();
      expect(await call('PATCH', `/expenses/${inside}`, { description: 'x' })).toEqual([409, { error: 'That month is closed, so its charges cannot change' }]);
      expect((await call('DELETE', `/expenses/${inside}`))[0]).toBe(409);
      expect((await call('PATCH', `/expenses/${outside}`, { expenseDate: '1999-02-11' }))[0]).toBe(409);
      expect((await saved(outside))[4]).toBe('2024-05-10');
    });

    test.each([{ amount: '' }, { amount: -1 }, { amount: 'x' }, { description: ' ' }, { expenseDate: '2024-02-31' }, { description: 'x', categoryId: '' }])('refuses %j', async (body) => {
      const id = await add();
      expect((await call('PATCH', `/expenses/${id}`, body))[0]).toBe(400);
      expect(await saved(id)).toEqual(['Lunch', 'Deli', '100.00', '50.00', '2024-05-10', '2024', 'Q2']);
    });

    test('a technician changes nothing, and a charge that is gone says so', async () => {
      const id = await add();
      expect((await call('PATCH', `/expenses/${id}`, { amount: 1 }, 'technician'))[0]).toBe(403);
      expect((await call('DELETE', `/expenses/${id}`, null, 'technician'))[0]).toBe(403);
      expect((await call('DELETE', '/expenses/nope'))[0]).toBe(404);
      expect(await saved(id)).toBeTruthy();
    });
  });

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

    test('a first-year write-off on part of the cost is saved, counts once on the return, and 0 takes it away', async () => {
      const { id } = await add({ depreciationMethod: 'MACRS', section179Elected: false, purchaseCost: 10000, usefulLifeYears: 5 });
      const put = (section179Amount) => call('PUT', `/equipment/${id}`, { section179Amount });
      const { splitDepreciation } = require('../services/tax-return-engine');
      const onReturn = async () => splitDepreciation([await db('equipment_register').where({ id }).first()], '2026-01-01', '2026-12-31');
      for (let again = 0; again < 2; again += 1) {
        expect(await put(4000)).toEqual([200, { success: true }]);
        expect((await figures(id)).slice(0, 5)).toEqual(['10000.00', true, '4000.00', '4000.00', '6000.00']);
      }
      expect(await onReturn()).toEqual({ regular: 1200, sec179_elected: 4000 });
      expect((await put(0))[0]).toBe(200);
      expect((await figures(id)).slice(1, 5)).toEqual([false, null, '0.00', '10000.00']);
      expect(await onReturn()).toEqual({ regular: 2000, sec179_elected: 0 });
    });

    test('a first-year write-off over the business share, below zero, not a number, or off MACRS is refused', async () => {
      const { id } = await add({ depreciationMethod: 'MACRS', section179Elected: false, businessUsePct: 80 });
      const before = await figures(id);
      for (const section179Amount of [800.01, -1, '500', null]) {
        expect(await call('PUT', `/equipment/${id}`, { section179Amount })).toEqual([400, { error: 'Enter a first-year write-off from $0 to $800' }]);
      }
      expect(await call('PUT', `/equipment/${id}`, { section179Amount: 500, depreciationMethod: 'SL' })).toEqual([400, { error: 'Set the method to MACRS to write off part of the cost' }]);
      expect(await figures(id)).toEqual(before);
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
