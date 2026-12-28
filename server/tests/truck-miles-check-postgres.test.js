// The drive back from a job, and the nightly check that a truck's miles are being kept, on real PostgreSQL. Each test is one transaction, rolled back.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// Every query of the services under test goes through the test's own transaction.
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (target, _self, args) => target.connection(...args),
  get: (target, name) => (name === 'connection' ? target.connection : target.connection?.[name]),
  set: (target, name, value) => { target[name] = value; return true; },
}));

const { randomUUID } = require('node:crypto');

postgres('truck miles kept, on PostgreSQL', () => {
  const tag = randomUUID().slice(0, 8).toUpperCase();
  const imei = `imei-${tag}`;
  const NOW = new Date('2026-12-28T08:00:00Z'); // 3 AM Eastern
  const JOB = { lat: 26.1, lng: -81.1 };
  const OFFICE = { lat: 26.3, lng: -81.3 };
  const ELSEWHERE = { lat: 26.5, lng: -81.5 };
  let database;
  let db;
  let mileage;
  let check;
  let truckId;
  let customerId;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    db = require('../models/db');
    mileage = require('../services/bouncie-mileage');
    check = require('../services/truck-miles-check').checkTruckMiles;
  });
  beforeEach(async () => {
    db.connection = await database.transaction();
    // Only this suite's trips and tracker events count, until the rollback.
    await db('mileage_log').del();
    await db('bouncie_webhook_log').del();
    await db('notifications').whereRaw("metadata->>'dedupeKey' LIKE 'truck-miles:%'").del();
    [{ id: truckId }] = await db('equipment').insert({ name: `Synthetic Van ${tag}`, category: 'vehicle', status: 'active', current_miles: 1000, vin: `VIN${tag}`, serial_number: imei }).returning('id');
    [{ id: customerId }] = await db('customers').insert({ first_name: 'Synthetic', last_name: tag, email: `${tag}@example.invalid`, phone: '9415550142', latitude: JOB.lat, longitude: JOB.lng }).returning('id');
    await db('geo_fences').insert({ name: `Office ${tag}`, fence_type: 'business', lat: OFFICE.lat, lng: OFFICE.lng, radius_meters: 200, is_active: true });
  });
  afterEach(() => db.connection.rollback());
  afterAll(() => database.destroy());

  const visit = (status, day = '2026-12-10') => db('scheduled_services').insert({ customer_id: customerId, scheduled_date: day, status, service_type: 'Synthetic' });
  async function trip(from, to, patch = {}) {
    const [row] = await db('mileage_log').insert({
      vehicle_id: imei, source: 'bouncie', bouncie_trip_id: randomUUID(), trip_date: '2026-12-10', distance_miles: 10, purpose: 'unclassified',
      is_business: false, classification_method: 'needs_review', deduction_amount: 0, irs_rate: 0, equipment_id: truckId,
      start_lat: from.lat, start_lng: from.lng, end_lat: to.lat, end_lng: to.lng, ...patch,
    }).returning('id');
    return () => db('mileage_log').where({ id: row.id }).first();
  }
  const tagSince = (patch) => mileage.tagJobReturnTrips({ sinceDate: '2026-12-10', ...patch });

  test('a worked job straight back to the office is business, with no job of its own, and one step undoes it for good', async () => {
    await visit('completed');
    const read = await trip(JOB, OFFICE);
    await tagSince({ apply: false });
    expect(await read()).toMatchObject({ is_business: false });
    await tagSince();
    expect(await read()).toMatchObject({ is_business: true, purpose: 'business', classification_method: 'auto_job_return', deduction_amount: '7.60', job_id: null, customer_id: null });
    await mileage.revertAutoJobMatchedTrips({ startDate: '2026-12-10', endDate: '2026-12-10' });
    await tagSince();
    expect(await read()).toMatchObject({ is_business: false, classification_method: 'auto_reverted' });
  });

  test('left alone: no worked job, somewhere else, office to office, marked by hand, personal, and a day with no IRS rate', async () => {
    const unworked = await trip(JOB, OFFICE, { trip_date: '2026-12-11' });
    await visit('cancelled', '2026-12-11');
    await visit('completed');
    await visit('completed', '2027-01-05');
    const rows = [
      unworked, await trip(JOB, ELSEWHERE), await trip(ELSEWHERE, OFFICE), await trip(OFFICE, OFFICE),
      await trip(JOB, OFFICE, { classification_method: 'manual' }), await trip(JOB, OFFICE, { purpose: 'personal' }),
      await trip(JOB, OFFICE, { trip_date: '2027-01-05' }),
    ];
    await tagSince();
    for (const read of rows) expect((await read()).is_business).toBe(false);
  });

  test('every drive of a truck the tax register has at a confirmed 100% business is business; any other truck is left alone', async () => {
    const [{ id: taxId }] = await db('equipment_register').insert({
      name: `Synthetic Van ${tag}`, asset_category: 'vehicle', purchase_date: '2026-01-01', purchase_cost: 1000,
      make_model: `Synthetic van (VIN VIN${tag})`, active: true, business_use_pct: 100, business_use_confirmed: false,
    }).returning('id');
    const tax = (patch) => db('equipment_register').where({ id: taxId }).update(patch);
    const tag100 = () => mileage.tagAllBusinessTrips({ sinceDate: '2026-12-10' });
    const read = await trip(ELSEWHERE, ELSEWHERE);
    const left = [
      await trip(ELSEWHERE, ELSEWHERE, { classification_method: 'manual_review' }), await trip(ELSEWHERE, ELSEWHERE, { purpose: 'personal' }),
      await trip(ELSEWHERE, ELSEWHERE, { trip_date: '2027-01-05' }), await trip(ELSEWHERE, ELSEWHERE, { equipment_id: null }),
    ];
    await tag100();
    expect((await read()).is_business).toBe(false);
    await tax({ business_use_confirmed: true, business_use_pct: 80 });
    await tag100();
    expect((await read()).is_business).toBe(false);
    await tax({ business_use_pct: 100 });
    await tag100();
    expect(await read()).toMatchObject({ is_business: true, purpose: 'business', classification_method: 'auto_all_business', deduction_amount: '7.60' });
    for (const other of left) expect((await other()).is_business).toBe(false);
    expect(await db('mileage_daily_summary').where({ equipment_id: truckId }).first()).toMatchObject({ business_miles: '10.00' });
  });

  const tripEnd = (odometer, receivedAt) => db('bouncie_webhook_log').insert({
    event_type: 'trip-end', vehicle_imei: imei, webhook_verified: true, received_at: receivedAt,
    payload: JSON.stringify({ vin: `VIN${tag}`, end: { odometer, tripNumber: 1, timestamp: receivedAt } }),
  });
  const bells = () => db('notifications').whereRaw("metadata->>'dedupeKey' LIKE ?", ['truck-miles:%']).whereRaw('metadata::text LIKE ?', [`%${truckId}%`]).orderBy('created_at');

  test('miles behind the dash ring once and close themselves; a drive after the 1 AM job does not count', async () => {
    await tripEnd(1000.9, '2026-12-28T03:00:00.000Z');
    await tripEnd(1040, '2026-12-28T07:00:00.000Z');
    await check(NOW);
    expect(await bells()).toHaveLength(0);
    await tripEnd(1025.4, '2026-12-28T04:00:00.000Z');
    await check(NOW);
    await check(NOW);
    let [bell, ...more] = await bells();
    expect(more).toHaveLength(0);
    expect(bell).toMatchObject({ done_at: null });
    expect(bell.detail).toContain('The page says 1,000 and the dash said 1,025');
    await db('equipment').where({ id: truckId }).update({ current_miles: 1025 });
    await check(NOW);
    [bell] = await bells();
    expect(bell.done_at).not.toBeNull();
  });

  test('a tracker on no truck rings until its number is on one', async () => {
    await db('equipment').where({ id: truckId }).update({ serial_number: null });
    await tripEnd(1000, '2026-12-28T03:00:00.000Z');
    const read = () => db('notifications').whereRaw("metadata->>'dedupeKey' LIKE ?", [`truck-miles:unlinked:${imei}`]);
    await check(NOW);
    expect(require('../services/logger').error.mock.calls).toEqual([]);
    expect(await read()).toMatchObject([{ done_at: null }]);
    await db('equipment').where({ id: truckId }).update({ serial_number: imei });
    await check(NOW);
    expect((await read())[0].done_at).not.toBeNull();
    await db('equipment').where({ id: truckId }).update({ serial_number: null });
    await check(NOW);
    expect(await read()).toMatchObject([{ done_at: null, read_at: null }]);
  });

  test('trips on a day with no IRS rate ring once for the year', async () => {
    await trip(JOB, OFFICE, { trip_date: '2027-01-05' });
    await check(new Date('2027-01-06T08:00:00Z'));
    await check(new Date('2027-01-09T08:00:00Z')); // no trip the day before
    const rows = await db('notifications').whereRaw("metadata->>'dedupeKey' = 'truck-miles:irs-rate:2027'");
    expect(rows).toHaveLength(1);
    expect(rows[0].done_at).toBeNull();
    expect(rows[0].title).toContain('2027 IRS mileage rate');
  });
});
