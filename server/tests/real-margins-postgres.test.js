// The Margins screen against real PostgreSQL (one rolled-back transaction per test): every service adds up to the job
// costs, both columns start from the same minutes whatever a visit was costed at, and free visits and office bills stay
// out of a service. All names and numbers are synthetic. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { getRealMargins, serviceKeyOf } = require('../services/real-margins');
const { DEDUPE_KEY, runRealMarginChecks } = require('../services/real-margin-checks');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');

describe('which row a visit belongs to', () => {
  it.each([
    ['Quarterly Pest Control Service', 'pest'], ['Pest & Rodent Control Service', 'pest'], ['Cockroach Treatment Service', 'cockroach'],
    ['Quarterly Rodent Bait Station Service', 'rodent'], ['Termite Bait Station Service', 'termite'], ['WDO Inspection Service', 'termite'],
    ['Pre-Slab Termidor', 'termite'], ['Bi-Monthly Tree & Shrub Care Service', 'tree_shrub'], ['Every 6 Weeks Lawn Care Service', 'lawn'], ['Commercial Turf Treatment Program', 'lawn'],
    ['Bee / Wasp Nest Removal Service', 'stinging'], ['WaveGuard Mosquito Treatment', 'mosquito'], ['Wildlife Removal', 'other'],
  ])('%s is %s', (service_type, key) => expect(serviceKeyOf({ service_type, revenue: '50.00' })).toBe(key));

  it('a name that says nothing is placed by the catalog service it was booked as', () => {
    const booked = { revenue: '50.00', service_key_snapshot: 'trap_only_retainer_monthly', service_category_snapshot: 'rodent' };
    expect(serviceKeyOf({ ...booked, service_type: 'Monthly Trap-Only Retainer Service' })).toBe('rodent');
    expect(serviceKeyOf({ ...booked, service_type: 'Quarterly Pest Control Service' })).toBe('pest');
  });

  it('a free return or look is its own number, a paid one or a follow-up sold with the job is not', () => {
    expect(serviceKeyOf({ service_type: 'Pest Control Re-Service', revenue: '0.00' })).toBe('returns');
    expect(serviceKeyOf({ service_type: 'Lawn Care Service', revenue: '0.00', is_callback: true })).toBe('returns');
    expect(serviceKeyOf({ service_type: 'Lawn Care Service', revenue: '40.00', is_callback: true })).toBe('lawn');
    expect(serviceKeyOf({ service_type: 'Lawn Care Service', revenue: '0.00' })).toBe('lawn'); // "Care Service" is not a re-service
    expect(serviceKeyOf({ service_type: 'Rodent Trapping Follow-Up', revenue: '0.00', is_callback: true })).toBe('rodent');
    expect(serviceKeyOf({ service_type: 'Waves Assessment', revenue: '0.00' })).toBe('assessments');
    expect(serviceKeyOf({ service_type: 'Cockroach Treatment Service', revenue: '0.00', followup_included: true })).toBe('cockroach');
  });
});

postgres('real margins (live Postgres)', () => {
  let database;
  let trx;
  let customerId;
  let technicianId;

  const visit = async (date, service_type, costs, { scheduled = {}, leg = null } = {}) => {
    const id = scheduled.id || randomUUID();
    await trx('scheduled_services').insert({ id, customer_id: customerId, scheduled_date: date, service_type, status: 'completed', ...scheduled });
    await trx('job_costs').insert({
      scheduled_service_id: id, customer_id: customerId, technician_id: technicianId, service_date: date, service_type,
      products_cost: 0, labor_cost: 0, drive_cost: 0, total_cost: 0, revenue: 0, products_used: '[]', ...costs,
    });
    if (leg) {
      await trx('visit_gps_legs').insert({
        scheduled_service_id: id, leg_group_key: id, technician_id: technicianId, service_date: date, status: 'matched', shared_stop_count: 1, algorithm_version: 1, ...leg,
      });
    }
    return id;
  };
  const read = (months = 3) => getRealMargins(trx, { months, now: NOW });
  const serviceOf = (margins, key) => [...margins.services, ...margins.free].find((service) => service.key === key);

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    // This worktree's OWN QA database, never another checkout's: the managed runner sets both marks and names
    // the database after the worktree id. Or CI's database.
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    // The driver copies every query parameter of a connection string into its settings: refuse a URL with a query
    // and build the pool from the parts this guard read.
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({
      client: 'pg',
      connection: {
        host: target.hostname,
        port: target.port ? Number(target.port) : undefined,
        user: decodeURIComponent(target.username) || undefined,
        password: decodeURIComponent(target.password) || undefined,
        database: target.pathname.slice(1),
      },
      pool: { min: 0, max: 2 },
    });
  });
  afterAll(async () => { if (database) await database.destroy(); });

  beforeEach(async () => {
    process.env.GATE_TECH_COST_RATES = 'true';
    trx = await database.transaction();
    mockConnection = trx;
    customerId = randomUUID();
    technicianId = randomUUID();
    const vanId = randomUUID();
    await trx('job_costs').del();
    await trx('company_financials').del();
    await trx('company_financials').insert({ effective_date: '2026-01-01', loaded_labor_rate: 40 });
    await trx('pricing_config').insert({ config_key: 'global_labor_rate', name: 'Labor', category: 'global', data: JSON.stringify({ value: 30 }) })
      .onConflict('config_key').merge(['data']);
    await trx('customers').insert({ id: customerId, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('technicians').insert({ id: technicianId, name: 'Sample Tech' });
    await trx('equipment').insert({ id: vanId, name: 'Sample van', category: 'vehicle' });
    // $10 an hour; the van is $2 a worked hour ($4,160 over 2,080 hours) and $0.50 a mile.
    await trx('technician_cost_cards').insert({
      technician_id: technicianId, effective_date: '2026-12-28', kind: 'imputed', imputed_hourly_rate: 10, paid_hours_per_week: 40, paid_hours_per_day: 8,
      paid_days_off_per_year: 0, vehicle_equipment_id: vanId,
    });
    await trx('vehicle_cost_cards').insert({ equipment_id: vanId, effective_date: '2026-12-28', loss_of_value_per_year: 4160, insurance_per_year: 0, loan_interest_per_year: 0, other_fixed_per_year: 0, fuel_per_mile: 0.3, upkeep_per_mile: 0.2 });
  });
  afterEach(() => trx.rollback());

  it('prices a visit from before the cost cards and one from after them on the same minutes', async () => {
    const leg = { drive_minutes: 30, drive_miles: 10 };
    // 60 minutes on the job: $40 at the loaded rate then, and $15 (an hour and a half at $10) at the card now.
    await visit('2026-12-01', 'Lawn Care Service', { labor_cost: 40, drive_cost: 8, products_cost: 5, total_cost: 53, revenue: 100 }, { leg });
    await visit('2026-12-28', 'Mosquito Service', { labor_cost: 15, drive_cost: 8, products_cost: 5, total_cost: 28, revenue: 100, charged_on_job_minutes: 60, charged_drive_minutes: 30 }, { leg });
    const margins = await read();
    const [lawn, mosquito] = ['lawn', 'mosquito'].map((key) => serviceOf(margins, key));
    expect(lawn).toMatchObject({ onJobMinutes: 60, driveMinutes: 30, trips: 1, trackedTrips: 1, billed: 100, products: 5, other: 0 });
    // Yours: $10 on the job, $5 driving + $5 miles, $3 van, $5 products. Buyer: $30 + $15 at the all-in rate, $5 products.
    expect(lawn.yours).toEqual({ labor: 10, drive: 10, van: 3, cost: 28, kept: 72, marginPct: 72, keptPerHour: 48 });
    expect(lawn.buyer).toEqual({ labor: 30, drive: 15, van: 0, cost: 50, kept: 50, marginPct: 50, keptPerHour: 33.33 });
    expect(mosquito.yours).toEqual(lawn.yours);
    expect(mosquito.buyer).toEqual(lawn.buyer);
    expect(margins).toMatchObject({ buyerRate: 30, reconciled: true });
  });

  it('has no Yours column while the cost cards are switched off', async () => {
    await visit('2026-12-10', 'Lawn Care Service', { labor_cost: 40, total_cost: 40, revenue: 100 });
    process.env.GATE_TECH_COST_RATES = 'false';
    expect(serviceOf(await read(), 'lawn')).toMatchObject({ yours: null, buyer: { kept: 70 } });
  });

  it('charges the usual drive with no tracked trip, and none to a visit another one drove for', async () => {
    await visit('2026-12-01', 'Lawn Care Service', { labor_cost: 40, drive_cost: 8, total_cost: 48, revenue: 100 });
    await visit('2026-12-01', 'Mosquito Service', { labor_cost: 40, drive_cost: 0, total_cost: 40, revenue: 100 }, { leg: { drive_minutes: 30, drive_miles: 10 } });
    const margins = await read();
    expect(serviceOf(margins, 'lawn')).toMatchObject({ driveMinutes: 24, trips: 1, trackedTrips: 0 });
    expect(serviceOf(margins, 'mosquito')).toMatchObject({ driveMinutes: 0, trips: 0, trackedTrips: 0 });
  });

  it('gives a shared trip to the visit that was charged for it, once', async () => {
    const leg = { drive_minutes: 30, drive_miles: 10, leg_group_key: randomUUID() };
    const costs = { labor_cost: 40, total_cost: 48, revenue: 100 };
    const ids = [randomUUID(), randomUUID()].sort();
    await visit('2026-12-01', 'Lawn Care Service', { ...costs, drive_cost: 0 }, { leg, scheduled: { id: ids[0] } });
    await visit('2026-12-01', 'Mosquito Service', { ...costs, drive_cost: 8 }, { leg, scheduled: { id: ids[1] } });
    let margins = await read();
    expect([serviceOf(margins, 'lawn').driveMinutes, serviceOf(margins, 'mosquito').driveMinutes]).toEqual([0, 30]);
    const other = randomUUID();
    await trx('technicians').insert({ id: other, name: 'Second Tech' });
    await trx('visit_gps_legs').where({ scheduled_service_id: ids[1] }).update({ technician_id: other });
    await trx('job_costs').update({ drive_cost: 8 });
    margins = await read(); // two technicians drove there: two trips
    expect([serviceOf(margins, 'lawn').driveMinutes, serviceOf(margins, 'mosquito').driveMinutes]).toEqual([30, 30]);
    await trx('visit_gps_legs').where({ scheduled_service_id: ids[1] }).update({ technician_id: technicianId });
    margins = await read();
    expect([serviceOf(margins, 'lawn').driveMinutes, serviceOf(margins, 'mosquito').driveMinutes]).toEqual([30, 0]);
    expect(margins.total).toMatchObject({ trips: 1, trackedTrips: 1 });
  });

  it('lists a product that was applied but never costed, as a use at $0', async () => {
    const [costed, missed, takenBack] = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of [costed, missed, takenBack]) await trx('products_catalog').insert({ id, name: `Sample ${id}` });
    const [record] = await trx('service_records').insert({ customer_id: customerId, technician_id: technicianId, service_date: '2026-12-03', service_type: 'Lawn Care Service', status: 'completed' }).returning('id');
    const applied = (product_id, more) => trx('property_application_history').insert({ customer_id: customerId, service_record_id: record.id, product_id, application_date: '2026-12-03', quantity_applied: 2, quantity_unit: 'lb', ...more });
    await applied(costed);
    await applied(missed);
    await applied(costed, { quantity_applied: 9, area_addon_key: 'sample_add_on' }); // a second use, of another amount, that was not costed
    const corrected = randomUUID();
    await trx('products_catalog').insert({ id: corrected, name: `Sample ${corrected}` });
    await applied(corrected, { quantity_applied: 5 }); // costed at 3, corrected to 5 since
    await applied(takenBack, { retracted_at: '2026-12-04T12:00:00Z' });
    await visit('2026-12-03', 'Lawn Care Service', { service_record_id: record.id, products_cost: 5, total_cost: 5, products_used: JSON.stringify([{ product_id: costed, qty: 2, unit: 'lb', line: 4 }, { product_id: corrected, qty: 3, unit: 'lb', line: 1 }]) });
    expect(serviceOf(await read(), 'lawn').productLines.map(({ id, cost, amounts, uses, unpriced }) => [id, cost, amounts[0].amount, uses, unpriced]))
      .toEqual([[costed, 4, 11, 2, 1], [corrected, 1, 3, 1, 0], [missed, 0, 2, 1, 1]]);
  });

  it('still reads when an old record holds a malformed deduction list', async () => {
    const id = await visit('2026-12-07', 'Lawn Care Service', { revenue: 50 });
    const service_record_id = randomUUID();
    await trx('service_records').insert({ id: service_record_id, scheduled_service_id: id, customer_id: customerId, technician_id: technicianId, service_date: '2026-12-07', service_type: 'Lawn Care Service', status: 'completed', structured_notes: JSON.stringify({ inventoryDeductions: { status: 'odd' } }) });
    await trx('job_costs').where({ scheduled_service_id: id }).update({ service_record_id });
    expect(serviceOf(await read(), 'lawn').visits).toBe(1);
  });

  it('keeps the costs of a row typed in by hand, without guessing its time, and knows a callback flagged on the record alone', async () => {
    await trx('job_costs').insert({ customer_id: customerId, service_date: '2026-12-02', service_type: 'Lawn Care Service', labor_cost: 11, drive_cost: 4, total_cost: 15, revenue: 50, products_used: JSON.stringify({ typed: 'by hand' }) });
    await trx('job_costs').insert({ customer_id: customerId, service_date: '2026-12-02', service_type: 'Mosquito Service', revenue: 50, products_used: JSON.stringify([{ product_id: 'typed by hand', line: 2 }, null]) });
    const [record] = await trx('service_records').insert({ customer_id: customerId, technician_id: technicianId, service_date: '2026-12-03', service_type: 'Lawn Care Service', status: 'completed', is_callback: true }).returning('id');
    await visit('2026-12-03', 'Lawn Care Service', { service_record_id: record.id, labor_cost: 40, total_cost: 40 });
    const margins = await read();
    expect(serviceOf(margins, 'lawn')).toMatchObject({ visits: 1, onJobMinutes: 0, noTime: 1, yours: { cost: 15, kept: 35 }, buyer: { cost: 15, kept: 35 } });
    expect(serviceOf(margins, 'returns')).toMatchObject({ visits: 1, onJobMinutes: 60 });
    expect(margins.reconciled).toBe(true);
  });

  it('leaves out a visit or a record that is not finished', async () => {
    const costs = { labor_cost: 40, total_cost: 40, revenue: 100 };
    await visit('2026-12-01', 'Lawn Care Service', costs);
    await visit('2026-12-02', 'Lawn Care Service', costs, { scheduled: { status: 'cancelled' } });
    const [record] = await trx('service_records').insert({ customer_id: customerId, technician_id: technicianId, service_date: '2026-12-03', service_type: 'Lawn Care Service', status: 'incomplete' }).returning('id');
    await visit('2026-12-03', 'Lawn Care Service', { ...costs, service_record_id: record.id });
    expect(await read()).toMatchObject({ total: { visits: 1, billed: 100 }, reconciled: true });
  });

  it('adds up to the job costs, every visit once, with bills tied to a visit shown', async () => {
    await visit('2026-10-01', 'Quarterly Pest Control Service', { labor_cost: 20.01, drive_cost: 8.33, products_cost: 3.33, total_cost: 41.67, revenue: 99.99 }); // $10 bill
    await visit('2026-11-15', 'Every 6 Weeks Lawn Care Service', { labor_cost: 13.37, drive_cost: 7, products_cost: 21.19, total_cost: 41.56, revenue: 61.01 });
    await visit('2026-12-28', 'Pest Control Re-Service', { labor_cost: 12, drive_cost: 7, total_cost: 19 }, { scheduled: { is_callback: true } });
    await visit('2026-12-20', 'Waves Assessment', { labor_cost: 12, drive_cost: 7, total_cost: 19 });
    await visit('2026-12-20', 'Wildlife Removal', { labor_cost: 12, drive_cost: 7, total_cost: 19, revenue: 80 });
    await visit('2026-09-30', 'Lawn Care Service', { labor_cost: 12, total_cost: 12, revenue: 500 }); // before the period
    const margins = await read();
    const ledger = await trx('job_costs').where('service_date', '>=', '2026-10-01').sum({ billed: 'revenue', cost: 'total_cost', products: 'products_cost' }).count({ n: '*' }).first();
    const rows = [...margins.services, ...margins.free];
    const total = (part) => Math.round(rows.reduce((all, row) => all + row[part], 0) * 100) / 100;
    expect([total('visits'), total('billed'), total('products'), total('other')]).toEqual([Number(ledger.n), Number(ledger.billed), Number(ledger.products), 10]);
    expect(margins.reconciled).toBe(true);
    expect(margins.free.map(({ key, visits }) => [key, visits])).toEqual([['returns', 1], ['assessments', 1]]);
    expect(serviceOf(margins, 'pest')).toMatchObject({ visits: 1, noProducts: 0 });
    expect((await read(12)).total.visits).toBe(6);
  });

  it('counts visits with no products and no time, and shows a service with no visits', async () => {
    await visit('2026-12-01', 'Rodent Trapping Service', { drive_cost: 7, total_cost: 7, revenue: 100 });
    await visit('2026-12-02', 'WDO Inspection Service', { labor_cost: 12, drive_cost: 7, total_cost: 19, revenue: 100 });
    const margins = await read();
    expect(serviceOf(margins, 'rodent')).toMatchObject({ noProducts: 1, noTime: 1 });
    expect(serviceOf(margins, 'termite')).toMatchObject({ noProducts: 0, noTime: 0 }); // an inspection uses none
    expect(serviceOf(margins, 'tree_shrub')).toMatchObject({ visits: 0, yours: null, buyer: null });
    expect(serviceOf(margins, 'other')).toBeUndefined();
  });

  it('lists each product once with its amount, its price now and the price before', async () => {
    const [vendorId, productId, pricingId] = [randomUUID(), randomUUID(), randomUUID()];
    await trx('vendors').insert({ id: vendorId, name: `Sample Supply ${vendorId}` });
    await trx('products_catalog').insert({ id: productId, name: `Sample feed ${productId}`, best_price: 30, best_price_status: 'current', best_vendor: 'Sample Supply', container_size: '50 lb' });
    await trx('vendor_pricing').insert({ id: pricingId, product_id: productId, vendor_id: vendorId, price: 30, previous_price: 28.5, quantity: '50 lb', approval_status: 'approved', is_active: true, last_checked_at: '2026-12-02T17:00:00Z' });
    await trx('products_catalog').where({ id: productId }).update({ best_vendor_pricing_id: pricingId });
    const history = { product_id: productId, vendor_id: vendorId, price: 28.5, quantity: '50 lb' };
    await trx('price_history').insert(history);
    const used = (qty, line) => JSON.stringify([{ product_id: productId, qty, unit: 'lb', line }]);
    await visit('2026-11-01', 'Lawn Care Service', { products_cost: 6, total_cost: 6, products_used: used(10, 6) });
    await visit('2026-12-01', 'Lawn Care Service', { products_cost: 3.5, total_cost: 3.5, products_used: used(5.5, 3.5) });
    await visit('2026-12-02', 'Lawn Care Service', { products_used: used(1, 0) }); // no price that day
    const lines = async () => serviceOf(await read(), 'lawn').productLines;
    expect(await lines()).toEqual([expect.objectContaining({
      id: productId, cost: 9.5, amounts: [{ unit: 'lb', amount: 16.5 }], uses: 3, unpriced: 1, price: 30, pack: '50 lb', previousPrice: 28.5, priceDate: '2026-12-02',
    })]);
    // An old price of another pack says nothing about this one.
    await trx('price_history').where(history).update({ quantity: '25 lb', recorded_at: '2026-12-01T12:00:00Z' });
    await trx('price_history').insert({ ...history, recorded_at: '2026-01-01T12:00:00Z' }); // the same dollars for this pack, long before
    expect((await lines())[0]).toMatchObject({ price: 30, previousPrice: null });
    await trx('price_history').where({ product_id: productId }).update({ quantity: '50 lb' });
    // Each month has its own visits, costs and products, and they add up to the service.
    const lawn = serviceOf(await read(), 'lawn');
    expect(lawn.months.map(({ month, visits, products, productLines: [line] }) => [month, visits, products, line.cost, line.amounts[0].amount, line.unpriced]))
      .toEqual([['2026-11', 1, 6, 6, 10, 0], ['2026-12', 2, 3.5, 3.5, 6.5, 1]]);
    expect(lawn).toMatchObject({ visits: 3, products: 9.5 });
    await trx('products_catalog').where({ id: productId }).update({ best_price_status: 'stale' });
    expect((await lines())[0]).toMatchObject({ price: 30, stale: true, previousPrice: null });
    await trx('products_catalog').where({ id: productId }).update({ best_price_status: 'current' });
    await trx('vendor_pricing').where({ id: pricingId }).update({ expires_at: '2026-12-20T12:00:00Z' });
    expect((await lines())[0]).toMatchObject({ price: 30, stale: true, previousPrice: null });
    await trx('vendor_pricing').where({ id: pricingId }).update({ expires_at: null });
    // The catalog price is no longer that vendor row's: its old price would be for another pack.
    await trx('products_catalog').where({ id: productId }).update({ best_price: 10 });
    expect((await lines())[0]).toMatchObject({ price: 10, previousPrice: null });
  });

  it('takes the booked office bills, without the owner time allowance, off that month alone', async () => {
    await visit('2026-11-10', 'Lawn Care Service', { labor_cost: 40, drive_cost: 0, total_cost: 40, revenue: 100 });
    await visit('2026-12-10', 'Lawn Care Service', { labor_cost: 40, drive_cost: 0, total_cost: 40, revenue: 900 });
    expect((await read()).office).toBeNull();
    const category = await trx('expense_categories').where({ name: 'Office Expenses' }).first('id');
    const bill = (amount, more) => trx('expenses').insert({ description: 'Sample bill', amount, expense_date: '2026-11-11', category_id: category.id, ...more });
    await trx('monthly_financial_snapshots').insert({ month: '2026-11-01', completed_job_revenue: 100, cash_revenue: 100, office_cost: 75, owner_allowance: 50, paid_stops: 1, net_income: 0 });
    await bill(25);
    // Kept in November: $100 less an hour at $10 and $2 of van, or at $30.
    expect((await read()).office).toEqual({ month: '2026-11', bills: 25, yours: { kept: 88, after: 63 }, buyer: { kept: 70, after: 45 } });
    // An office bill tied to a visit is in that visit's costs already, so it is not taken off twice.
    const id = await visit('2026-11-11', 'Lawn Care Service', { total_cost: 10, revenue: 10 });
    await bill(10, { scheduled_service_id: id });
    await bill(7, { scheduled_service_id: await visit('2026-10-11', 'Lawn Care Service', { total_cost: 7 }) }); // billed the month after its visit
    expect((await read()).office).toMatchObject({ bills: 25, buyer: { kept: 70, after: 45 } });
    // Until the visit's costs take the bill in, it stays with the office.
    await bill(3, { scheduled_service_id: await visit('2026-11-13', 'Lawn Care Service', {}) });
    expect((await read()).office).toMatchObject({ bills: 28, buyer: { kept: 70, after: 42 } });
    // A cancelled visit is not on the screen, so its bill stays with the office.
    await bill(5, { scheduled_service_id: await visit('2026-11-12', 'Lawn Care Service', { total_cost: 5 }, { scheduled: { status: 'cancelled' } }) });
    expect((await read()).office).toMatchObject({ bills: 33, buyer: { kept: 70, after: 37 } });
  });

  it('adds product lines up to the booked cents of each visit', async () => {
    const product_id = randomUUID();
    await trx('products_catalog').insert({ id: product_id, name: `Sample ${product_id}` });
    const used = (...lines) => ({ products_used: JSON.stringify(lines.map((line) => ({ product_id, qty: 1, unit: 'oz', line }))) });
    await visit('2026-12-08', 'Lawn Care Service', { products_cost: 1, total_cost: 1, ...used(1.004) });
    await visit('2026-12-09', 'Lawn Care Service', { products_cost: 1.01, total_cost: 1.01, ...used(0.504, 0.504) });
    const lawn = serviceOf(await read(), 'lawn');
    expect([lawn.products, lawn.productLines[0].cost, lawn.months[0].productLines[0].cost]).toEqual([2.01, 2.01, 2.01]);
  });

  it("works out an hour's profit from the visits whose time is known", async () => {
    await visit('2026-12-08', 'Lawn Care Service', { labor_cost: 40, total_cost: 40, revenue: 100 });
    await visit('2026-12-09', 'Lawn Care Service', { revenue: 500 });
    expect(serviceOf(await read(), 'lawn')).toMatchObject({ noTime: 1, buyer: { kept: 570, keptPerHour: 70 } });
  });

  describe('the daily save and checks', () => {
    const run = (now = NOW) => runRealMarginChecks({ db: trx, now });
    const bell = () => trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [DEDUPE_KEY]);
    const good = { products_cost: 5, labor_cost: 40, total_cost: 45, revenue: 100 };

    it('saves each month of each service once a day and rings nothing when all is well', async () => {
      await visit('2026-11-10', 'Lawn Care Service', good);
      await visit('2026-12-20', 'Lawn Care Service', good);
      await run();
      expect(await run()).toEqual({ saved: 2, problems: [] });
      const saved = await trx('service_margin_days').orderBy('month');
      expect(saved.map((row) => [row.month, row.service_key, row.visits, row.billed, row.yours_cost, row.buyer_cost, row.buyer_rate]))
        .toEqual([['2026-11', 'lawn', 1, '100.00', '17.00', '35.00', '30.00'], ['2026-12', 'lawn', 1, '100.00', '17.00', '35.00', '30.00']]);
      expect(await bell()).toEqual([]);
    });

    it('holds every gap in one bell that rings again only for a new one, and closes at none', async () => {
      await visit('2026-12-27', 'Lawn Care Service', { ...good, products_cost: 0, total_cost: 40 });
      await visit('2026-12-10', 'Lawn Care Service', { ...good, products_cost: 0, total_cost: 40 }); // older than a week
      await visit('2026-12-27', 'WDO Inspection Service', { ...good, products_cost: 0, total_cost: 40 }); // uses none
      const uncosted = await visit('2026-12-09', 'Pest Control Service', good);
      await trx('job_costs').where({ scheduled_service_id: uncosted }).del();
      expect((await run()).problems.map(({ key }) => key.split(':')[0])).toEqual(['no-cost', 'no-products']);
      const [row] = await bell();
      expect(row).toMatchObject({ title: 'System — check 2 gaps in the service margins', link: '/admin/pricing?section=margins', read_at: null });
      expect(JSON.stringify(row)).not.toContain('Sample Customer');

      await bell().update({ read_at: NOW });
      await run(new Date('2026-12-29T10:35:00Z'));
      expect(await bell()).toMatchObject([{ id: row.id, read_at: expect.any(Date) }]);

      const product_id = randomUUID();
      await trx('products_catalog').insert({ id: product_id, name: 'Sample stale product', best_price: 9, best_price_status: 'stale' });
      await visit('2026-12-26', 'Lawn Care Service', { ...good, products_used: JSON.stringify([{ product_id, qty: 1, unit: 'oz', line: 5 }]) });
      await run(new Date('2026-12-30T10:35:00Z'));
      const [again, ...rest] = await bell();
      expect([again.id, again.read_at, rest]).toEqual([row.id, null, []]);
      expect(again.metadata.itemKeys).toContain(`price:${product_id}`);

      await trx('scheduled_services').where({ id: uncosted }).update({ status: 'cancelled' });
      await trx('products_catalog').where({ id: product_id }).update({ best_price: null });
      expect((await run(new Date('2027-01-05T10:35:00Z'))).problems).toEqual([]);
      expect((await bell())[0].done_at).not.toBeNull();
    });

    it('finds a month that moved with the same visits, not one that gained a visit', async () => {
      const id = await visit('2026-11-10', 'Lawn Care Service', good);
      await visit('2026-12-10', 'Mosquito Service', good);
      await run(new Date('2026-12-27T10:35:00Z'));
      await trx('job_costs').where({ scheduled_service_id: id }).update({ products_cost: 15, total_cost: 55 });
      await visit('2026-12-11', 'Mosquito Service', { ...good, products_cost: 60, total_cost: 100 });
      expect((await run()).problems).toEqual([{ key: 'jump:2026-12-28:2026-11:lawn', text: 'Lawn in 2026-11 went from 65% to 55% with no visit added or removed.' }]);
    });
  });
});
