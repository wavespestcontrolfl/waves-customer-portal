const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
/**
 * The shared day reads of one offer list (scheduling/route-days.js), on real PostgreSQL: each technician-day comes out the
 * same as when it is read on its own, and a longer list costs little more. Synthetic rows in one rolled-back transaction.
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
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(120000);

const DAYS = [5, 6, 7].map((n) => etDateString(addETDays(new Date(), n)));
const ON = { GATE_ADMIN_ARRIVAL_WINDOWS: 'true', GATE_SCHEDULING_CAPACITY: 'plan', GATE_BOOKING_ROUTE_OFFERS: 'true' };
const PIN = { lat: 27.41, lng: -82.41 };
const hours = (n) => mockConn.raw(`NOW() + INTERVAL '${n} hours'`);

maybeDescribe('the days of one offer list, read together', () => {
  let database; let techs; let customers; let visits;
  const saved = {};

  beforeAll(() => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    for (const key of Object.keys(ON)) saved[key] = process.env[key];
  });
  afterAll(async () => {
    if (database) await database.destroy();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });

  async function customer(n) {
    const id = randomUUID();
    customers.push(id);
    await mockConn('customers').insert({
      id, first_name: `Days${n}zq`, last_name: 'Fixturezq', email: `${id}@example.invalid`, phone: `+1941555${6000 + n}`, address_line1: `${n} Days Test Lane`,
      city: 'Test City', state: 'FL', zip: '00000', latitude: 27.4 + n / 500, longitude: -82.4, active: true, pipeline_stage: 'active_customer',
    });
    await mockConn('customer_properties').insert({
      customer_id: id, is_primary: true, active: true, address_line1: `${n} Days Test Lane`, city: 'Test City', state: 'FL', zip: '00000', property_sqft: 1500 + n * 100,
    });
    await mockConn('customer_turf_profiles').insert({ customer_id: id, lawn_sqft: 3000 + n * 500 });
    return id;
  }
  async function visit(name, date, hour, extra = {}) {
    visits[name] = randomUUID();
    await mockConn('scheduled_services').insert({
      id: visits[name], customer_id: customers[0], technician_id: techs[0], scheduled_date: date, service_type: 'Quarterly Pest Control Service',
      status: 'pending', window_start: `${hour}:00`, window_end: `${hour + 1}:00`, estimated_duration_minutes: 60, is_recurring: true, ...extra,
    });
    return visits[name];
  }
  // Told `hour` by a delivered 24-hour text, then moved an hour later by a booking.
  async function slidLater(name, customerId, date, hour) {
    await mockConn('reschedule_log').insert({
      scheduled_service_id: visits[name], customer_id: customerId, original_date: date, new_date: date, original_window: `${hour}:00-${hour + 1}:00`,
      new_window: `${hour + 1}:00-${hour + 2}:00`, reason_code: 'other', initiated_by: 'booking_make_room',
    });
    await mockConn('messaging_audit_log').insert({
      to_hash: 'zq', body_hash: 'zq', to_last4: '0000', customer_id: customerId, appointment_id: visits[name], purpose: 'appointment_reminder_24h', channel: 'sms',
      audience: 'customer', provider_message_id: `SM${randomUUID().replace(/-/g, '')}`, sent_at: new Date(Date.now() - 3600000),
      metadata: JSON.stringify({ rendered_slot_ms: parseETDateTime(`${date}T${hour}:00`).getTime(), scheduled_service_id: visits[name] }),
    });
  }

  beforeEach(async () => {
    Object.assign(process.env, ON);
    mockConn = await database.transaction();
    techs = [randomUUID(), randomUUID()];
    customers = [];
    visits = {};
    await mockConn('technicians').insert(techs.map((id, i) => ({
      id, name: `Synthetic Days ${i}`, employment_status: 'active', field_dispatchable: true, ramp_extra_minutes: i * 10,
    })));
    for (let n = 1; n <= 5; n += 1) await customer(n);
    const [a, b, c, d, e] = customers;
    for (const [i, date] of DAYS.entries()) {
      await visit(`pest${i}`, date, 9, { customer_id: a });
      await visit(`lawn${i}`, date, 11, { customer_id: b, service_type: 'Lawn Care', recurring_pattern: 'monthly' });
      await visit(`other${i}`, date, 10, { customer_id: c, technician_id: techs[1] });
    }
    await mockConn('scheduled_service_addons').insert({ scheduled_service_id: visits.pest1, service_name: 'Rodent Bait Station Service', recurring_pattern: 'quarterly' });
    await visit('unassigned', DAYS[0], 14, { customer_id: d, technician_id: null });
    await visit('cancelled', DAYS[0], 15, { customer_id: d, status: 'cancelled' });
    // Staff-booked with an old hold stamp, another customer's live hold, and a lapsed one.
    await visit('stamped', DAYS[1], 13, { customer_id: d, reservation_expires_at: hours(-2) });
    await visit('held', DAYS[1], 14, { customer_id: null, reservation_expires_at: hours(1), ...PIN });
    await visit('lapsed', DAYS[1], 15, { customer_id: null, reservation_expires_at: hours(-1), ...PIN });
    await visit('slid', DAYS[2], 14, { customer_id: e });
    await slidLater('slid', e, DAYS[2], 13);
    await visit('moving', DAYS[0], 16, { customer_id: e, service_type: 'Rodent Bait Station Service' });
    await mockConn('tech_schedule_blocks').insert([
      { technician_id: techs[0], date: DAYS[0], start_time: '12:00', end_time: '13:00', block_type: 'personal' },
      { technician_id: techs[1], date: DAYS[0], start_time: '08:00', end_time: '09:00', block_type: 'personal' },
    ]);
    await mockConn('calendar_reminders').insert([techs[0], techs[1]].map((id, i) => ({
      title: `Synthetic ${i}`, kind: 'reminder', reminder_date: DAYS[1], reminder_time: `${15 + i}:00`, duration_minutes: 30, assigned_to_id: id, created_by_id: id, status: 'active',
    })));
  });
  afterEach(async () => { if (mockConn) await mockConn.rollback(); });

  // Rows come back in no set order, so both sides are put in one.
  const plain = (context) => ({
    ...context,
    rows: [...context.rows].sort((x, y) => String(x.id).localeCompare(String(y.id))),
    blocks: [...context.blocks].sort((x, y) => String(x.id).localeCompare(String(y.id))),
  });
  const route = () => require('../services/scheduling/arrival-route');
  const shared = (now) => require('../services/scheduling/route-days').createRouteDays({ conn: mockConn, now });
  const NEW_VISIT = () => ({ prospective: { ...PIN, estimated_duration_minutes: 60, service_type: 'Quarterly Pest Control Service' } });
  const MOVED_VISIT = () => ({ serviceId: visits.moving });

  test.each([
    ['a new visit', NEW_VISIT, 'loadArrivalRouteContext'],
    ['a new visit, on the saved route', NEW_VISIT, 'loadSavedRouteContext'],
    ['a stored visit that moves', MOVED_VISIT, 'loadArrivalRouteContext'],
  ])('%s: each technician-day is the one a read of its own gives', async (_name, target, loader) => {
    const now = new Date();
    const { withToldWindows } = require('../services/scheduling/told-window');
    const routeDays = shared(now);
    routeDays.want(DAYS);
    const pairs = DAYS.flatMap((date) => techs.map((technicianId) => ({ conn: mockConn, now, date, technicianId, cacheLocation: true, ...target() })));
    const together = await Promise.all(pairs.map((args) => route()[loader]({ ...args, routeDays })));
    for (const [i, args] of pairs.entries()) {
      const own = await route()[loader](args);
      expect(plain(together[i])).toEqual(plain(own));
      expect(plain(await withToldWindows(mockConn, together[i], now, routeDays))).toEqual(plain(await withToldWindows(mockConn, own, now)));
    }
    const rows = together.flatMap((context) => context.rows);
    const named = (name) => rows.filter((row) => row.id === visits[name]);
    // The fixture really holds what the two reads could differ on.
    expect(named('lapsed')).toHaveLength(0);
    expect(named('cancelled')).toHaveLength(0);
    expect(named('held').length).toBeGreaterThan(0);
    expect(named('stamped')).toHaveLength(loader === 'loadSavedRouteContext' ? techs.length : 0);
    expect(named('slid')[0].arrivalRange).toEqual({ startMin: 14 * 60, endMin: 15 * 60 });
    expect(named('lawn0')[0].property_sizing.turfSqFt).toBe(4000);
    expect(named('pest1')[0].property_sizing.addOnVisits).toHaveLength(1);
  });

  test('the blocks of a day are the technician\'s own and the shared ones, never another technician\'s', async () => {
    const { loadDayBlocks } = require('../services/scheduling/day-blocks');
    const routeDays = shared(new Date());
    for (const date of DAYS) {
      for (const technicianId of techs) {
        const own = await loadDayBlocks(mockConn, { date, technicianId, includeScheduleBlocks: true, includeReminders: true, keepInvalid: true });
        expect(await routeDays.blocks(date, { technicianId })).toEqual(own);
      }
    }
    expect(await routeDays.blocks(DAYS[0], { technicianId: techs[0] })).toHaveLength(1);
    expect(await routeDays.blocks(DAYS[1], { technicianId: techs[1] })).toHaveLength(1);
  });

  test('the make-room search reads the same stops for its days together as one by one', async () => {
    const env = require('../services/scheduling/booking-make-room')._internals.defaultDeps();
    const byId = (rows) => [...rows].sort((x, y) => x.id.localeCompare(y.id));
    const together = await env.loadDaysStops(mockConn, DAYS);
    for (const date of DAYS) expect(byId(together.get(date))).toEqual(byId(await env.loadDayStops(mockConn, date)));
    expect(together.get(DAYS[0]).length).toBeGreaterThan(2);
  });

  test('three days cost little more than one', async () => {
    const lookUps = async (dates, target) => {
      let count = 0;
      const seen = () => { count += 1; };
      mockConn.on('query', seen);
      const routeDays = shared(new Date());
      routeDays.want(dates);
      await Promise.all(dates.map((date) => route().loadArrivalRouteContext({ conn: mockConn, date, technicianId: techs[0], cacheLocation: true, ...target(), routeDays })));
      mockConn.removeListener('query', seen);
      return count;
    };
    expect(await lookUps(DAYS, NEW_VISIT)).toBeLessThan(1.5 * await lookUps([DAYS[2]], NEW_VISIT));
    expect(await lookUps(DAYS, MOVED_VISIT)).toBeLessThan(1.5 * await lookUps([DAYS[2]], MOVED_VISIT));
  });
});
