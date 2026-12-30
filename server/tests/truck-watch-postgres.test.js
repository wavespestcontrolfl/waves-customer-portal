/**
 * Truck watch on real PostgreSQL (owner 2026-12-27): tracker events, visits and hours in, admin notifications out.
 * DB-gated: skips without DATABASE_URL, runs in CI. Every row is synthetic and removed afterwards; push is mocked.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ staffMfaPushFilter: (q) => q, sendToAdminUser: jest.fn(async () => {}) }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const db = require('../models/db');
const logger = require('../services/logger');
const { parseETDateTime } = require('../utils/datetime-et');

// A Wednesday, far from every other suite's days.
const DAY = '2031-03-12';
const NEXT = '2031-03-13';
const at = (clock, day = DAY) => parseETDateTime(`${day}T${clock}`);
const HOME = { lat: 27.1, lng: -82.4 };
const CUSTOMER = { lat: 27.3, lng: -82.5 };
const SHOP = { lat: 27.2, lng: -82.45 };
// The supplier place every migrated database has (20260401000099).
const SUPPLIER = { lat: 27.418, lng: -82.407 };

describeDb('truck watch', () => {
  const techIds = [];
  const customerIds = [];
  const imeis = [];
  const saved = { hours: process.env.GATE_TECH_SHIFT_HOURS, days: process.env.GATE_TECH_WORK_DAYS };
  const run = (when) => require('../services/truck-watch').runTruckWatch(when);

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TECH_SHIFT_HOURS = 'true';
    process.env.GATE_TECH_WORK_DAYS = 'true';
  });
  const cleanup = async () => {
    await db('notifications').whereRaw("metadata->>'technicianId' = ANY(?::text[])", [techIds]).del();
    await db('scheduled_services').whereIn('technician_id', techIds).del();
    await db('time_entries').whereIn('technician_id', techIds).del();
    await db('technician_absences').whereIn('technician_id', techIds).del();
    await db('tech_status').whereIn('tech_id', techIds).del();
    await db('bouncie_webhook_log').whereIn('vehicle_imei', imeis).del();
    await db('vehicle_locations').whereIn('bouncie_imei', imeis).del();
    await db('mileage_log').whereIn('vehicle_id', imeis).del();
    await db('customers').whereIn('id', customerIds).del();
    await db('technicians').whereIn('id', techIds).del();
    [techIds, customerIds, imeis].forEach((list) => { list.length = 0; });
  };
  afterEach(async () => {
    expect(logger.error).not.toHaveBeenCalled();
    await cleanup();
  });
  afterAll(async () => {
    for (const [key, value] of [['GATE_TECH_SHIFT_HOURS', saved.hours], ['GATE_TECH_WORK_DAYS', saved.days]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await db.destroy();
  });

  // Mike works Monday to Thursday, 8 to 5, and his truck was last heard from the evening before, at home.
  const makeTech = async (extra = {}, { heard = at('18:00', '2031-03-11') } = {}) => {
    const id = randomUUID();
    const imei = `qa-${id.slice(0, 12)}`;
    techIds.push(id);
    imeis.push(imei);
    await db('technicians').insert({
      id, bouncie_imei: imei, name: 'Mike Fixture', email: `qa-watch-${id.slice(0, 8)}@example.invalid`, role: 'technician', active: true,
      employment_status: 'active', field_dispatchable: true, hire_date: '2030-01-01', work_days: [1, 2, 3, 4], shift_start: '08:00', shift_end: '17:00', ...extra,
    });
    if (heard) {
      await db('vehicle_locations').insert({ bouncie_imei: imei, ...HOME, reported_at: heard, updated_at: heard });
      await db('tech_status').insert({ tech_id: id, status: 'idle', ...HOME, location_updated_at: heard });
    }
    for (const day of ['2031-03-04', '2031-03-05', '2031-03-06']) {
      await db('mileage_log').insert({ vehicle_id: imei, trip_date: day, start_lat: HOME.lat, start_lng: HOME.lng, distance_miles: 5, bouncie_trip_id: randomUUID() });
    }
    return { id, imei };
  };
  const makeCustomer = async (place = CUSTOMER) => {
    const id = randomUUID();
    customerIds.push(id);
    await db('customers').insert({ id, first_name: 'Dana', last_name: 'Placeholder', city: 'Venice', phone: testPhone(), latitude: place.lat, longitude: place.lng });
    return id;
  };
  const makeVisit = async (tech, extra = {}) => {
    const id = randomUUID();
    await db('scheduled_services').insert({
      id, technician_id: tech.id, customer_id: await makeCustomer(), scheduled_date: DAY, window_start: '09:00', service_type: 'Fixture Pest', status: 'confirmed', ...extra,
    });
    return id;
  };
  // `first`: the oldest position that reached us, when that is not the start; `said: false`: the trip-start never came.
  // `last`: the newest position that reached us, when that is not the end; `endAt`: the trip-end's own position.
  const drive = async (tech, from, to, start, end, { ended = true, said = true, first = [from, start], last = [to, end], endAt } = {}) => {
    const transactionId = randomUUID();
    const log = (event_type, payload, received_at) => db('bouncie_webhook_log').insert({
      event_type, vehicle_imei: tech.imei, received_at, dedupe_key: randomUUID(), payload: JSON.stringify({ transactionId, ...payload }),
    });
    const point = (place, when) => ({ timestamp: when.toISOString(), gps: { lat: place.lat, lon: place.lng } });
    if (said) await log('trip-start', { start: { timestamp: start.toISOString() } }, start);
    await log('trip-data', { data: [point(...first), point(...last)] }, end);
    if (ended) await log('trip-end', { end: { timestamp: end.toISOString(), ...(endAt && { gps: { lat: endAt.lat, lon: endAt.lng } }) } }, end);
  };
  const told = (tech) => db('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'technicianId' = ?", [tech.id]).orderBy('created_at').select('title', 'body', 'done_at', 'resolution', 'detail');
  const titles = async (tech) => (await told(tech)).map((row) => row.title);

  describe('the truck has not started', () => {
    const NOT_MOVED = "Schedule — Mike's truck hasn't moved";

    test('rings once when it is time to leave, not before, and clears when the truck moves', async () => {
      const tech = await makeTech();
      await makeVisit(tech);
      await run(at('07:30'));
      expect(await titles(tech)).toEqual([]);
      await run(at('08:56'));
      await run(at('08:58'));
      const [row] = await told(tech);
      expect(row.title).toBe(NOT_MOVED);
      expect(row.body).toMatch(/^The first stop is at 9:00 AM, about \d+ min away$/);
      expect(row.done_at).toBeNull();
      await drive(tech, HOME, SHOP, at('09:00'), at('09:05'), { ended: false });
      await run(at('09:06'));
      expect((await told(tech)).map((r) => [r.title, Boolean(r.done_at)])).toEqual([[NOT_MOVED, true]]);
    });

    test('a trip-start is movement before any position arrives', async () => {
      const tech = await makeTech();
      await makeVisit(tech);
      await db('bouncie_webhook_log').insert({ event_type: 'trip-start', vehicle_imei: tech.imei, received_at: at('08:20'), dedupe_key: randomUUID(), payload: JSON.stringify({ transactionId: 'x', start: { timestamp: at('08:20').toISOString() } }) });
      await run(at('09:01'));
      expect(await titles(tech)).toEqual([]);
    });

    test('says nothing about a truck on its way, a stop under way, or a technician who is out', async () => {
      const moving = await makeTech();
      await makeVisit(moving);
      await drive(moving, HOME, SHOP, at('08:20'), at('08:40'), { ended: false });
      const working = await makeTech();
      await makeVisit(working);
      await makeVisit(working, { status: 'en_route', window_start: '10:00' });
      const out = await makeTech();
      await makeVisit(out);
      await db('technician_absences').insert({ technician_id: out.id, absence_date: DAY, reason: 'sick' });
      const noStops = await makeTech();
      await run(at('09:10'));
      expect(await Promise.all([moving, working, out, noStops].map(titles))).toEqual([[], [], [], []]);
    });

    test('a truck heard from last on Thursday evening is parked on Monday; an unplugged tracker says so', async () => {
      const monday = '2031-03-17';
      const parked = await makeTech({}, { heard: at('17:30', NEXT) });
      const unplugged = await makeTech({}, { heard: at('17:30', NEXT) });
      const silent = await makeTech({}, { heard: null });
      for (const tech of [parked, unplugged, silent]) await makeVisit(tech, { scheduled_date: monday });
      await db('bouncie_webhook_log').insert({ event_type: 'disconnect', vehicle_imei: unplugged.imei, received_at: at('18:00', NEXT), dedupe_key: randomUUID(), payload: '{}' });
      await run(at('09:01', monday));
      expect(await titles(parked)).toEqual([NOT_MOVED]);
      expect(await titles(unplugged)).toEqual(["Schedule — no signal from Mike's truck"]);
      expect(await titles(silent)).toEqual(["Schedule — no signal from Mike's truck"]);
    });

    test("the owner's truck and a tracker given to the technician that day are not judged", async () => {
      const owner = await makeTech({ role: 'admin' });
      const moved = await makeTech({ bouncie_imei_changed_at: at('07:00') });
      for (const tech of [owner, moved]) await makeVisit(tech);
      await run(at('09:10'));
      expect([...await titles(owner), ...await titles(moved)]).toEqual([]);
    });
  });

  describe('a drive outside work hours', () => {
    test('a day off: one notification for the whole outing, with where it ended', async () => {
      const friday = '2031-03-14';
      const tech = await makeTech();
      await makeCustomer({ lat: SHOP.lat + 0.02, lng: SHOP.lng });
      await drive(tech, HOME, SHOP, at('14:00', friday), at('14:20', friday));
      await run(at('14:21', friday));
      await drive(tech, SHOP, HOME, at('15:00', friday), at('15:20', friday));
      await run(at('15:21', friday));
      const rows = await told(tech);
      expect(rows.map((row) => [row.title, row.body])).toEqual([
        ['Schedule — Mike drove the truck on a day off', 'Fri, Mar 14, 2:00 PM to 2:20 PM, ended near Venice'],
      ]);
    });

    test('a work day: the drive in, the drive home and a clocked-in evening are fine; going out again is not', async () => {
      const tech = await makeTech();
      await makeVisit(tech, { status: 'completed' });
      await db('time_entries').insert({ technician_id: tech.id, entry_type: 'shift', status: 'completed', clock_in: at('09:00'), clock_out: at('19:00'), source: 'manual' });
      await drive(tech, HOME, CUSTOMER, at('07:00'), at('07:40'));
      await run(at('07:41'));
      await drive(tech, CUSTOMER, SUPPLIER, at('18:50'), at('19:10'));
      await run(at('19:11'));
      await drive(tech, SUPPLIER, HOME, at('20:30'), at('20:50')); // late, but the way home
      await run(at('20:51'));
      expect(await titles(tech)).toEqual([]);
      await drive(tech, HOME, SHOP, at('21:30'), at('21:50'));
      await run(at('21:51'));
      expect(await titles(tech)).toEqual(['Schedule — Mike drove the truck outside work hours']);
    });

    test('the way home is judged by where the trip ended, never by an older position', async () => {
      const stated = await makeTech();
      await drive(stated, SHOP, HOME, at('20:30'), at('20:50'), { last: [CUSTOMER, at('20:40')], endAt: HOME });
      const waiting = await makeTech();
      await drive(waiting, SHOP, HOME, at('20:30'), at('20:50'), { last: [CUSTOMER, at('20:40')] });
      const out = await makeTech();
      await drive(out, HOME, CUSTOMER, at('20:30'), at('20:50'), { last: [SHOP, at('20:40')], endAt: CUSTOMER });
      await run(at('20:51'));
      expect([await titles(stated), await titles(waiting)]).toEqual([[], []]);
      expect(await titles(out)).toEqual(['Schedule — Mike drove the truck outside work hours']);
    });

    test('a drive whose last positions come hours late is judged when they come', async () => {
      const tech = await makeTech();
      const transactionId = randomUUID();
      const log = (event_type, received_at, payload) => db('bouncie_webhook_log').insert({ event_type, vehicle_imei: tech.imei, received_at, dedupe_key: randomUUID(), payload: JSON.stringify({ transactionId, ...payload }) });
      const seen = (place, when) => ({ timestamp: when.toISOString(), gps: { lat: place.lat, lon: place.lng } });
      await log('trip-data', at('20:40'), { data: [seen(HOME, at('20:30')), seen(SHOP, at('20:40'))] });
      await log('trip-end', at('20:50'), { end: { timestamp: at('20:50').toISOString() } });
      await run(at('20:51'));
      await run(at('22:00'));
      expect(await titles(tech)).toEqual([]);
      await log('trip-data', at('22:30'), { data: [seen(CUSTOMER, at('20:50'))] });
      await run(at('22:31'));
      expect(await titles(tech)).toEqual(['Schedule — Mike drove the truck outside work hours']);
    });

    test('hours nobody has set, and a day off with a visit on it, ring nothing', async () => {
      const unset = await makeTech({ shift_start: null, shift_end: null, work_days: null });
      await drive(unset, HOME, SHOP, at('21:30'), at('21:50'));
      const friday = await makeTech({ work_days: [1, 2, 4] });
      await makeVisit(friday, { status: 'completed' });
      await drive(friday, HOME, CUSTOMER, at('08:20'), at('08:50'));
      await run(at('21:51'));
      await run(at('08:51'));
      expect([...await titles(unset), ...await titles(friday)]).toEqual([]);
    });
  });

  test("a visit's own pin counts as the route when it differs from the customer's address", async () => {
    const tech = await makeTech();
    await makeVisit(tech, { status: 'completed', lat: SHOP.lat, lng: SHOP.lng });
    await drive(tech, HOME, SHOP, at('08:30'), at('09:00'));
    await drive(tech, SHOP, HOME, at('10:00'), at('10:30'));
    await run(at('10:31'));
    expect(await titles(tech)).toEqual([]);
  });

  test('home is home, even inside a personal fence', async () => {
    const [fence] = await db('geo_fences').insert({ name: 'QA home', fence_type: 'personal', ...HOME }).returning('id');
    try {
      const tech = await makeTech();
      await makeVisit(tech, { status: 'completed' });
      await drive(tech, HOME, CUSTOMER, at('08:30'), at('09:00'));
      await drive(tech, CUSTOMER, HOME, at('10:00'), at('10:30'));
      await drive(tech, HOME, CUSTOMER, at('11:30'), at('12:00'));
      await run(at('12:01'));
      expect(await titles(tech)).toEqual([]);
    } finally {
      await db('geo_fences').where({ id: fence.id }).del();
    }
  });

  test('a long stop that was nowhere we work is told when the truck leaves it, once', async () => {
    const tech = await makeTech();
    await makeVisit(tech, { status: 'completed' });
    await drive(tech, HOME, CUSTOMER, at('08:30'), at('09:00'));
    await drive(tech, CUSTOMER, SHOP, at('11:00'), at('11:30'));
    await run(at('12:14')); // still parked there
    expect(await titles(tech)).toEqual([]);
    await drive(tech, SHOP, CUSTOMER, at('12:15'), at('12:45'));
    await run(at('12:46'));
    await run(at('12:48'));
    const [row, ...more] = await told(tech);
    expect([row.title, row.body, more]).toEqual(['Schedule — Mike made a stop not on the route', 'Wed, Mar 12, 11:30 AM to 12:15 PM, near Venice', []]);
    expect(row.detail).toContain(`maps?q=${SHOP.lat.toFixed(5)}`);
    await drive(tech, CUSTOMER, SHOP, at('14:00'), at('14:30'));
    await drive(tech, SHOP, SUPPLIER, at('14:38'), at('15:10')); // eight minutes: gas
    await drive(tech, SUPPLIER, HOME, at('15:35'), at('16:10'));
    await run(at('16:11'));
    await run(at('07:30', NEXT));
    expect(await titles(tech)).toHaveLength(1);
    // A second one the same day is its own notice.
    await drive(tech, HOME, SHOP, at('16:15'), at('16:20'));
    await drive(tech, SHOP, HOME, at('16:40'), at('16:55'));
    await run(at('16:56'));
    expect(await titles(tech)).toHaveLength(2);
  });

  test('a stop is measured by the times the tracker states, never by which positions came first', async () => {
    const tech = await makeTech();
    await makeVisit(tech, { status: 'completed' });
    await drive(tech, CUSTOMER, SHOP, at('11:00'), at('11:30'));
    await drive(tech, SHOP, CUSTOMER, at('11:40'), at('12:10'), { first: [SHOP, at('11:50')] }); // ten minutes, not twenty
    await run(at('12:11'));
    await run(at('13:20'));
    expect(await titles(tech)).toEqual([]);
  });

  test('a stop whose trip-start never came waits an hour for late positions, then is told', async () => {
    const tech = await makeTech();
    await makeVisit(tech, { status: 'completed' });
    await drive(tech, CUSTOMER, SHOP, at('11:00'), at('11:30'));
    await drive(tech, SHOP, CUSTOMER, at('12:15'), at('12:45'), { said: false });
    await run(at('12:46'));
    expect(await titles(tech)).toEqual([]);
    await run(at('13:16'));
    expect(await titles(tech)).toEqual(['Schedule — Mike made a stop not on the route']);
  });

  test('a stop on a day off is told as the drive, not as a stop too', async () => {
    const tech = await makeTech({ work_days: [1, 2, 4] });
    await drive(tech, HOME, SHOP, at('10:00'), at('10:30'));
    await drive(tech, SHOP, HOME, at('11:30'), at('12:00'));
    await run(at('12:01'));
    expect(await titles(tech)).toEqual(['Schedule — Mike drove the truck on a day off']);
  });
});
