// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
// The Dashboard tabs in Staff, Equipment and Services, the Taxes overview, and the Dashboard's Business tab.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// Far enough ahead that no seeded row is near it.
const NOW = new Date('2031-07-21T15:00:00Z');

postgres('operations charts against migrated PostgreSQL', () => {
  let database;
  let trx;
  let phones = 0;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(async () => {
    await trx.rollback();
    require('../models/db').connection = database;
  });
  afterAll(() => database.destroy());

  const add = async (table, fields) => {
    const [{ id }] = await trx(table).insert(fields).returning('id');
    return id;
  };
  const technician = (name) => add('technicians', { name, active: true });
  const customer = (fields = {}) => {
    phones += 1;
    return add('customers', { first_name: 'Sample', last_name: 'Customer', phone: `fx-ops-${phones}`, active: true, zip: '00001', ...fields });
  };
  const visit = (customerId, date, fields) => add('service_records', { customer_id: customerId, service_date: date, service_type: 'Pest Control Visit', status: 'completed', ...fields });

  test('staff: paid hours leave out the unpaid lunch, and an office day is no tech', async () => {
    const { staffCharts } = require('../services/staff-charts');
    const [tech, office] = [await technician('Sample Tech'), await technician('Sample Office')];
    const day = (technicianId, date, fields) => ({ technician_id: technicianId, work_date: date, total_shift_minutes: 510, unpaid_meal_minutes: 30, total_job_minutes: 240, job_count: 4, ...fields });
    await trx('time_entry_daily_summary').insert([
      day(tech, '2031-01-31'), // the day before the period
      day(tech, '2031-06-30'), day(tech, '2031-07-01', { total_job_minutes: 360 }),
      day(office, '2031-07-01', { job_count: 0, total_job_minutes: 0 }),
    ]);
    const id = await customer();
    for (const [date, revenue] of [['2031-01-31', 5], ['2031-06-30', 700], ['2031-07-01', 500], ['2031-07-01', 400], ['2031-07-02', 60]]) await visit(id, date, { technician_id: tech, revenue }); // Jul 2 has no hours
    const feed = await staffCharts('6m', NOW);
    expect(feed.techs).toEqual([{ id: tech, name: 'Sample Tech', hours: 16, revenue: 1600 }]);
    expect(feed.buckets.slice(-2)).toEqual([expect.objectContaining({ start: '2031-06-01', paidHours: 8, jobHours: 4 }), expect.objectContaining({ start: '2031-07-01', paidHours: 16, jobHours: 6 })]);
  });

  test('equipment: a repair counts in its Eastern month, fuel is in the item cost, and down time is the hours inside the period', async () => {
    const { equipmentCharts } = require('../services/equipment-charts');
    const [truck, rig] = [await add('equipment', { name: 'Sample truck' }), await add('equipment', { name: 'Sample rig' })];
    const repair = (id, at, cost) => ({ equipment_id: id, task_name: 'Synthetic', performed_at: at, total_cost: cost });
    await trx('maintenance_records').insert([repair(truck, '2031-07-01T03:00:00Z', 80), repair(rig, '2031-07-02T15:00:00Z', 50), repair(rig, '2031-07-03T15:00:00Z', 0)]);
    await trx('mileage_log').insert({ equipment_id: truck, trip_date: '2031-07-10', distance_miles: 20 });
    await trx('bank_transactions').insert({ account_label: 'sample-card', account_type: 'card', txn_date: '2031-07-10', description: 'SHELL OIL 0001', amount: 40, direction: 'debit', row_hash: 'sample-fuel' });
    await trx('equipment_downtime_log').insert([
      { equipment_id: rig, started_at: '2031-07-20T15:00:00Z' },
      { equipment_id: truck, started_at: '2031-07-01T15:00:00Z', ended_at: '2031-07-01T18:00:00Z' },
      { equipment_id: truck, started_at: '2030-12-31T05:00:00Z', ended_at: '2031-02-01T07:00:00Z' }, // 2 hours of it in the period
    ]);
    const feed = await equipmentCharts('6m', NOW);
    expect(feed.items).toEqual([{ id: truck, name: 'Sample truck', cost: 120 }, { id: rig, name: 'Sample rig', cost: 50 }]);
    expect(feed.buckets.slice(-2).map((b) => b.repairs)).toEqual([80, 50]);
    expect(feed.down).toEqual([{ id: rig, name: 'Sample rig', hours: 24, still_down: true }, { id: truck, name: 'Sample truck', hours: 5, still_down: false }]);
    expect((await equipmentCharts('last_year', NOW)).down).toEqual([{ id: truck, name: 'Sample truck', hours: 24, still_down: false }]);
  });

  test('equipment: fuel refunds above the fuel bought come off the repairs, and an item left at nothing is not shown', async () => {
    const { equipmentCharts } = require('../services/equipment-charts');
    const [truck, idle] = [await add('equipment', { name: 'Sample truck' }), await add('equipment', { name: 'Sample idle' })];
    await trx('maintenance_records').insert({ equipment_id: truck, task_name: 'Synthetic', performed_at: '2031-07-02T15:00:00Z', total_cost: 100 });
    await trx('mileage_log').insert([{ equipment_id: truck, trip_date: '2031-07-10', distance_miles: 20 }, { equipment_id: idle, trip_date: '2031-06-10', distance_miles: 20 }]);
    await trx('bank_transactions').insert({ account_label: 'sample-card', account_type: 'card', txn_date: '2031-07-10', description: 'SHELL OIL 0001', amount: 20, direction: 'credit', row_hash: 'sample-refund' });
    expect((await equipmentCharts('6m', NOW)).items).toEqual([{ id: truck, name: 'Sample truck', cost: 80 }]);
  });

  test('taxes: the parts add up to the profit, and a month that lost money is below zero', async () => {
    const { taxCharts } = require('../services/tax-charts');
    const rent = await trx('expense_categories').whereRaw("name NOT ILIKE '%material%'").first('id');
    await trx('expenses').insert({ description: 'Synthetic', amount: 90, tax_deductible_amount: 90, expense_date: '2031-06-10', category_id: rent.id });
    const feed = await taxCharts('6m', NOW);
    for (const part of [feed.total, ...feed.buckets]) expect(part.revenue - part.jobs - part.office - part.wear).toBeCloseTo(part.profit, 2);
    expect(feed.buckets.find((b) => b.start === '2031-06-01').profit).toBeLessThan(0);
    expect(feed.buckets).toHaveLength(6);
  });

  test('services: a margin counts costed visits only, and saved months of the period come before today', async () => {
    const { serviceCharts } = require('../services/service-charts');
    const id = await customer();
    await visit(id, '2031-07-01', { revenue: 100, total_job_cost: 40, gross_profit: 60 });
    await visit(id, '2031-07-02', { revenue: 300, total_job_cost: null });
    await visit(id, '2031-01-31', { revenue: 900, total_job_cost: 1 }); // the day before the period
    await trx('monthly_financial_snapshots').insert([['2031-01-01', 10, 1], ['2031-06-01', 20, 5]].map(([month, all, two]) => ({ month, recurring_customers: all, multi_service_customers: two })));
    const feed = await serviceCharts('6m', NOW);
    expect(feed.lines).toEqual([expect.objectContaining({ revenue: 400, visits: 2, costed: 1, margin: 60 })]);
    expect(feed.more.months).toEqual([{ month: '2031-06-01', customers: 20, withMore: 5 }, { month: '2031-07-01', today: true, customers: expect.any(Number), withMore: expect.any(Number) }]);
    expect(feed.zips.find(({ zip }) => zip === '00001')).toMatchObject({ revenue: 400, profit: 60 });
  });

  test('services: the ZIP with the most profit has its own row, however little it brings in', async () => {
    const { serviceCharts } = require('../services/service-charts');
    for (let n = 1; n <= 9; n += 1) await visit(await customer({ zip: `0010${n}` }), '2031-07-03', { revenue: 900, gross_profit: 10 });
    await visit(await customer(), '2031-07-03', { revenue: 100, gross_profit: 80 });
    expect((await serviceCharts('6m', NOW)).zips[0]).toMatchObject({ zip: '00001', profit: 80 });
  });

  test('business: office cost comes from the months saved, stops an hour from the visits with hours', async () => {
    const { businessCharts } = require('../services/business-charts');
    const id = await customer();
    await visit(id, '2031-07-01', { revenue: 100, labor_hours: 0.5 });
    await visit(id, '2031-07-02', { revenue: 100, labor_hours: 1 });
    await visit(id, '2031-07-03', { revenue: 100, labor_hours: null });
    await trx('monthly_financial_snapshots').insert([['2031-01-01', 9], ['2031-06-01', 11]].map(([month, perStop]) => ({ month, office_cost: perStop * 80, paid_stops: 80, office_cost_per_stop: perStop, owner_allowance: 0 })));
    const feed = await businessCharts('6m', NOW);
    expect(feed.office).toEqual([{ month: '2031-06-01', stops: 80, perStop: 11, ownerTime: false }]);
    expect(feed.buckets.at(-1)).toMatchObject({ start: '2031-07-01', stops: 2, hours: 1.5 });
    expect(feed.owner.reason || feed.owner).toBeTruthy();
  });
});
