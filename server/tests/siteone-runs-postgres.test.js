// The SiteOne line of the Margins screen, on real PostgreSQL (one rolled-back transaction per test).
// All names and numbers are synthetic. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { getRealMargins } = require('../services/real-margins');
const { SITEONE } = require('../services/truck-stops');

jest.setTimeout(60000);
const NOW = new Date('2004-03-20T17:00:00Z');
const OFFICE = { lat: 27.43, lng: -82.40 };
const LAWN = { lat: 27.50, lng: -82.45 };
const NORTH = SITEONE[238].pin;
const NEXT_DOOR = { lat: NORTH.lat + 0.0045, lng: NORTH.lng }; // 500 meters on

postgres('SiteOne on the Margins screen (live Postgres)', () => {
  const gate = process.env.GATE_TECH_COST_RATES;
  let database;
  let trx;
  let customer_id;
  let technician_id;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const local = ['localhost', '127.0.0.1'].includes(target.hostname);
    if (!local || !(target.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname))) throw new Error('Use the isolated test database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => {
    if (gate === undefined) delete process.env.GATE_TECH_COST_RATES; else process.env.GATE_TECH_COST_RATES = gate;
    if (database) await database.destroy();
  });
  beforeEach(async () => {
    process.env.GATE_TECH_COST_RATES = 'true';
    trx = await database.transaction();
    await trx('job_costs').del();
    await trx('trip_links').del();
    await trx('pricing_config').insert({ config_key: 'global_labor_rate', name: 'Labor', category: 'global', data: JSON.stringify({ value: 30 }) }).onConflict('config_key').merge(['data']);
    const equipment_id = randomUUID();
    [customer_id, technician_id] = [randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('technicians').insert({ id: technician_id, name: 'Sample Tech' });
    await trx('equipment').insert({ id: equipment_id, name: 'Sample van', category: 'vehicle' });
    // $10 an hour; the van is $2 a worked hour and $0.50 a mile.
    await trx('technician_cost_cards').insert({
      technician_id, effective_date: '2004-01-01', kind: 'imputed', imputed_hourly_rate: 10, paid_hours_per_week: 40, paid_hours_per_day: 8, paid_days_off_per_year: 0, vehicle_equipment_id: equipment_id,
    });
    await trx('vehicle_cost_cards').insert({ equipment_id, effective_date: '2004-01-01', loss_of_value_per_year: 4160, insurance_per_year: 0, loan_interest_per_year: 0, other_fixed_per_year: 0, fuel_per_mile: 0.3, upkeep_per_mile: 0.2 });
  });
  afterEach(() => trx.rollback());

  let next = 0;
  const trip = async (day, leaves, arrives, from, to, miles, fields = {}) => {
    const bouncie_trip_id = `sample-${next += 1}`;
    const mileage_log_id = randomUUID();
    await trx('mileage_log').insert({
      id: mileage_log_id, bouncie_trip_id, vehicle_id: 'sample-van', trip_date: day, distance_miles: miles, start_lat: from?.lat, start_lng: from?.lng, end_lat: to?.lat, end_lng: to?.lng,
    });
    await trx('trip_links').insert({
      bouncie_trip_id, mileage_log_id, technician_id, vehicle_imei: 'sample-van', trip_start: `${day}T${leaves}:00-05:00`, trip_end: `${day}T${arrives}:00-05:00`, distance_miles: miles,
      ends_at_kind: 'other', suggested_purpose: 'unclassified', algorithm_version: 1, ...fields,
    });
    return bouncie_trip_id;
  };
  const visit = async (day, drive_trip_ids) => {
    const [id, service_type] = [randomUUID(), 'Lawn Care Service'];
    await trx('scheduled_services').insert({ id, customer_id, scheduled_date: day, service_type, status: 'completed' });
    await trx('job_costs').insert({ scheduled_service_id: id, customer_id, technician_id, service_date: day, service_type, revenue: 100, labor_cost: 10, drive_cost: 6, products_cost: 0, total_cost: 16, products_used: '[]' });
    if (drive_trip_ids) await trx('visit_gps_legs').insert({ scheduled_service_id: id, leg_group_key: id, technician_id, service_date: day, status: 'matched', algorithm_version: 1, drive_minutes: 30, drive_miles: 9, drive_trip_ids });
  };
  const read = async () => (await getRealMargins(trx, { months: 3, now: NOW })).siteOne;

  test('a run from the office and back counts both drives and the time there, at the rates of the screen', async () => {
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    await trip('2004-03-02', '08:45', '09:00', NORTH, OFFICE, 4);
    const line = await read();
    // Yours: $5 for the half hour there, $5 for the drives and $4 of miles, $2 of van. Buyer: $30 an hour.
    expect(line).toMatchObject({ known: true, stops: 1, untimed: 0, minutes: 30, driveMinutes: 30, miles: 8, yours: { labor: 5, drive: 9, van: 2, cost: 16 }, buyer: { labor: 15, drive: 15, van: 0, cost: 30 } });
    expect(line.months).toEqual([expect.objectContaining({ month: '2004-03', days: 1, noGps: 0, stops: 1 })]);
  });

  test('a drive a visit already holds is not counted again, and its service does not move', async () => {
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    const away = await trip('2004-03-02', '08:45', '09:05', NORTH, LAWN, 6, { ends_at_kind: 'visit' });
    await visit('2004-03-02', [away]);
    const { siteOne, total, reconciled } = await getRealMargins(trx, { months: 3, now: NOW });
    expect(siteOne).toMatchObject({ stops: 1, minutes: 30, driveMinutes: 15, miles: 4 });
    expect([total.driveMinutes, reconciled]).toEqual([30, true]);
  });

  test('a short stop inside one visit drive is that drive', async () => {
    const there = await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    const away = await trip('2004-03-02', '08:18', '08:40', NORTH, LAWN, 6, { ends_at_kind: 'visit' });
    await visit('2004-03-02', [there, away]);
    expect(await read()).toMatchObject({ stops: 1, minutes: 0, driveMinutes: 0, miles: 0, yours: { cost: 0 } });
  });

  test('the van moved on the lot is one stop; both stores in a row count the drive between them once', async () => {
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    await trip('2004-03-02', '08:20', '08:21', NORTH, { ...NORTH, lat: NORTH.lat + 0.0004 }, 0.1);
    await trip('2004-03-02', '08:35', '09:05', NORTH, SITEONE[9].pin, 14);
    await trip('2004-03-02', '09:15', '09:35', SITEONE[9].pin, OFFICE, 12);
    expect(await read()).toMatchObject({ stops: 2, untimed: 0, minutes: 30, driveMinutes: 65, miles: 30 });
  });

  test('the place next door and a visit at the store are not store runs', async () => {
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NEXT_DOOR, 4);
    await trip('2004-03-02', '08:45', '09:00', NEXT_DOOR, NORTH, 1, { ends_at_kind: 'visit' });
    await trip('2004-03-02', '09:45', '10:00', NORTH, OFFICE, 4);
    expect(await read()).toMatchObject({ known: true, stops: 0, yours: { cost: 0 }, buyer: { cost: 0 } });
  });

  test('a stop with a lost trip after it has no time, and is never guessed', async () => {
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    await trip('2004-03-02', '11:00', '11:30', LAWN, OFFICE, 9);
    expect(await read()).toMatchObject({ stops: 1, untimed: 1, minutes: 0, driveMinutes: 15, miles: 4 });
  });

  test('a lost trip away is not paired with the next time the van leaves the store', async () => {
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    await trip('2004-03-02', '10:00', '10:15', LAWN, NORTH, 6); // how it got from the store to the lawn is not known
    await trip('2004-03-02', '10:30', '10:45', NORTH, OFFICE, 4);
    expect(await read()).toMatchObject({ stops: 2, untimed: 1, minutes: 15, driveMinutes: 45, miles: 14 });
  });

  test('the cost cards are read once, and a technician with only a store run has one too', async () => {
    await visit('2004-03-02');
    const reads = [];
    trx.on('query', ({ sql, bindings }) => { if (/^select distinct .* from "technician_cost_cards"/.test(sql)) reads.push(String(bindings)); }); // once for each card loaded
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    await trip('2004-03-02', '08:45', '09:00', NORTH, OFFICE, 4);
    expect((await read()).yours.cost).toBe(16);
    expect(reads).toHaveLength(1);
    await trx('job_costs').del();
    expect((await read()).yours.cost).toBe(16);
  });

  test('a month without GPS has no figure, and a part of one says how many days', async () => {
    await visit('2004-01-12');
    await visit('2004-02-10');
    await visit('2004-02-11');
    await trip('2004-02-11', '08:00', '08:15', OFFICE, LAWN, 4);
    await visit('2004-03-02');
    await trip('2004-03-02', '08:00', '08:15', OFFICE, null, 4); // where it ended is not known
    const line = await read();
    expect(line.months).toEqual([
      { month: '2004-01', days: 1, noGps: 1, stops: null, yours: null, buyer: null },
      expect.objectContaining({ month: '2004-02', days: 2, noGps: 1, stops: 0 }),
      { month: '2004-03', days: 1, noGps: 1, stops: null, yours: null, buyer: null },
    ]);
  });

  test('nothing tracked at all is unknown, never $0, and today is left for tomorrow', async () => {
    expect(await read()).toMatchObject({ known: false, months: [] });
    await visit('2004-03-02');
    await visit('2004-03-20');
    const line = await read();
    expect(line).toMatchObject({ known: false, months: [{ month: '2004-03', days: 1, noGps: 1, stops: null }] });
  });

  test('with the cost cards off there is no Yours figure', async () => {
    delete process.env.GATE_TECH_COST_RATES;
    await trip('2004-03-02', '08:00', '08:15', OFFICE, NORTH, 4);
    await trip('2004-03-02', '08:45', '09:00', NORTH, OFFICE, 4);
    expect(await read()).toMatchObject({ yours: null, buyer: { cost: 30 } });
  });
});
