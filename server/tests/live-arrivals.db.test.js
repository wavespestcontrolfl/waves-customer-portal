/**
 * The Board's arrival times read from live Postgres: whose stops are read and in what order, which visits are left out, and where a
 * technician counts from. The times themselves are in live-arrivals.test.js. Rows are this run's own, inside a transaction undone at the end.
 */
const { driveMin } = require('../services/auto-dispatch/geo');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('live arrivals (live Postgres)', () => {
  let db;
  let trx;
  let loadLiveArrivals;
  // 9:30 AM in Florida, on a day no other test books.
  const NOW = new Date('2031-01-15T14:30:00Z');
  const A = { lat: 27.52, lng: -82.45 };
  const B = { lat: 27.4, lng: -82.5 };
  const TRUCK = { lat: 27.48, lng: -82.45 };

  beforeAll(async () => {
    db = require('../models/db');
    ({ loadLiveArrivals } = require('../services/scheduling/live-arrivals'));
    trx = await db.transaction();
  });
  afterAll(async () => { await trx?.rollback(); await db?.destroy(); });

  const add = async (table, fields) => (await trx(table).insert(fields).returning('*'))[0];
  const visit = (technician, customer, start, pin, more = {}) => add('scheduled_services', {
    technician_id: technician?.id ?? null, customer_id: customer.id, scheduled_date: '2031-01-15', service_type: 'Pest Control', status: 'confirmed',
    window_start: start, window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, ...pin, ...more,
  });

  it('gives each technician the stops they still have today, in the order of their route', async () => {
    const [one, two, idle] = [await add('technicians', { name: 'Sample One' }), await add('technicians', { name: 'Sample Two' }), await add('technicians', { name: 'Sample Idle' })];
    const customer = await add('customers', { first_name: 'Sample', last_name: 'Person', phone: '+15555550100', address_line1: '1 Sample St', city: 'Bradenton', state: 'FL', zip: '34203' });
    await trx('tech_status').insert({ tech_id: one.id, status: 'idle', ...TRUCK, location_updated_at: new Date() });
    const second = await visit(one, customer, '11:00', B, { route_order: 2 });
    const first = await visit(one, customer, '09:00', A, { route_order: 1 });
    const other = await visit(two, customer, '13:00', A);
    for (const status of ['cancelled', 'skipped', 'no_show', 'completed']) await visit(one, customer, '08:00', A, { status, ...(status === 'completed' ? { completed_at: new Date('2031-01-15T13:50:00Z') } : {}) });
    await visit(one, customer, '10:00', A, { scheduled_date: '2031-01-16' });
    await visit(null, customer, '10:00', A);

    const arrivals = await loadLiveArrivals({ conn: trx, now: NOW });
    expect(arrivals[idle.id]).toBeUndefined();
    expect(arrivals[one.id].map((stop) => stop.job_id)).toEqual([first.id, second.id]);
    // The position is older than the stop they finished at A since, so the first of these two is where they stand.
    expect(arrivals[one.id][0]).toEqual({ job_id: first.id, arrival_min: 9 * 60 + 30, late: false });
    expect(arrivals[one.id][1].arrival_min).toBe(11 * 60);
    expect(arrivals[two.id]).toEqual([{ job_id: other.id, arrival_min: 13 * 60, late: false }]);
  });

  it('counts from where the truck is', async () => {
    const tech = await add('technicians', { name: 'Sample Truck' });
    const customer = await add('customers', { first_name: 'Sample', last_name: 'Driver', phone: '+15555550101', address_line1: '2 Sample St', city: 'Bradenton', state: 'FL', zip: '34203' });
    await trx('tech_status').insert({ tech_id: tech.id, status: 'en_route', ...TRUCK, location_updated_at: new Date() });
    const stop = await visit(tech, customer, '08:00', B, { status: 'en_route' });
    const arrivals = await loadLiveArrivals({ conn: trx, now: NOW });
    expect(arrivals[tech.id]).toEqual([{ job_id: stop.id, arrival_min: 9 * 60 + 30 + driveMin(TRUCK, B), late: false }]);
  });
});
