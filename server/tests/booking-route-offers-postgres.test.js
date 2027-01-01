const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
/**
 * GATE_BOOKING_ROUTE_OFFERS (owner 2026-12-28) on real PostgreSQL with every real collaborator: list, hold, extend, accept.
 * The day is the shape of the case behind it: stops at 10 (south), 11 (north), 12 and 1 PM (south), and a new customer
 * beside the 12 PM stop. The free list used to offer the hours around them only, so the technician drove south, north and
 * south again. Synthetic rows on one day, deleted after each test (the list reads on several
 * connections, so one rolled-back transaction cannot hold them), a private QA or CI database only.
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
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(180000);

// A weekday inside the 14-day route numbering horizon, more than a week away.
const DAY = [9, 10, 11].map((n) => etDateString(addETDays(new Date(), n))).find((date) => ![0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay()));
const etHour = (hour) => parseETDateTime(`${DAY}T${hour}:00`);
const HQ = { lat: 27.4330885, lng: -82.4056801 };
const at = (dLat, dLng) => ({ lat: HQ.lat + dLat, lng: HQ.lng + dLng });
const PIN = at(-0.33, -0.005);
const ON = {
  GATE_ADMIN_ARRIVAL_WINDOWS: 'true', GATE_SHARED_ARRIVAL_WINDOWS: 'true', GATE_SLOT_TRAVEL_GAP: 'true',
  GATE_SCHEDULING_CAPACITY: 'plan', GATE_BOOKING_MAKE_ROOM: 'off', GATE_BOOKING_ROUTE_OFFERS: 'true',
};
const OFF = ['GATE_MULTI_TECH_CONFIRM', 'GATE_TECH_START_POINTS', 'GATE_REMINDER_72H_EMAIL_FIRST', 'GATE_MAKE_ROOM_EMPTY_HOUR', 'GATE_MAKE_ROOM_LATER_DAYS', 'GATE_TECH_SHIFT_HOURS', 'GATE_SERVICE_LINE_MAP'];

maybeDescribe('route-proven booking times on real PostgreSQL', () => {
  let database;
  let techId;
  let customerId;
  let estimate;
  let ids;
  let made;
  let phones = 20;
  const saved = {};

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } });
    for (const key of [...Object.keys(ON), ...OFF]) saved[key] = process.env[key];
  });
  afterAll(async () => {
    if (database) await database.destroy();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });

  const customer = (id, n, pin) => mockConn('customers').insert({
    id, first_name: `Offer${n}zq`, last_name: 'Fixturezq', email: `${id}@example.invalid`, phone: `+1941555${3000 + n}`,
    address_line1: `${300 + n} Offer Test Lane`, city: 'Test City', state: 'FL', zip: '00000', latitude: pin.lat, longitude: pin.lng,
    active: true, pipeline_stage: 'active_customer',
  });
  async function stop(name, n, hour, pin, extra = {}) {
    ids[name] = randomUUID();
    ids[`${name}Customer`] = randomUUID();
    made.push(ids[`${name}Customer`]);
    await customer(ids[`${name}Customer`], n, pin);
    await mockConn('scheduled_services').insert({
      id: ids[name], customer_id: ids[`${name}Customer`], technician_id: techId, scheduled_date: DAY, service_type: 'Quarterly Pest Control Service',
      status: 'pending', window_start: `${hour}:00`, window_end: `${hour + 1}:00`, estimated_duration_minutes: 60,
      is_recurring: true, recurring_parent_id: randomUUID(), ...pin, route_order: n, ...extra,
    });
  }

  beforeEach(async () => {
    Object.values(mockOutbound).forEach((fn) => fn.mockClear());
    for (const key of OFF) delete process.env[key];
    Object.assign(process.env, ON);
    mockConn = database;
    await require('../services/scheduling/customer-windows').refreshCustomerBookingWindowConfig(mockConn);
    ids = {};
    made = [];
    techId = randomUUID();
    await mockConn('technicians').insert({ id: techId, name: 'Synthetic Offer', employment_status: 'active', field_dispatchable: true });
    await stop('ten', 1, 10, at(-0.31, 0.01));
    await stop('eleven', 2, 11, at(-0.21, -0.03));
    await stop('noon', 3, 12, at(-0.32, 0.005));
    await stop('one', 4, 13, at(-0.34, 0.02));
    customerId = randomUUID();
    await customer(customerId, 9, PIN);
    estimate = {
      id: randomUUID(), token: randomUUID().replace(/-/g, ''), status: 'sent', customer_id: customerId, customer_name: 'Synthetic Offer',
      address: '309 Offer Test Lane, Test City, FL 00000', service_interest: 'Pest Control', expires_at: mockConn.raw("NOW() + INTERVAL '7 days'"),
      estimate_data: JSON.stringify({ result: { recurring: { services: [{ service: 'pest_control', visitsPerYear: 4 }] } } }),
    };
    await mockConn('estimates').insert(estimate);
  });
  afterEach(async () => {
    const visits = () => database('scheduled_services').where({ technician_id: techId });
    const customers = [customerId, ...made];
    await database('reschedule_log').whereIn('scheduled_service_id', visits().select('id')).del();
    await database('messaging_audit_log').whereIn('customer_id', customers).del();
    await database('tech_schedule_blocks').where({ technician_id: techId }).del();
    await visits().del();
    await database('estimates').where({ id: estimate.id }).del();
    await database('customers').whereIn('id', customers).del();
    await database('technicians').where({ id: techId }).del();
  });

  const slotsApi = () => require('../services/estimate-slot-availability');
  const holds = () => require('../services/slot-reservation');
  async function list(quote = estimate) {
    const result = await slotsApi().getAvailableSlots(quote.id, { offer: true, bypassCache: true, dateFrom: DAY, dateTo: DAY, serviceMode: 'recurring', selectedFrequency: 'quarterly' });
    return new Map(result.calendarSlots.filter((s) => s.techId === techId).map((s) => [s.windowStart, s]));
  }
  const reserve = (slot, quote = estimate) => holds().reserveSlot({ estimateId: quote.id, slotId: slot.slotId, serviceMode: 'recurring', selectedFrequency: 'quarterly' });
  const accept = (holdId, quote = estimate) => holds().commitReservation({
    scheduledServiceId: holdId, customerId: quote.customer_id, estimate: { ...quote, estimate_data: JSON.parse(quote.estimate_data) },
    serviceMode: 'recurring', selectedFrequency: 'quarterly'
  });
  const row = (id) => mockConn('scheduled_services').where({ id }).first();
  const start = async (id) => String((await row(id)).window_start).slice(0, 5);
  const sentAnything = () => Object.entries(mockOutbound).filter(([, fn]) => fn.mock.calls.length > 0).map(([name]) => name);

  // This stop's customer was told `hour` by a delivered 24-hour text.
  async function told(name, hour) {
    const time = etHour(hour);
    const sentAt = new Date(Date.now() - 3600000);
    await mockConn('messaging_audit_log').insert({
      to_hash: 'zq', body_hash: 'zq', to_last4: '0000', customer_id: ids[`${name}Customer`], appointment_id: ids[name], purpose: 'appointment_reminder_24h', channel: 'sms', audience: 'customer', provider_message_id: `SM${randomUUID().replace(/-/g, '')}`,
      sent_at: sentAt, metadata: JSON.stringify({ rendered_slot_ms: time.getTime(), scheduled_service_id: ids[name] }),
    });
    await mockConn('appointment_reminders').insert({
      scheduled_service_id: ids[name], customer_id: ids[`${name}Customer`], appointment_time: time, source: 'admin_manual',
      confirmation_sent: true, reminder_72h_sent: true, reminder_24h_sent: true, reminder_24h_sent_at: sentAt,
    });
    return sentAt;
  }
  // A stop moved later by a booking after its customer was told `hour`.
  async function slidLater(name, hour, to) {
    await told(name, hour);
    await mockConn('scheduled_services').where({ id: ids[name] }).update({ window_start: `${to}:00`, window_end: `${to + 1}:00` });
    await mockConn('reschedule_log').insert({
      scheduled_service_id: ids[name], customer_id: ids[`${name}Customer`], original_date: DAY, new_date: DAY, original_window: `${hour}:00-${hour + 1}:00`, new_window: `${to}:00-${to + 1}:00`,
      reason_code: 'other', initiated_by: 'booking_make_room',
    });
  }
  // The day's stops, replaced: { hour: pin }.
  async function dayOf(stops) {
    await mockConn('scheduled_services').where({ technician_id: techId }).del();
    for (const [hour, pin] of Object.entries(stops)) await stop(`at${hour}`, (phones += 1), Number(hour), pin);
  }
  // Another customer's live hold on this technician.
  const holdAt = async (hour, pin) => (await mockConn('scheduled_services').insert({
    customer_id: null, technician_id: techId, scheduled_date: DAY, service_type: 'Pest Control', status: 'pending', window_start: `${hour}:00`, window_end: `${hour + 1}:00`,
    estimated_duration_minutes: 60, ...pin, reservation_expires_at: mockConn.raw("NOW() + INTERVAL '15 minutes'"),
  }).returning('id'))[0].id;
  const proveHour = (hour) => require('../services/scheduling/booking-route-offers').proveRouteHour(mockConn, {
    date: DAY, windowStart: `${String(hour).padStart(2, '0')}:00`, techId, durationMinutes: 60, point: PIN, estimateId: estimate.id, prospectiveService: { service_type: 'Quarterly Pest Control Service', is_recurring: true },
  });

  test('the 12 PM hour is offered beside the 12 PM stop, kept by reserve, extend and accept, and driven right after it', async () => {
    const offered = await list();
    expect([...offered.keys()]).toContain('12:00');
    const { scheduledServiceId } = await reserve(offered.get('12:00'));
    await holds().extendReservation({ scheduledServiceId, estimateId: estimate.id, holdMinutes: 30 });
    await expect(accept(scheduledServiceId)).resolves.toMatchObject({ id: scheduledServiceId, customer_id: customerId });
    // The booked row stays a whole-hour, 60-minute visit (PR 7190), and no other stop moved.
    expect(await row(scheduledServiceId)).toMatchObject({ window_start: '12:00:00', window_end: '13:00:00', estimated_duration_minutes: 60 });
    expect([await start(ids.ten), await start(ids.eleven), await start(ids.noon), await start(ids.one)]).toEqual(['10:00', '11:00', '12:00', '13:00']);
    const south = new Set([ids.noon, ids.one, scheduledServiceId]);
    const order = await mockConn('scheduled_services').where({ scheduled_date: DAY, technician_id: techId }).orderBy('route_order').pluck('id');
    expect(order.slice(0, 2)).toEqual([ids.ten, ids.eleven]);
    expect(new Set(order.slice(2))).toEqual(south);
    expect(sentAnything()).toEqual([]);
  });

  test('gate off: the hour is not offered, and a hold on it is refused', async () => {
    const slot = (await list()).get('12:00');
    delete process.env.GATE_BOOKING_ROUTE_OFFERS;
    expect([...(await list()).keys()]).not.toContain('12:00');
    await expect(reserve(slot)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
  });

  test('the night tools must know the pair: without GATE_SHARED_ARRIVAL_WINDOWS no hour is shared', async () => {
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'shadow';
    expect([...(await list()).keys()]).not.toContain('12:00');
  });

  test('an hour with a hold of another customer, or with two stops, is never shared', async () => {
    const slot = (await list()).get('12:00');
    await mockConn('scheduled_services').insert({
      customer_id: null, technician_id: techId, scheduled_date: DAY, service_type: 'Pest Control', status: 'pending', window_start: '12:00', window_end: '13:00',
      estimated_duration_minutes: 60, ...at(-0.32, 0), reservation_expires_at: mockConn.raw("NOW() + INTERVAL '15 minutes'"),
    });
    expect([...(await list()).keys()]).not.toContain('12:00');
    await expect(reserve(slot)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    await mockConn('scheduled_services').where({ scheduled_date: DAY }).whereNull('customer_id').del();
    await stop('second', 5, 12, at(-0.325, 0));
    expect([...(await list()).keys()]).not.toContain('12:00');
    await expect(reserve(slot)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
  });

  test('an hour with a booked job interview is not offered, because every hold refuses it', async () => {
    const slot = (await list()).get('12:00');
    const [application] = await mockConn('job_applications').insert({
      contact_snapshot: JSON.stringify({ first_name: 'Synthetic' }), status: 'interview', interview_at: etHour(12),
    }).returning('id');
    try {
      expect([...(await list()).keys()]).not.toContain('12:00');
      await expect(reserve(slot)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    } finally {
      await mockConn('job_applications').where({ id: application.id }).del();
    }
  });

  test('a stop booked into the hour between the hold and the accept refuses the accept', async () => {
    const { scheduledServiceId } = await reserve((await list()).get('12:00'));
    await stop('late', 5, 12, at(-0.325, 0));
    await expect(accept(scheduledServiceId)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
  });

  describe('minutes to spare', () => {
    const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
    // A stop every hour from 9 to 4, every other one `apart` degrees to the north.
    const fullDay = (apart) => dayOf(Object.fromEntries([9, 10, 11, 12, 13, 14, 15, 16].map((hour, i) => [hour, at(-0.33 + (i % 2) * apart, 0.004)])));
    const runsOver = (where, planned) => mockConn('scheduled_services').where({ technician_id: techId, ...where })
      .update({ service_type: 'Rodent Trapping', is_recurring: false, estimated_duration_minutes: planned });
    // The least minutes any stop of the proven route, the new visit at `hour` included, has left when its 2-hour window closes.
    async function leastSpare(hour) {
      const proof = await proveHour(hour);
      if (!proof.fit) return null;
      const starts = new Map((await mockConn('scheduled_services').where({ technician_id: techId }).select('id', 'window_start')).map((r) => [r.id, minutes(r.window_start)]));
      return Math.min(...proof.fit.arrivals.map((stopAt) => (starts.get(stopAt.id) ?? hour * 60) + 120 - minutes(stopAt.arrival)));
    }
    beforeEach(() => mockConn('technicians').where({ id: techId }).update({ role: 'admin' }));

    test('a full 9 to 4 day at planned minutes: every shared hour is proven, and no stop has less than 15 minutes left', async () => {
      await fullDay(0.004);
      for (const hour of [9, 10, 11, 12, 13, 14, 15, 16]) expect([hour, await leastSpare(hour) >= 15]).toEqual([hour, true]);
    });
    test('a day where each visit runs over: the last hour is proven with 32 minutes to spare and refused with 8', async () => {
      await fullDay(0.122);
      await runsOver({}, 60);
      expect(await leastSpare(17)).toBe(32);
      await fullDay(0.137);
      await runsOver({}, 60);
      expect(await leastSpare(17)).toBeNull();
    });
    test('a stop that was tight already does not close the day for a visit that leaves it alone, only for one that makes it later', async () => {
      await dayOf({ 12: at(-0.18, 0.004), 13: at(-0.21, 0.004) });
      await runsOver({ window_start: '12:00' }, 155);
      expect(await leastSpare(9)).toBe(13);
      expect(await leastSpare(16)).toBe(13);
      expect(await leastSpare(11)).toBeNull();
    });
  });

  describe('a live hold of another customer', () => {
    // The Fable case: stops at 9, 10 and 1 PM, another customer holding 11.
    const DAY_WITH_GAPS = { 9: at(-0.33, 0.004), 10: at(-0.334, 0.004), 13: at(-0.33, 0.006) };
    test('it is one more stop of the day: the other hours stay proven, its own hour is never shared', async () => {
      await dayOf(DAY_WITH_GAPS);
      const hold = await holdAt(11, at(-0.332, 0.002));
      expect([...(await list()).keys()]).toEqual(expect.arrayContaining(['09:00', '10:00', '12:00', '13:00']));
      const proof = await proveHour(9);
      expect(proof.fit.arrivals.map((stopAt) => stopAt.id)).toContain(hold);
      // The saved order numbers booked stops only.
      expect(proof.fit.routeOrder).not.toContain(hold);
      expect((await proveHour(11)).fit).toBeNull();
    });
    test('two customers book the same day against each other: both keep their hour, and one hour is held once', async () => {
      await dayOf(DAY_WITH_GAPS);
      const { address_line1: street } = await mockConn('customers').where({ id: ids.at10Customer }).first();
      const other = { ...estimate, id: randomUUID(), token: randomUUID().replace(/-/g, ''), customer_id: ids.at10Customer, address: `${street}, Test City, FL 00000` };
      await mockConn('estimates').insert(other);
      try {
        const offered = await list();
        // At the same moment on one hour: one hold wins.
        const race = await Promise.allSettled([reserve(offered.get('09:00')), reserve(offered.get('09:00'), other)]);
        expect(race.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        await mockConn('scheduled_services').where({ technician_id: techId }).whereNull('customer_id').del();
        const first = await reserve(offered.get('09:00'));
        const second = await reserve((await list(other)).get('13:00'), other);
        await expect(accept(first.scheduledServiceId)).resolves.toMatchObject({ customer_id: customerId });
        await expect(accept(second.scheduledServiceId, other)).resolves.toMatchObject({ customer_id: ids.at10Customer });
        const day = await mockConn('scheduled_services').where({ technician_id: techId }).orderBy('window_start').pluck('window_start');
        expect(day).toEqual(['09:00:00', '09:00:00', '10:00:00', '13:00:00', '13:00:00']);
      } finally {
        await mockConn('scheduled_services').where({ source_estimate_id: other.id }).del();
        await mockConn('estimates').where({ id: other.id }).del();
      }
    });
  });

  test('an added hour shares or touches a stop of the day: stops at 9, 10 and 1 PM add nothing from 3 PM on', async () => {
    await dayOf({ 9: at(-0.33, 0.004), 10: at(-0.334, 0.004), 13: at(-0.33, 0.006) });
    await mockConn('technicians').where({ id: techId }).update({ role: 'admin' });
    const pool = [];
    const slots = await require('../services/scheduling/booking-route-offers').withRouteOffers(pool, {
      conn: mockConn, coords: PIN, durationMinutes: 60, dateFrom: DAY, dateTo: DAY, onePerHour: false, nearMinutes: 15, budgetMs: 20000,
      admit: (slot) => slot.techId === techId, pageRules: async (found) => found,
    });
    expect(slots.map((slot) => slot.windowStart)).toEqual(['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00']);
  });

  test('when the list time is spent, no more reads start', async () => {
    let reads = 0;
    const count = () => { reads += 1; };
    const slow = new Proxy(database, { apply: (target, _this, args) => { count(); return target(...args); } });
    const real = require('../services/scheduling/arrival-route').loadSavedRouteContext;
    const spy = jest.spyOn(require('../services/scheduling/arrival-route'), 'loadSavedRouteContext').mockImplementation(async (args) => {
      const loaded = await real(args);
      await new Promise((resolve) => { setTimeout(resolve, 700); });
      return loaded;
    });
    try {
      const pageRules = jest.fn(async (found) => found);
      const pool = [];
      await expect(require('../services/scheduling/booking-route-offers').withRouteOffers(pool, {
        conn: slow, coords: PIN, durationMinutes: 60, dateFrom: DAY, dateTo: DAY, onePerHour: false, nearMinutes: 15, budgetMs: 600, admit: () => true, pageRules,
      })).resolves.toBe(pool);
      expect(spy).toHaveBeenCalled();
      const atReturn = reads;
      await new Promise((resolve) => { setTimeout(resolve, 900); });
      expect(reads).toBe(atReturn);
      expect(pageRules).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  test('a stop order that cannot be saved does not undo the accept', async () => {
    await mockConn('scheduled_services').where({ id: ids.one }).update({ window_start: '15:00', window_end: '16:00' });
    await slidLater('one', 14, 15);
    const { scheduledServiceId } = await reserve((await list()).get('12:00'));
    const spy = jest.spyOn(require('../services/scheduling/arrival-route'), 'writeRouteOrder').mockImplementation((conn) => conn.raw('SELECT no_such_column FROM scheduled_services'));
    try {
      await expect(accept(scheduledServiceId)).resolves.toMatchObject({ id: scheduledServiceId, customer_id: customerId });
      expect(spy).toHaveBeenCalled();
    } finally { spy.mockRestore(); }
    expect(await row(scheduledServiceId)).toMatchObject({ customer_id: customerId, window_start: '12:00:00' });
  });

  describe('a route check that cannot run never costs a customer the time they hold', () => {
    // The told-window read fails, as a database hiccup would make it.
    const unread = () => jest.spyOn(require('../services/auto-dispatch/told-visits'), 'loadPromiseFacts')
      .mockImplementation((conn) => conn.raw('SELECT no_such_column FROM scheduled_services'));
    let scheduledServiceId;
    let expiry;
    beforeEach(async () => {
      ({ scheduledServiceId } = await reserve((await list()).get('12:00')));
      expiry = (await row(scheduledServiceId)).reservation_expires_at;
    });
    const extend = () => holds().extendReservation({ scheduledServiceId, estimateId: estimate.id, holdMinutes: 30 });

    test('the extend keeps the hold as it was, and the next one extends it', async () => {
      const spy = unread();
      try {
        const err = await extend().catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBeUndefined();
      } finally { spy.mockRestore(); }
      expect((await row(scheduledServiceId)).reservation_expires_at).toEqual(expiry);
      const { expiresAt } = await extend();
      expect(new Date(expiresAt).getTime()).toBeGreaterThan(new Date(expiry).getTime());
    });
    test('the accept books nothing and says nothing about the hour, and the next one books it', async () => {
      const spy = unread();
      try {
        const err = await accept(scheduledServiceId).catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBeUndefined();
      } finally { spy.mockRestore(); }
      expect(await row(scheduledServiceId)).toMatchObject({ customer_id: null, reservation_expires_at: expiry });
      await expect(accept(scheduledServiceId)).resolves.toMatchObject({ customer_id: customerId });
    });
    test('an hour the check did read and refuse is still given up', async () => {
      await stop('late', 5, 12, at(-0.325, 0));
      await expect(extend()).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(await row(scheduledServiceId)).toBeUndefined();
    });
  });

  describe('make room for a stop that already has its 24-hour text', () => {
    const prove = () => slotsApi().verifyMakeRoomOffer({
      conn: mockConn, estimate, coords: PIN, date: DAY, windowStart: '12:00:00', techId, durationMinutes: 60, candidateExpectedMinutes: 45,
    });
    async function holdNoon(proof) {
      const id = randomUUID();
      await mockConn('scheduled_services').insert({
        id, source_estimate_id: estimate.id, customer_id: null, technician_id: techId, scheduled_date: DAY, window_start: '12:00', window_end: '13:00',
        estimated_duration_minutes: 60, service_type: 'Pest Control', status: 'pending', ...PIN, reservation_expires_at: mockConn.raw("NOW() + INTERVAL '15 minutes'"),
        make_room_moves: JSON.stringify({ v: 1, date: DAY, techId, shiftMin: proof.shiftMin, moves: proof.moves }),
      });
      return id;
    }
    beforeEach(async () => {
      process.env.GATE_BOOKING_MAKE_ROOM = 'true';
      await mockConn('scheduled_services').where({ id: ids.one }).update({ window_start: '15:00', window_end: '16:00' });
    });

    test('it slides one hour later inside its told window, and its text stays sent, so no second text goes out', async () => {
      const sentAt = await told('noon', 12);
      const proof = await prove();
      expect(proof).toMatchObject({ moves: [{ id: ids.noon, from: '12:00', to: '13:00', widthMin: 60 }] });
      const holdId = await holdNoon(proof);
      await accept(holdId);
      expect(await start(ids.noon)).toBe('13:00');
      const reminder = await mockConn('appointment_reminders').where({ scheduled_service_id: ids.noon }).first();
      expect(reminder.reminder_24h_sent).toBe(true);
      expect(new Date(reminder.reminder_24h_sent_at).getTime()).toBe(sentAt.getTime());
      expect(new Date(reminder.appointment_time)).toEqual(etHour(13));
      // Driven inside the window it was told (12 to 2 PM): before anything later in the day.
      expect((await row(ids.noon)).route_order).toBeLessThan((await row(ids.one)).route_order);
      expect(sentAnything()).toEqual([]);
    });

    test('a told stop never slides 2 hours, which would leave it no minute to spare; one not told an hour may', async () => {
      // The technician is blocked at 1 PM, so the noon stop can only slide on to 2 PM.
      await mockConn('tech_schedule_blocks').insert({ technician_id: techId, date: DAY, start_time: '13:00', end_time: '14:00', block_type: 'personal', title: 'Synthetic block' });
      expect(await prove()).toMatchObject({ moves: [{ id: ids.noon, from: '12:00', to: '14:00', widthMin: 60 }] });
      await told('noon', 12);
      expect(await prove()).toEqual({ reason: expect.any(String) });
    });

    test('a text that is still due stays due and carries the new hour', async () => {
      await mockConn('appointment_reminders').insert({
        scheduled_service_id: ids.noon, customer_id: ids.noonCustomer, appointment_time: etHour(12), source: 'admin_manual', confirmation_sent: true,
      });
      await accept(await holdNoon(await prove()));
      const reminder = await mockConn('appointment_reminders').where({ scheduled_service_id: ids.noon }).first();
      expect(reminder.reminder_24h_sent).toBe(false);
      expect(new Date(reminder.appointment_time)).toEqual(etHour(13));
    });

    test('a text marked sent with no known told hour still fixes the stop, and so does the gate off', async () => {
      await mockConn('appointment_reminders').insert({
        scheduled_service_id: ids.noon, customer_id: ids.noonCustomer, appointment_time: etHour(12), source: 'admin_manual', confirmation_sent: true, reminder_24h_sent: true,
      });
      expect(await prove()).toEqual({ reason: 'fixed_reminder_24h_sent' });
      await mockConn('appointment_reminders').where({ scheduled_service_id: ids.noon }).del();
      await told('noon', 12);
      delete process.env.GATE_BOOKING_ROUTE_OFFERS;
      expect(await prove()).toEqual({ reason: 'fixed_reminder_24h_sent' });
    });

    test('a stop not told an hour moves earlier when nothing later is free; a told one never does', async () => {
      await mockConn('scheduled_services').where({ id: ids.eleven }).update({ window_start: '09:00', window_end: '10:00' });
      for (const [i, hour] of [13, 14].entries()) await stop(`after${hour}`, 6 + i, hour, at(-0.33, 0.005), { auto_dispatch_locked: true });
      await mockConn('scheduled_services').where({ id: ids.ten }).del();
      expect(await prove()).toMatchObject({ moves: [{ id: ids.noon, from: '12:00', to: '11:00', widthMin: 60 }] });
      await accept(await holdNoon(await prove()));
      expect(await start(ids.noon)).toBe('11:00');
    });

    test('a told stop never moves earlier', async () => {
      await told('noon', 12);
      for (const [i, hour] of [13, 14].entries()) await stop(`after${hour}`, 6 + i, hour, at(-0.33, 0.005), { auto_dispatch_locked: true });
      await mockConn('scheduled_services').where({ id: ids.eleven }).update({ window_start: '09:00', window_end: '10:00' });
      expect(await prove()).toEqual({ reason: expect.any(String) });
    });
  });
});
