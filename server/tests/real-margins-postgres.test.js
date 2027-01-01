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
    // Measured: the GPS drive, its third of the van, and the products. The hour on the job is the owner's standard.
    // Yours: $10 on the job, $5 driving + $5 miles, $3 van, $5 products. Buyer: $30 + $15 at the all-in rate, $5 products.
    expect(lawn.yours).toEqual({ labor: 10, drive: 10, van: 3, cost: 28, measuredPct: 57, kept: 72, marginPct: 72, keptPerHour: 48, returns: 0 });
    expect(lawn.buyer).toEqual({ labor: 30, drive: 15, van: 0, cost: 50, measuredPct: 40, kept: 50, marginPct: 50, keptPerHour: 33.33, returns: 0 });
    expect(mosquito.yours).toEqual(lawn.yours);
    expect(mosquito.buyer).toEqual(lawn.buyer);
    expect(margins).toMatchObject({ buyerRate: 30, reconciled: true });
  });

  it('counts as measured only what has a record behind it', async () => {
    const share = async (key) => serviceOf(await read(), key).buyer.measuredPct;
    // An hour on the job is $30 and the default 10 minute drive has no GPS.
    const hour = { labor_cost: 40, drive_cost: 8, total_cost: 48, revenue: 100 };
    await visit('2026-12-10', 'Bed Bug Treatment Service', hour, { scheduled: { estimated_duration_minutes: 60 } }); // nothing timed it: the booked length
    expect(await share('bed_bug')).toBe(0);
    await visit('2026-12-11', 'Termite Trenching Service', hour, { scheduled: { estimated_duration_minutes: 90 } }); // timed by the clock
    const { labor, cost } = serviceOf(await read(), 'termite').buyer;
    expect(labor).toBe(30);
    expect(await share('termite')).toBe(Math.round((30 / cost) * 100));
    // Bait nobody logged is a default amount; the bill tied to the visit is real.
    const bait = [{ product_id: randomUUID(), qty: 16, unit: 'g', line: 6, source: 'service_product_usage_default' }];
    await visit('2026-12-12', 'Rodent Bait Station Service', { products_cost: 6, products_used: JSON.stringify(bait), total_cost: 10 }); // $4 of bills, no time
    expect(await share('rodent')).toBe(40);
  });

  it('counts a time the office corrected as measured, on a service with standard minutes too', async () => {
    const hour = { labor_cost: 40, total_cost: 40, revenue: 100 };
    await visit('2026-12-10', 'Pest Control Service', hour);
    expect(serviceOf(await read(), 'pest').buyer.measuredPct).toBe(0);
    await visit('2026-12-11', 'Pest Control Service', hour, { scheduled: { time_on_site_adjusted_minutes: 60 } });
    expect(serviceOf(await read(), 'pest').buyer.measuredPct).toBe(50);
    const noted = await visit('2026-12-12', 'Pest Control Service', hour);
    const [record] = await trx('service_records').insert({ customer_id: customerId, technician_id: technicianId, scheduled_service_id: noted, service_date: '2026-12-12', service_type: 'Pest Control Service', status: 'completed', structured_notes: JSON.stringify({ timeOnSiteAdjusted: true }) }).returning('id');
    await trx('job_costs').where({ scheduled_service_id: noted }).update({ service_record_id: record.id });
    expect(serviceOf(await read(), 'pest').buyer.measuredPct).toBe(33); // marked, with no corrected time saved: job costing kept the standard
    await trx('scheduled_services').where({ id: noted }).update({ service_time_minutes: 60 });
    expect(serviceOf(await read(), 'pest').buyer.measuredPct).toBe(67);
  });

  it('counts the default miles of a GPS drive with no mileage as an estimate', async () => {
    await visit('2026-12-10', 'Lawn Care Service', { labor_cost: 40, drive_cost: 8, total_cost: 48, revenue: 100 }, { leg: { drive_minutes: 30, drive_miles: null } });
    const { yours, buyer } = serviceOf(await read(), 'lawn');
    expect(yours.measuredPct).toBe(Math.round((6 / yours.cost) * 100)); // half an hour of pay and $1 of van
    expect(buyer.measuredPct).toBe(33); // $15 of $45: this column has no mileage of its own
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
    expect(serviceOf(margins, 'lawn')).toMatchObject({ driveMinutes: 12, trips: 1, trackedTrips: 0 });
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

  it("counts the truck's own minutes at a stop, never a drive past or a parked truck, and says how many are estimates", async () => {
    // Each is costed at the owner's 30 minutes ($20 at $40 an hour) and billed $100.
    const costs = { labor_cost: 20, total_cost: 20, revenue: 100 };
    const stop = (gps_on_site_minutes) => ({ leg: { gps_on_site_minutes } });
    const minutesAt = async (options, service = 'Quarterly Pest Control Service') => {
      await trx('visit_gps_legs').del();
      await trx('job_costs').del();
      await visit('2026-12-01', service, costs, options);
      const { onJobMinutes, estimatedTime, buyer, yours } = serviceOf(await read(), 'pest');
      return { onJobMinutes, estimatedTime, labor: buyer.labor, yours: yours.labor };
    };
    const standard = { onJobMinutes: 30, estimatedTime: 1, labor: 15, yours: 5 };
    expect(await minutesAt(stop(48))).toEqual({ onJobMinutes: 48, estimatedTime: 0, labor: 24, yours: 8 });
    expect(await minutesAt(stop(5))).toMatchObject({ onJobMinutes: 5, estimatedTime: 0 });
    expect(await minutesAt(stop(4.9))).toEqual(standard);
    expect(await minutesAt(stop(120))).toMatchObject({ onJobMinutes: 120, estimatedTime: 0 });
    expect(await minutesAt(stop(121))).toEqual(standard);
    expect(await minutesAt(stop(null))).toEqual(standard);
    expect(await minutesAt({ leg: { status: 'ambiguous', gps_on_site_minutes: 48 } })).toEqual(standard);
    expect(await minutesAt()).toEqual(standard);
    // A job booked for three hours can hold the truck for five.
    expect(await minutesAt({ ...stop(300), scheduled: { estimated_duration_minutes: 180 } })).toMatchObject({ onJobMinutes: 300, estimatedTime: 0 });
    // The office's correction stands over the truck.
    expect(await minutesAt({ ...stop(48), scheduled: { time_on_site_adjusted_minutes: 30 } })).toMatchObject({ onJobMinutes: 30, estimatedTime: 0 });
  });

  it('splits one stop between the services done as one visit, and never counts it twice', async () => {
    const grouped = (gps_on_site_minutes) => ({ leg: { leg_group_key: 'one-visit', gps_on_site_minutes } });
    const both = async (stop, pestScheduled = {}) => {
      await trx('visit_gps_legs').del();
      await trx('job_costs').del();
      await visit('2026-12-01', 'Quarterly Pest Control Service', { labor_cost: 20, total_cost: 20, revenue: 100 }, { ...grouped(stop), scheduled: pestScheduled }); // 30 minutes
      await visit('2026-12-01', 'Lawn Care Service', { labor_cost: 10, total_cost: 10, revenue: 50 }, grouped(stop)); // 15 minutes
      const margins = await read();
      return ['pest', 'lawn'].map((key) => [serviceOf(margins, key).onJobMinutes, serviceOf(margins, key).estimatedTime]);
    };
    expect(await both(60)).toEqual([[40, 0], [20, 0]]);
    expect(await both(6)).toEqual([[4, 0], [2, 0]]); // the stop is judged whole, not each share
    expect(await both(121)).toEqual([[30, 1], [15, 1]]);
    // The office set the pest visit's 30 minutes: the lawn has the rest of the stop, or its own time when none is left.
    expect(await both(50, { time_on_site_adjusted_minutes: 30 })).toEqual([[30, 0], [20, 0]]);
    expect(await both(30, { time_on_site_adjusted_minutes: 30 })).toEqual([[30, 0], [15, 1]]);
  });

  it('judges a stop shared by visits booked apart as one stop', async () => {
    const both = async (stop, present = 2) => {
      await trx('visit_gps_legs').del();
      await trx('job_costs').del();
      const leg = { gps_arrived_at: '2026-12-01T15:00:00Z', gps_on_site_minutes: stop / 2, shared_stop_count: 2 };
      await visit('2026-12-01', 'Quarterly Pest Control Service', { labor_cost: 20, total_cost: 20, revenue: 100 }, { leg }); // 30 minutes
      if (present === 2) await visit('2026-12-01', 'Lawn Care Service', { labor_cost: 10, total_cost: 10, revenue: 50 }, { leg }); // 15 minutes
      const margins = await read();
      return ['pest', 'lawn'].slice(0, present).map((key) => [serviceOf(margins, key).onJobMinutes, serviceOf(margins, key).estimatedTime]);
    };
    expect(await both(9)).toEqual([[6, 0], [3, 0]]); // two shares of 4.5 minutes are one real stop
    expect(await both(240)).toEqual([[30, 1], [15, 1]]); // two shares of 120 minutes are one parked truck
    expect(await both(60)).toEqual([[40, 0], [20, 0]]);
    expect(await both(60, 1)).toEqual([[30, 0]]); // the other visit has no costs yet: its share is not this one's
  });

  it('leaves the stored costs of a visit as they are', async () => {
    const id = await visit('2026-12-01', 'Quarterly Pest Control Service', { labor_cost: 20, total_cost: 20, revenue: 100 }, { leg: { gps_on_site_minutes: 48 } });
    const stored = () => trx('job_costs').where({ scheduled_service_id: id }).first();
    const before = await stored();
    await read();
    expect(await stored()).toEqual(before);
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

  describe('a free return visit', () => {
    const PEST = 'Quarterly Pest Control Service';
    const RETURN = 'Pest Control Re-Service';
    const COSTS = { labor_cost: 12, drive_cost: 7, products_cost: 4, total_cost: 25 }; // $2 of it is a bill
    /** A finished visit with its record, as the office leaves it. */
    const done = async (date, type, costs, scheduled = {}) => {
      const id = await visit(date, type, costs, { scheduled });
      await trx('service_records').insert({ customer_id: customerId, technician_id: technicianId, scheduled_service_id: id, service_date: date, service_type: type, status: 'completed', is_callback: scheduled.is_callback === true });
      return id;
    };
    const comeBack = (date, scheduled = {}, type = RETURN) => done(date, type, COSTS, { is_callback: true, ...scheduled });
    const counts = (margins) => ['pest', 'cockroach', 'returns'].map((key) => [serviceOf(margins, key).visits, serviceOf(margins, key).returns]);

    it('is a cost of the service that caused it, and no visit of it', async () => {
      await done('2026-11-10', PEST, { ...COSTS, revenue: 100 });
      const alone = serviceOf(await read(), 'pest');
      await comeBack('2026-12-02');
      const margins = await read();
      const pest = serviceOf(margins, 'pest');
      expect(counts(margins)).toEqual([[1, 1], [0, 0], [0, 0]]);
      for (const part of ['visits', 'billed', 'products', 'other', 'onJobMinutes', 'driveMinutes', 'trips', 'noProducts', 'productLines']) expect(pest[part]).toEqual(alone[part]);
      expect(pest.buyer).toMatchObject({ labor: alone.buyer.labor, drive: alone.buyer.drive });
      expect(pest.buyer.returns).toBeGreaterThan(6);
      expect(pest.buyer.kept).toBeCloseTo(alone.buyer.kept - pest.buyer.returns, 2);
      expect(pest.buyer.cost).toBeCloseTo(pest.buyer.labor + pest.buyer.drive + pest.products + pest.other + pest.buyer.returns, 2);
      // In the month it was done, and in the same row of Made by name.
      expect(pest.months.map((month) => [month.month, month.visits, month.returns])).toEqual([['2026-11', 1, 0], ['2026-12', 0, 1]]);
      expect(margins.byName[PEST]).toMatchObject({ visits: 1, returns: 1, buyer: { kept: pest.buyer.kept } });
      expect(margins.total.visits).toBe(2);
      expect(margins.reconciled).toBe(true);
    });

    it('goes by its link first, else by the newest visit that fits', async () => {
      const roach = await done('2026-11-01', 'Cockroach Treatment Service', { ...COSTS, revenue: 200 });
      await done('2026-11-10', PEST, { ...COSTS, revenue: 100 });
      await done('2026-11-20', 'Waves Assessment', COSTS); // a free look causes no return
      const id = await comeBack('2026-12-02');
      expect(counts(await read())).toEqual([[1, 1], [1, 0], [0, 0]]);
      await trx('scheduled_services').where({ id }).update({ corrects_visit_id: roach, corrects_visit_set_by: 'office' });
      const margins = await read();
      expect(counts(margins)).toEqual([[1, 0], [1, 1], [0, 0]]);
      expect(margins.reconciled).toBe(true);
    });

    it('stays a row of its own when its cause is not known', async () => {
      await done('2026-10-02', PEST, { ...COSTS, revenue: 100 });
      await comeBack('2026-10-20', { corrects_visit_set_by: 'cleared' }); // the office said none of them
      await comeBack('2026-12-20'); // more than 60 days after
      await comeBack('2026-10-21', {}, 'Lawn Care Re-Service'); // no lawn visit
      const margins = await read();
      expect(counts(margins)).toEqual([[1, 0], [0, 0], [3, 0]]);
      expect(margins.reconciled).toBe(true);
    });

    it('stays a row of its own when the service it corrects has no visit in the period', async () => {
      await done('2026-09-20', PEST, { ...COSTS, revenue: 100 }); // before the period
      await comeBack('2026-10-05');
      const margins = await read();
      expect(counts(margins)).toEqual([[0, 0], [0, 0], [1, 0]]);
      expect(margins.reconciled).toBe(true);
    });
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

  it('lists what each ad platform charged in the months shown, and puts none of it on a visit', async () => {
    await trx('ad_performance_daily').del();
    await visit('2026-12-10', 'Lawn Care Service', { labor_cost: 40, total_cost: 40, revenue: 100 });
    const before = await read();
    expect(before.ads).toEqual([]);
    const charged = async (platform, days) => {
      const campaign_id = randomUUID();
      await trx('ad_campaigns').insert({ id: campaign_id, campaign_name: `Sample ${platform}`, platform });
      await trx('ad_performance_daily').insert(Object.entries(days).map(([date, cost]) => ({ campaign_id, date, cost })));
    };
    await charged('google_lsa', { '2026-11-20': 50.05, '2026-12-01': 20 });
    await charged('google_ads', { '2026-09-30': 500, '2026-10-01': 10.1, '2026-12-02': 5.2 }); // September is before the three months
    await charged('google_ads', { '2026-12-02': 100 });
    await charged('facebook', { '2026-12-02': 0 });
    const after = await read();
    expect(after.ads).toEqual([{ name: 'Google Ads', spend: 115.3 }, { name: 'Google Local Services', spend: 70.05 }]);
    expect([after.total, after.services]).toEqual([before.total, before.services]);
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
    expect((await read()).office).toEqual({ month: '2026-11', bills: 25, onVisits: 0, yours: { kept: 88, after: 63 }, buyer: { kept: 70, after: 45 } });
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
});
