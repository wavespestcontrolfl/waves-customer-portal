const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
/**
 * GATE_PICKER_ROUTE_OFFERS (owner 2026-12-29) on real PostgreSQL through the two customer pages' own HTTP routes: the
 * list, the confirm and the save of /reschedule (one visit, and a plan visit that moves its series) and of /reservice
 * (a new visit, and a plan visit the re-service folds into). Same day as booking-route-offers-postgres.test.js: stops
 * at 10 (south), 11 (north), 12 and 1 PM (south), and a customer beside the 12 PM stop. Synthetic rows, deleted after
 * each test, a private QA or CI database only.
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
jest.mock('../sockets', () => ({ ...jest.requireActual('../sockets'), getIo: () => null }));
const mockOutbound = {};
const mockStub = (name) => new Proxy({}, {
  get: (_t, prop) => {
    if (prop === '__esModule' || prop === 'then') return undefined;
    const key = `${name}.${String(prop)}`;
    mockOutbound[key] = mockOutbound[key] || jest.fn(async () => ({ success: true, sid: 'stub' }));
    return mockOutbound[key];
  },
});
jest.mock('../services/twilio', () => mockStub('twilio'));
jest.mock('../services/email', () => mockStub('email'));
jest.mock('../services/sendgrid-mail', () => mockStub('sendgrid'));
jest.mock('../services/push-notifications', () => mockStub('push'));
jest.mock('../services/fcm', () => mockStub('fcm'));
jest.mock('../services/apns', () => mockStub('apns'));
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'),
  sendCustomerMessage: (mockOutbound['messaging.sendCustomerMessage'] = jest.fn(async () => ({ sent: false }))),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString } = require('../utils/datetime-et');

jest.setTimeout(180000);

const later = (days) => etDateString(addETDays(new Date(), days));
// A weekday inside the 14-day route numbering horizon, more than a week away.
const DAY = [9, 10, 11].map(later).find((date) => ![0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay()));
const HQ = { lat: 27.4330885, lng: -82.4056801 };
const at = (dLat, dLng) => ({ latitude: HQ.lat + dLat, longitude: HQ.lng + dLng });
const PIN = at(-0.33, -0.005);
const ON = {
  GATE_ADMIN_ARRIVAL_WINDOWS: 'true', GATE_SHARED_ARRIVAL_WINDOWS: 'true', GATE_SLOT_TRAVEL_GAP: 'true', GATE_SCHEDULING_CAPACITY: 'plan',
  GATE_BOOKING_MAKE_ROOM: 'off', GATE_BOOKING_ROUTE_OFFERS: 'true', GATE_PICKER_ROUTE_OFFERS: 'true', GATE_RESERVICE_SELF_SERVE: 'true',
};
const OFF = ['GATE_MULTI_TECH_CONFIRM', 'GATE_TECH_START_POINTS', 'GATE_TECH_SHIFT_HOURS', 'GATE_SERVICE_LINE_MAP', 'GATE_COLLECTIVE_SERIES_ANCHOR',
  'GATE_RESERVICE_FOLD_LINK', 'GATE_CUSTOMER_ROUTE_CHECK', 'GATE_RESCHEDULE_MOVE_LIMITS', 'GATE_RESCHEDULE_CAP_ALL', 'GATE_SERIES_MOVE_CARRIES_VISIT'];

maybeDescribe('the route test on the reschedule and re-service pages, on real PostgreSQL', () => {
  let database; let server; let base; let techId; let customerId; let pestId; let ids; let customers;
  const officeBells = [];
  const saved = {};

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 8 } });
    mockConn = database;
    for (const key of [...Object.keys(ON), ...OFF]) saved[key] = process.env[key];
    process.env.GATE_RESERVICE_SELF_SERVE = 'true'; // read once, when the page loads
    pestId = (await database('services').where({ name: 'Quarterly Pest Control Service' }).first('id')).id;
    const app = express();
    app.use(express.json());
    app.use('/reschedule', require('../routes/reschedule-public'));
    app.use('/reservice', require('../routes/reservice-public'));
    // /reservice answers first and rings the office after, which writes rows on the customer. Each test waits for its bell.
    const pages = require('../routes/reservice-public')._internals;
    for (const name of ['ringReserviceBooked', 'ringReserviceVisit']) {
      const ring = pages[name];
      jest.spyOn(pages, name).mockImplementation((...args) => { const bell = ring(...args); officeBells.push(bell); return bell; });
    }
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (database) await database.destroy();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });

  async function customer(n, pin) {
    const id = randomUUID();
    customers.push(id);
    await database('customers').insert({
      id, first_name: `Picker${n}zq`, last_name: 'Fixturezq', email: `${id}@example.invalid`, phone: `+1941555${4000 + n}`,
      address_line1: `${400 + n} Offer Test Lane`, city: 'Test City', state: 'FL', zip: '00000', ...pin,
      active: true, pipeline_stage: 'active_customer', reservice_token: id.replace(/-/g, '').repeat(2),
    });
    return id;
  }
  async function visit(name, owner, date, hour, extra = {}) {
    ids[name] = randomUUID();
    await database('scheduled_services').insert({
      id: ids[name], customer_id: owner, technician_id: techId, scheduled_date: date, service_type: 'Quarterly Pest Control Service', service_id: pestId,
      status: 'pending', window_start: `${hour}:00`, window_end: `${hour + 1}:00`, estimated_duration_minutes: 60,
      reschedule_token: ids[name].replace(/-/g, '').repeat(2), ...extra,
    });
    return ids[name];
  }
  const stop = async (name, n, hour, pin) => visit(name, await customer(n, pin), DAY, hour, { is_recurring: true, recurring_parent_id: randomUUID(), route_order: n });
  // The customer's own quarterly plan: its next visit `days` out and the one after.
  async function plan(days) {
    await visit('next', customerId, later(days), 10, { is_recurring: true, recurring_pattern: 'quarterly' });
    await visit('after', customerId, later(days + 91), 10, { is_recurring: true, recurring_pattern: 'quarterly', recurring_parent_id: ids.next });
  }

  beforeEach(async () => {
    Object.values(mockOutbound).forEach((fn) => fn.mockClear());
    for (const key of OFF) delete process.env[key];
    Object.assign(process.env, ON);
    await require('../services/scheduling/customer-windows').refreshCustomerBookingWindowConfig(database);
    ids = {};
    customers = [];
    techId = randomUUID();
    await database('technicians').insert({ id: techId, name: 'Synthetic Picker', employment_status: 'active', field_dispatchable: true });
    await stop('ten', 1, 10, at(-0.31, 0.01));
    await stop('eleven', 2, 11, at(-0.21, -0.03));
    await stop('noon', 3, 12, at(-0.32, 0.005));
    await stop('one', 4, 13, at(-0.34, 0.02));
    customerId = await customer(9, PIN);
  });
  afterEach(async () => {
    await Promise.allSettled(officeBells.splice(0));
    const visits = () => database('scheduled_services').whereIn('customer_id', customers);
    await database('activity_log').whereIn('customer_id', customers).del();
    for (const table of ['reschedule_log', 'series_moves']) await database(table).whereIn('customer_id', customers).del();
    await database('messaging_audit_log').whereIn('customer_id', customers).del();
    await database('self_booked_appointments').whereIn('customer_id', customers).del();
    await visits().update({ visit_id: null });
    await visits().del();
    await database('service_visits').whereIn('customer_id', customers).del();
    await database('customers').whereIn('id', customers).del();
    await database('technicians').where({ id: techId }).del();
  });

  async function call(path, body) {
    const res = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
    return { status: res.status, body: await res.json() };
  }
  const hoursOf = (answer) => (answer.body.availability?.days?.find((day) => day.date === DAY)?.slots || []).map((slot) => slot.start_time);
  const reschedulePath = (name) => `/reschedule/${ids[name].replace(/-/g, '').repeat(2)}`;
  const reservicePath = () => `/reservice/${customerId.replace(/-/g, '').repeat(2)}`;
  const move = (name, start, extra = {}) => call(reschedulePath(name), { date: DAY, start_time: start, ...extra });
  const reservice = (start) => call(reservicePath(), { date: DAY, start_time: start, lane: 'pest', details: 'Synthetic ants' });
  const seriesConsent = (days) => ({ disclosed_collective: process.env.GATE_COLLECTIVE_SERIES_ANCHOR === 'true', disclosed_current_date: later(days) });
  const placeOf = async (id) => {
    const row = await database('scheduled_services').where({ id }).first(database.raw('scheduled_date::text as date'), 'window_start', 'technician_id');
    return [row.date, String(row.window_start).slice(0, 5), row.technician_id];
  };
  // Ten and eleven first, then the new visit among the southern stops: the order the route was proven in.
  async function expectDriven(id) {
    const order = await database('scheduled_services').where({ scheduled_date: DAY, technician_id: techId }).orderBy('route_order').select('id', 'route_order');
    expect(order.every((row) => row.route_order != null)).toBe(true);
    expect(order.slice(0, 2).map((row) => row.id)).toEqual([ids.ten, ids.eleven]);
    expect(order.slice(2).map((row) => row.id).sort()).toEqual([ids.noon, ids.one, id].sort());
    expect(await Promise.all(['ten', 'eleven', 'noon', 'one'].map(async (name) => (await placeOf(ids[name]))[1]))).toEqual(['10:00', '11:00', '12:00', '13:00']);
  }

  describe('/reschedule', () => {
    const oneTime = () => visit('mine', customerId, later(20), 10, { is_recurring: false });

    test('the hour beside the 12 PM stop is offered, saved and driven right with it', async () => {
      await oneTime();
      expect(hoursOf(await call(reschedulePath('mine')))).toContain('12:00');
      expect(await move('mine', '12:00')).toMatchObject({ status: 200 });
      expect(await placeOf(ids.mine)).toEqual([DAY, '12:00', techId]);
      await expectDriven(ids.mine);
    });

    test('gate off: the hour is not offered, the page refuses it, and so does the save itself', async () => {
      await oneTime();
      process.env.GATE_PICKER_ROUTE_OFFERS = 'false';
      expect(hoursOf(await call(reschedulePath('mine')))).not.toContain('12:00');
      expect(await move('mine', '12:00')).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN' } });
      await expect(require('../services/rebooker').reschedule(ids.mine, DAY, { start: '12:00', end: '13:00' }, 'customer_request', 'customer_self_serve', {
        technicianId: techId, seriesPolicy: 'single', travelGap: true, routeOffers: true,
      })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
      expect(await placeOf(ids.mine)).toEqual([later(20), '10:00', techId]);
    });

    test('a save whose caller does not ask for the route test is refused as before', async () => {
      await oneTime();
      await expect(require('../services/rebooker').reschedule(ids.mine, DAY, { start: '12:00', end: '13:00' }, 'customer_request', 'customer_self_serve', {
        technicianId: techId, seriesPolicy: 'single', travelGap: true,
      })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    });

    test('a stop booked into the hour after the list was read refuses it', async () => {
      await oneTime();
      expect(hoursOf(await call(reschedulePath('mine')))).toContain('12:00');
      await stop('second', 5, 12, at(-0.325, 0));
      expect(await move('mine', '12:00')).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN' } });
    });

    test('a visit already on that day leaves its old hour: it is not a stop of the route it is proven in', async () => {
      await visit('mine', customerId, DAY, 15, { is_recurring: false, route_order: 5 });
      expect(hoursOf(await call(reschedulePath('mine')))).toContain('12:00');
      expect(await move('mine', '12:00')).toMatchObject({ status: 200 });
      expect(await placeOf(ids.mine)).toEqual([DAY, '12:00', techId]);
      await expectDriven(ids.mine);
    });

    test('the drive an hour adds is measured without the visit\'s old stop on the same day', async () => {
      // One stop far north at 2 PM: a trip south costs the same before it or after it, so no hour of the day is hidden.
      await database('scheduled_services').where({ technician_id: techId }).del();
      await stop('north', 6, 14, at(-0.15, 0));
      await visit('mine', customerId, DAY, 10, { is_recurring: false, route_order: 1 });
      expect(hoursOf(await call(reschedulePath('mine')))).toContain('16:00');
    });

    test('a visit that shares its stop with another service gets no shared hour', async () => {
      const [{ id: visitId }] = await database('service_visits').insert({ customer_id: customerId, scheduled_date: later(20), stop_base_key: `pick-${randomUUID()}`, created_by: 'test' }).returning('id');
      await visit('mine', customerId, later(20), 10, { is_recurring: false, visit_id: visitId });
      await visit('partner', customerId, later(20), 11, { is_recurring: false, visit_id: visitId });
      expect(hoursOf(await call(reschedulePath('mine')))).not.toContain('12:00');
    });

    test('a list built for any other caller has no shared hour', async () => {
      const id = await oneTime();
      const page = require('../routes/reschedule-public')._internals;
      const config = await require('../routes/booking')._internals.loadBookingConfig();
      const list = await page.buildAvailabilityForService(await page.loadById(id), { rangeFrom: DAY, rangeTo: DAY, config });
      const hours = list.days.flatMap((day) => day.slots.map((slot) => slot.start_time));
      expect(hours.length).toBeGreaterThan(0);
      expect(hours).not.toContain('12:00');
    });

    test('an hour that adds much more drive than the day\'s best is not listed, but one already picked still saves', async () => {
      await oneTime();
      // Only a 10 AM stop close by and a 2 PM stop far north: an hour after 2 PM drives south again for this visit alone.
      await database('scheduled_services').whereIn('id', [ids.eleven, ids.noon, ids.one]).del();
      await stop('north', 6, 14, at(-0.15, 0));
      process.env.GATE_PICKER_ROUTE_OFFERS = 'false';
      const before = hoursOf(await call(reschedulePath('mine')));
      process.env.GATE_PICKER_ROUTE_OFFERS = 'true';
      const after = hoursOf(await call(reschedulePath('mine')));
      const [costly] = before.filter((hour) => !after.includes(hour));
      expect(costly).toBeDefined();
      expect(await move('mine', costly)).toMatchObject({ status: 200 });
      expect(await placeOf(ids.mine)).toEqual([DAY, costly, techId]);
    });

    test('a plan visit that moves its later visits with it takes the shared hour too', async () => {
      process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
      await plan(20);
      expect(hoursOf(await call(reschedulePath('next')))).toContain('12:00');
      expect(await move('next', '12:00', seriesConsent(20))).toMatchObject({ status: 200 });
      expect(await placeOf(ids.next)).toEqual([DAY, '12:00', techId]);
      expect((await placeOf(ids.after))[0] < later(20 + 91)).toBe(true);
      await expectDriven(ids.next);
    });
  });

  describe('/reservice', () => {
    test('the shared hour is offered and booked, and the plan stays where it is', async () => {
      await plan(40);
      expect(hoursOf(await call(reservicePath()))).toContain('12:00');
      expect(await reservice('12:00')).toMatchObject({ status: 200 });
      const booked = await database('scheduled_services').where({ customer_id: customerId, is_callback: true }).first('id');
      expect(await placeOf(booked.id)).toEqual([DAY, '12:00', techId]);
      expect((await placeOf(ids.next))[0]).toBe(later(40));
      await expectDriven(booked.id);
    });

    test('gate off: the hour is not offered and is refused', async () => {
      await plan(40);
      process.env.GATE_PICKER_ROUTE_OFFERS = 'false';
      expect(hoursOf(await call(reservicePath()))).not.toContain('12:00');
      expect(await reservice('12:00')).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN' } });
    });

    test('close to the next plan visit, the shared hour moves that visit instead of booking a second one', async () => {
      process.env.GATE_RESERVICE_FOLD_LINK = 'true';
      await plan(18);
      expect(await reservice('12:00')).toMatchObject({ status: 200 });
      expect(await placeOf(ids.next)).toEqual([DAY, '12:00', techId]);
      expect(await database('scheduled_services').where({ customer_id: customerId, is_callback: true })).toEqual([]);
      await expectDriven(ids.next);
    });
  });
});
