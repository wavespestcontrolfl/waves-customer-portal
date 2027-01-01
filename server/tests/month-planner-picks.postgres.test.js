const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
/**
 * The month planner on real PostgreSQL, from the schedule to the email's list (owner 2026-12-30): south visits stay on their Friday and others may
 * join it, one home never gets two services on a day, and no visit changes. Synthetic customers on far-future days. The whole test runs
 * inside one transaction that always rolls back, and it refuses any database but a private QA one or CI's.
 */
let mockConn;
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_t, _this, args) => mockConn(...args),
  get: (_t, prop) => {
    const value = mockConn[prop];
    return typeof value === 'function' ? value.bind(mockConn) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { runMultidayShadowIfEnabled } = require('../services/auto-dispatch/multiday-shadow-runner');

jest.setTimeout(120000);

const NOW = new Date('2097-06-05T09:41:00Z'); // 5:41 AM ET on Wednesday
const THURSDAY = '2097-06-13';
const FRIDAY = '2097-06-14';
const VENICE = { lat: 27.0998, lng: -82.4543 };
const NORTH = { lat: 27.588, lng: -82.426 };
const GATES = { GATE_AUTO_DISPATCH_MULTIDAY_SOLVER: 'shadow', GATE_AUTO_DISPATCH_FLEX_TIER: 'true', GATE_ZONE_ROUTE_DAYS: 'true', SOUTH_FUNNEL_ZONE_SLUGS: undefined, GATE_SCHEDULING_CAPACITY: undefined, GATE_TECH_START_POINTS: undefined };

maybeDescribe('month planner on real PostgreSQL', () => {
  let database;
  let techId;
  let n = 0;
  const saved = {};

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } });
    for (const [key, value] of Object.entries(GATES)) {
      saved[key] = process.env[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  afterAll(async () => {
    if (database) await database.destroy();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  beforeEach(async () => {
    process.env.GATE_ZONE_ROUTE_DAYS = 'true';
    mockConn = await database.transaction();
    techId = randomUUID();
    await mockConn('technicians').insert({ id: techId, name: 'Synthetic planner tech', employment_status: 'active', field_dispatchable: true });
    await mockConn('system_settings').where({ key: 'schedule_zone_route_days' }).del();
    await mockConn('service_zones').del();
    await mockConn('service_zones').insert([
      { zone_name: 'Venice / North Port', cities: ['Venice'], center_lat: VENICE.lat, center_lng: VENICE.lng },
      { zone_name: 'Parrish', cities: ['Parrish'], center_lat: NORTH.lat, center_lng: NORTH.lng },
    ]);
  });
  afterEach(async () => { await mockConn.rollback(); });

  async function customer(name, city) {
    n += 1;
    const id = randomUUID();
    await mockConn('customers').insert({
      id, first_name: name, last_name: 'Fixturezq', email: `${id}@example.invalid`, phone: `+1941555${String(4000 + n)}`,
      address_line1: `${400 + n} Planner Test Lane`, city, zip: '00000', active: true, pipeline_stage: 'active_customer',
    });
    return id;
  }
  async function visit(customerId, date, hour, at, mayMove = false) {
    const pad = (v) => String(v).padStart(2, '0');
    const [row] = await mockConn('scheduled_services').insert({
      customer_id: customerId, technician_id: techId, scheduled_date: date, service_type: 'Quarterly Pest Control Service', status: 'pending',
      window_start: `${pad(hour)}:00`, window_end: `${pad(hour + 1)}:00`, estimated_duration_minutes: 60, lat: at.lat, lng: at.lng,
      ...(mayMove ? { is_recurring: true, recurring_parent_id: randomUUID(), recurring_pattern: 'quarterly' } : { auto_dispatch_locked: true }),
    }).returning('id');
    return row.id;
  }

  test.each([
    ['true', [['North', 'Parrish', FRIDAY], ['South', 'Venice', FRIDAY]]],
    ['false', [['North', 'Parrish', FRIDAY], ['South', 'Venice', FRIDAY]]],
  ])('with the south Friday switch %s, the list has the right visits and nothing moves', async (gate, expected) => {
    process.env.GATE_ZONE_ROUTE_DAYS = gate;
    await visit(await customer('South', 'Venice'), THURSDAY, 9, VENICE, true);
    await visit(await customer('North', 'Parrish'), THURSDAY, 13, NORTH, true);
    await visit(await customer('SouthStays', 'Venice'), FRIDAY, 9, VENICE);
    await visit(await customer('NorthStays', 'Parrish'), FRIDAY, 14, NORTH);
    const rows = () => mockConn('scheduled_services').where({ technician_id: techId }).orderBy('id').select('id', 'scheduled_date', 'window_start', 'updated_at');
    const before = await rows();

    const plan = await runMultidayShadowIfEnabled({ conn: mockConn, now: NOW });

    expect(plan).toMatchObject({ status: 'shadow', degraded: false });
    expect(plan.picks.map((p) => [p.first_name, p.city, p.toDate]).sort()).toEqual(expected);
    expect(await rows()).toEqual(before);
  });

  test('no picks when the south Friday setting cannot be read', async () => {
    await visit(await customer('South', 'Venice'), THURSDAY, 9, VENICE, true);
    await visit(await customer('SouthStays', 'Venice'), FRIDAY, 9, VENICE);
    const broken = new Proxy(mockConn, {
      apply: (target, self, args) => (args[0] === 'system_settings' ? { where: () => ({ first: async () => { throw new Error('down'); } }) } : target(...args)),
    });
    expect(await runMultidayShadowIfEnabled({ conn: broken, now: NOW })).toMatchObject({ degraded: true, picks: [] });
  });

  test.each([[true, []], [false, [['Twice', FRIDAY]]]])('a home that already has a service on Friday (%s) is not given a second one', async (served, expected) => {
    const twice = await customer('Twice', 'Venice');
    await visit(twice, THURSDAY, 9, VENICE, true);
    await visit(served ? twice : await customer('Neighbor', 'Venice'), FRIDAY, 11, VENICE);

    const plan = await runMultidayShadowIfEnabled({ conn: mockConn, now: NOW });

    expect(plan.degraded).toBe(false);
    expect(plan.picks.map((p) => [p.first_name, p.toDate])).toEqual(expected);
  });

  test.each([['another day', '2097-06-12', [['Moved', FRIDAY]]], ['that Friday', FRIDAY, []]])('a visit the night run took off %s last week may move, only not back to it', async (_, left, expected) => {
    const moved = await visit(await customer('Moved', 'Venice'), THURSDAY, 9, VENICE, true);
    await visit(await customer('SouthStays', 'Venice'), FRIDAY, 9, VENICE);
    await mockConn('reschedule_log').insert({
      scheduled_service_id: moved, original_date: left, new_date: THURSDAY, original_window: '09:00-10:00', new_window: '09:00-10:00',
      reason_code: 'auto_dispatch', initiated_by: 'auto_dispatch', created_at: new Date('2097-06-01T09:10:00Z'),
    });

    const plan = await runMultidayShadowIfEnabled({ conn: mockConn, now: NOW });

    expect(plan.degraded).toBe(false);
    expect(plan.picks.map((p) => [p.first_name, p.toDate])).toEqual(expected);
  });

  test('a move that looks good on the map but saves under 5 minutes at the locked hours is not picked', async () => {
    process.env.GATE_ZONE_ROUTE_DAYS = 'false';
    const east = { lat: 27.45, lng: -82.35 };
    await visit(await customer('South', 'Venice'), THURSDAY, 12, VENICE, true);
    await visit(await customer('NorthEarly', 'Parrish'), FRIDAY, 10, NORTH);
    await visit(await customer('East', 'Parrish'), FRIDAY, 11, east);
    await visit(await customer('NorthLate', 'Parrish'), FRIDAY, 16, NORTH);

    expect(await runMultidayShadowIfEnabled({ conn: mockConn, now: NOW })).toMatchObject({ degraded: false, savedDriveMin: 0, picks: [] });
  });
});
