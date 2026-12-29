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
    const customers = [customerId, ...Object.entries(ids).filter(([key]) => key.endsWith('Customer')).map(([, id]) => id)];
    await database('reschedule_log').whereIn('scheduled_service_id', visits().select('id')).del();
    await database('messaging_audit_log').whereIn('customer_id', customers).del();
    await visits().del();
    await database('estimates').where({ id: estimate.id }).del();
    await database('customers').whereIn('id', customers).del();
    await database('technicians').where({ id: techId }).del();
  });

  const slotsApi = () => require('../services/estimate-slot-availability');
  const holds = () => require('../services/slot-reservation');
  async function list() {
    const result = await slotsApi().getAvailableSlots(estimate.id, { offer: true, bypassCache: true, dateFrom: DAY, dateTo: DAY, serviceMode: 'recurring', selectedFrequency: 'quarterly' });
    return new Map(result.calendarSlots.filter((s) => s.techId === techId).map((s) => [s.windowStart, s]));
  }
  const reserve = (slot) => holds().reserveSlot({ estimateId: estimate.id, slotId: slot.slotId, serviceMode: 'recurring', selectedFrequency: 'quarterly' });
  const accept = (holdId) => holds().commitReservation({
    scheduledServiceId: holdId, customerId, estimate: { ...estimate, estimate_data: JSON.parse(estimate.estimate_data) },
    serviceMode: 'recurring', selectedFrequency: 'quarterly'
  });
  const row = (id) => mockConn('scheduled_services').where({ id }).first();
  const start = async (id) => String((await row(id)).window_start).slice(0, 5);
  const sentAnything = () => Object.entries(mockOutbound).filter(([, fn]) => fn.mock.calls.length > 0).map(([name]) => name);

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

  describe('make room for a stop that already has its 24-hour text', () => {
    // The noon customer was told noon by a delivered text; the 1 PM hour after it is made free.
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
