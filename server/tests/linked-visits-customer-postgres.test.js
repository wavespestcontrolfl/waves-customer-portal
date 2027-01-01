// A customer moves linked jobs on the reschedule page or the phone (services/linked-visits-customer.js, owner 2026-12-30): the real
// public route, the real phone tool, the real open-hours list and the shared mover against migrated PostgreSQL. Synthetic records, rolled back after every
// test. Only the text's delivery is a fake.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('express-rate-limit', () => Object.assign(() => (_req, _res, next) => next(), { MemoryStore: jest.requireActual('express-rate-limit').MemoryStore, ipKeyGenerator: (ip) => ip }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/twilio', () => new Proxy({}, { get: (_t, key) => (key === '__esModule' ? false : jest.fn()) }));
const mockTexts = [];
let mockAsItSends = null;
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'),
  sendCustomerMessage: async (message) => {
    const may = message.preDispatchCheck ? await message.preDispatchCheck() : { ok: true };
    if (!may.ok) return { sent: false, blocked: true, code: may.code };
    await mockAsItSends?.();
    mockTexts.push({ to: message.to, body: message.body, metadata: message.metadata });
    return { sent: true, providerMessageId: `SM${require('node:crypto').randomUUID()}` };
  },
}));
const mockAlert = jest.fn().mockResolvedValue({ id: 'alert' });
jest.mock('../services/owner-alerts', () => ({ ...jest.requireActual('../services/owner-alerts'), recordOwnerAlert: (...a) => mockAlert(...a) }));

const { createHmac, randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(90000);
const REAL = ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'hrtime', 'queueMicrotask'];
// A Monday afternoon, so no picked day is a Sunday.
const MONDAY = Array.from({ length: 7 }, (_n, i) => addETDays(new Date(), i)).find((at) => new Date(`${etDateString(at)}T12:00Z`).getUTCDay() === 1);
jest.useFakeTimers({ now: parseETDateTime(`${etDateString(MONDAY)}T16:00`), doNotFake: REAL });
afterAll(() => jest.useRealTimers());

postgres('a customer moves linked jobs on the reschedule page', () => {
  const day = etDateString(addETDays(new Date(), 2));
  const next = etDateString(addETDays(new Date(), 4));
  const GATES = { GATE_LINKED_VISITS_TOGETHER: 'true', GATE_LINKED_JOBS_ONE_INVOICE: 'true', GATE_RESCHEDULE_CAP_ALL: 'true', GATE_RESCHEDULE_MOVE_LIMITS: 'true', GATE_DAY_REMINDER_FIRST_STOP: 'true', GATE_APPOINTMENT_PAGE: 'true' };
  const prior = Object.fromEntries(Object.keys(GATES).map((name) => [name, process.env[name]]));
  let database; let trx; let server; let customerId; let homeId; let tech; let lawn; let pest;

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/r', require('../routes/reschedule-public'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    mockTexts.length = 0;
    mockAsItSends = null;
    mockAlert.mockClear();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    await trx('sms_templates').where({ template_key: 'appointment_rescheduled' }).update({ is_active: true, body: 'Hi {first_name}, your {service_type} with Waves is now {day}, {date}, {window}.\n\n{different_time_line}' });
    await trx('technicians').update({ active: false, field_dispatchable: false });
    tech = await technician();
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Dana', last_name: 'Synthetic', email: `${customerId}@example.invalid`, phone: '+19415550124', address_line1: '12 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, latitude: 27.4700, longitude: -82.5000 });
    [{ id: homeId }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '12 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: true, latitude: 27.4700, longitude: -82.5000 }).returning('id');
    lawn = await visit('Lawn Care', '09:00');
    pest = await visit('Pest Control', '10:00');
  });
  afterEach(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    await trx.rollback();
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  async function technician() {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Staff', email: `${id}@example.invalid`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true }).returning('*'))[0];
  }
  async function visit(service, start, fields = {}) {
    const [row] = await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, property_id: homeId, technician_id: tech.id, scheduled_date: day, window_start: start,
      window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, estimated_duration_minutes: 60, service_type: service, status: 'confirmed', ...fields,
    }).returning('*');
    await trx('appointment_reminders').where({ scheduled_service_id: row.id }).del();
    await trx('appointment_reminders').insert({ scheduled_service_id: row.id, customer_id: row.customer_id, appointment_time: parseETDateTime(`${fields.scheduled_date || day}T${start}`), service_type: service, source: 'test', confirmation_sent: true });
    return row;
  }
  // Somebody else's visit on the same technician's day, next door so no drive gets in the way.
  async function neighbor(start, scheduledDate = next) {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: 'Nia', last_name: 'Synthetic', phone: '+19415550199', address_line1: '14 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, latitude: 27.4701, longitude: -82.5001 });
    const [{ id: home }] = await trx('customer_properties').insert({ customer_id: id, address_line1: '14 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: true, latitude: 27.4701, longitude: -82.5001 }).returning('id');
    return visit('Mosquito', start, { customer_id: id, property_id: home, scheduled_date: scheduledDate });
  }
  const tokenOf = async (job) => (await trx('scheduled_services').where({ id: job.id }).first('reschedule_token')).reschedule_token;
  // What only the account holder's own day reminder carries (appointment-link.js dayListKey), for the day the visits start on.
  const keyOf = (job, on = day) => createHmac('sha256', process.env.JWT_SECRET).update(`waves-appointment-day.v1|${job.id}|${customerId}|${on}`).digest('hex').slice(0, 40);
  async function call(job, body, key = keyOf(job)) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/r/${await tokenOf(job)}${key && `?day=${key}`}`, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const pick = (start, over = {}) => ({ date: next, start_time: start, disclosed_collective: false, disclosed_current_date: day, disclosed_rounds_one_off: null, ...over });
  const both = async (job, start, over) => call(job, pick(start, { linked_choice: 'both', linked_stamp: (await call(job)).body.linkedJobs.stamp, ...over }));
  async function places() {
    const rows = await trx('scheduled_services').whereIn('id', [lawn.id, pest.id]).select('id', trx.raw("to_char(scheduled_date, 'YYYY-MM-DD') as date"), 'window_start');
    return [lawn, pest].map(({ id }) => { const row = rows.find((r) => r.id === id); return `${row.date} ${row.window_start.slice(0, 5)}`; });
  }
  const STAYED = [`${day} 09:00`, `${day} 10:00`];
  const MOVED = [`${next} 13:00`, `${next} 14:00`];

  test('the page names both jobs by service and time only', async () => {
    const { body } = await call(lawn);
    expect(body.linkedJobs).toEqual({
      stamp: expect.stringMatching(/^[0-9a-f]{64}$/), together: true, otherOnPlan: false,
      jobs: [{ service: 'Lawn Care', start: '09:00', opened: true }, { service: 'Pest Control', start: '10:00', opened: false }],
    });
  });

  test('the page hears when another job belongs to a plan, and only then', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ is_recurring: true });
    expect((await call(lawn)).body.linkedJobs.otherOnPlan).toBe(true);
    expect((await call(pest)).body.linkedJobs.otherOnPlan).toBe(false);
  });

  test('"Move both": both land with their distance kept, one text names both, the office gets one line', async () => {
    expect(await both(lawn, '13:00')).toMatchObject({ status: 200, body: {
      success: true, newDate: next, originalDate: day, seriesShifted: false, texted: true,
      linkedJobs: [{ service: 'Lawn Care', start: '13:00', opened: true }, { service: 'Pest Control', start: '14:00', opened: false }],
    } });
    expect(await places()).toEqual(MOVED);
    expect(mockTexts).toHaveLength(1);
    expect(mockTexts[0].body).toMatch(/lawn care and pest control/i);
    // The customer's own move: it does not count as staff answering them.
    expect(mockTexts[0].metadata.staff_action_confirmation).toBe(false);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][1].why).toMatch(/Lawn Care and Pest Control/);
    const logs = await trx('reschedule_log').whereIn('scheduled_service_id', [lawn.id, pest.id]);
    expect(logs.map((log) => log.initiated_by)).toEqual(['customer_self_serve', 'customer_self_serve']);
  });

  test('"Only this one" leaves the other where it is', async () => {
    expect((await call(lawn, pick('13:00', { linked_choice: 'one' }))).status).toBe(200);
    expect(await places()).toEqual([MOVED[0], STAYED[1]]);
  });

  test('no answer: nothing moves and the page asks again', async () => {
    expect(await call(lawn, pick('13:00'))).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect(await places()).toEqual(STAYED);
    expect(mockTexts).toHaveLength(0);
  });

  test('a time only one of them fits moves neither, says why and texts nobody', async () => {
    await neighbor('15:00');
    const refused = await both(lawn, '13:00');
    expect(refused).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
    expect(refused.body.error).toMatch(/doesn't fit both jobs, so nothing moved/);
    expect(await places()).toEqual(STAYED);
    expect(mockTexts).toHaveLength(0);
    // The same hour still takes the one job alone.
    expect((await call(lawn, pick('13:00', { linked_choice: 'one' }))).status).toBe(200);
  });

  // The open-hours list names only the hours beside another stop: the second job's hour is not on it.
  test.each([['after', '09:00', '11:00', '12:00'], ['before', '15:00', '12:00', '13:00']])('both fit right %s another stop', async (_where, stop, first, second) => {
    await neighbor(stop);
    expect((await both(lawn, first)).status).toBe(200);
    expect(await places()).toEqual([`${next} ${first}`, `${next} ${second}`]);
  });

  test('a job that would start after its own two-hour window moves neither', async () => {
    const [{ id: far }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '90 Test Pine Rd', city: 'Parrish', state: 'FL', zip: '34219', active: true, latitude: 27.5900, longitude: -82.4200 }).returning('id');
    await trx('linked_day_choices').insert([lawn, pest].map(({ id }) => ({ scheduled_service_id: id, service_date: day, visit_group: customerId })));
    await trx('scheduled_services').where({ id: pest.id }).update({ property_id: far, lat: 27.5900, lng: -82.4200, window_start: '09:00', window_end: '10:00' });
    await trx('scheduled_services').whereIn('id', [lawn.id, pest.id]).update({ estimated_duration_minutes: 120 });
    expect(await both(lawn, '10:00')).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
    expect(await places()).toEqual([STAYED[0], STAYED[0]]);
  });

  test('the second job keeps its own start rule: an attic treatment late on a summer morning moves neither', async () => {
    const policy = require('../services/scheduling/service-booking-policy');
    const real = policy.evaluateBookingSlotPolicy;
    const year = Number(next.slice(0, 4)) + 1;
    let on = `${year}-07-15`;
    await trx('scheduled_services').where({ id: pest.id }).update({ service_type: 'Bora-Care Wood Treatment Service' });
    const spy = jest.spyOn(policy, 'evaluateBookingSlotPolicy').mockImplementation((args) => real({ ...args, date: on }));
    try {
      expect(await both(lawn, '13:00')).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
      expect(await places()).toEqual(STAYED);
      on = `${year + 1}-01-15`;
      expect((await both(lawn, '13:00')).status).toBe(200);
    } finally { spy.mockRestore(); }
  });

  test('hours kept free of outdoor work for rain hold for the second job too, when the technician gets to it', async () => {
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    const rain = require('../services/scheduling/rain-outdoor-hold');
    try {
      await trx('scheduled_services').where({ id: lawn.id }).update({ service_type: 'Rodent Trapping Service' });
      await rain.saveOutdoorHold({ date: next, startMin: 14 * 60, endMin: 15 * 60 });
      expect(await both(lawn, '13:00')).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
      // At 2:00 by the clock, but the job before it takes two hours.
      await rain.clearOutdoorHold({ date: next });
      await rain.saveOutdoorHold({ date: next, startMin: 15 * 60, endMin: 16 * 60 });
      await trx('scheduled_services').where({ id: lawn.id }).update({ estimated_duration_minutes: 120 });
      expect(await both(lawn, '13:00')).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
      expect(await places()).toEqual(STAYED);
    } finally { delete process.env.GATE_RAINOUT_BATCH_MOVER; }
    expect((await both(lawn, '13:00')).status).toBe(200);
  });

  test('two homes need the same gap between them as any two stops', async () => {
    process.env.GATE_SLOT_TRAVEL_GAP = 'true';
    try {
      const far = { lat: 27.5900, lng: -82.4200 };
      const [{ id: home }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '90 Test Pine Rd', city: 'Parrish', state: 'FL', zip: '34219', active: true, latitude: far.lat, longitude: far.lng }).returning('id');
      await trx('linked_day_choices').insert([lawn, pest].map(({ id }) => ({ scheduled_service_id: id, service_date: day, visit_group: customerId })));
      await neighbor('15:00');
      const drive = Math.ceil(require('../services/auto-dispatch/geo').driveMin({ lat: 27.4700, lng: -82.5000 }, far));
      const lasting = (minutes) => trx('scheduled_services').where({ id: pest.id }).update({ property_id: home, ...far, window_end: '10:15', estimated_duration_minutes: minutes });
      // Noon to 3 PM: an hour's work, the drive and its 15 minutes, the second job, the drive back and its 15 minutes.
      const most = 180 - 60 - 2 * (drive + 15);
      await lasting(most + 10);
      expect(await both(lawn, '12:00')).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
      expect(await places()).toEqual(STAYED);
      await lasting(most - 5);
      expect((await both(lawn, '12:00')).status).toBe(200);
    } finally { delete process.env.GATE_SLOT_TRAVEL_GAP; }
  });

  test('two jobs at one hour need room for both', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '09:00', window_end: '10:00' });
    await neighbor('15:00');
    expect(await both(lawn, '13:00')).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
    expect((await both(lawn, '12:00')).status).toBe(200);
  });

  test('two jobs at one hour and a third the hour after need room for all three', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '09:00', window_end: '10:00' });
    await visit('Mosquito', '10:00');
    await neighbor('16:00');
    expect(await both(lawn, '13:00')).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
    expect(await places()).toEqual([STAYED[0], STAYED[0]]);
    expect((await both(lawn, '12:00')).status).toBe(200);
  });

  test("two technicians' jobs at one hour do not take each other's room", async () => {
    await onTwoRoutes({ window_start: '09:00', window_end: '10:00' });
    await neighbor('15:00');
    expect((await both(lawn, '13:00')).status).toBe(200);
  });

  // Two technicians' jobs, linked by the office's own Link.
  async function onTwoRoutes(change) {
    const other = await technician();
    const group = randomUUID();
    await trx('scheduled_services').where({ id: pest.id }).update({ technician_id: other.id, ...change });
    await trx('linked_day_choices').insert([lawn, pest].map(({ id }) => ({ scheduled_service_id: id, service_date: day, visit_group: group })));
    return other;
  }

  test("two technicians' jobs that both go to one of them must fit that technician's day", async () => {
    const other = await onTwoRoutes({ window_start: '09:00', window_end: '10:00' });
    const last = (await call(lawn)).body.availability.days.find(({ date }) => date === next).slots.at(-1).start_time;
    await trx('technicians').where({ id: other.id }).update({ active: false, field_dispatchable: false });
    expect(await both(lawn, last)).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
    expect(await places()).toEqual([STAYED[0], STAYED[0]]);
    await trx('technicians').where({ id: other.id }).update({ active: true, field_dispatchable: true });
    expect((await both(lawn, last)).status).toBe(200);
  });

  test('jobs at two homes need the drive between them', async () => {
    const [{ id: far }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '90 Test Pine Rd', city: 'Parrish', state: 'FL', zip: '34219', active: true, latitude: 27.5900, longitude: -82.4200 }).returning('id');
    await trx('linked_day_choices').insert([lawn, pest].map(({ id }) => ({ scheduled_service_id: id, service_date: day, visit_group: customerId })));
    await trx('scheduled_services').where({ id: pest.id }).update({ property_id: far, lat: 27.5900, lng: -82.4200 });
    const asked = jest.spyOn(require('../services/rebooker'), 'probeMoveConflicts');
    await both(lawn, '13:00');
    const [{ target }] = asked.mock.calls.map(([one]) => one).filter((one) => one.target.id === lawn.id);
    asked.mockRestore();
    expect(target.windowStart).toBe('13:00');
    expect(target.windowEnd > '15:00').toBe(true);
  });

  test('a job that got longer while it waited for the locks: nothing moves', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '09:00', window_end: '10:00' });
    const longer = () => trx('scheduled_services').where({ id: pest.id }).update({ estimated_duration_minutes: 180 });
    expect(await asItLocks(longer, () => both(lawn, '13:00'))).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect(await places()).toEqual([STAYED[0], STAYED[0]]);
  });

  test('half past the hour is never turned into another time', async () => {
    await trx('scheduled_services').where({ id: lawn.id }).update({ is_recurring: true, recurring_pattern: 'quarterly' });
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    const refused = await both(lawn, '13:30');
    delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
    expect(refused).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
    expect(await places()).toEqual(STAYED);
  });

  test('the same request again, when the office has moved the other job since without a log line', async () => {
    const request = pick('13:00', { linked_choice: 'both', linked_stamp: (await call(lawn)).body.linkedJobs.stamp });
    expect((await call(lawn, request)).status).toBe(200);
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '16:00', window_end: '17:00' });
    expect((await call(lawn, request)).status).toBe(409);
  });

  test('the same request again, when the office has put the other job on hold since', async () => {
    process.env.GATE_VISIT_HOLD = 'true';
    try {
      const request = pick('13:00', { linked_choice: 'both', linked_stamp: (await call(lawn)).body.linkedJobs.stamp });
      expect((await call(lawn, request)).status).toBe(200);
      await trx('scheduled_services').where({ id: pest.id }).update({ held_at: new Date() });
      expect((await call(lawn, request)).status).toBe(409);
    } finally { delete process.env.GATE_VISIT_HOLD; }
  });

  test("a move the customer's own limits refuse keeps that answer", async () => {
    const internals = require('../routes/reschedule-public')._internals;
    const limit = jest.spyOn(internals, 'assertMoveLimitAllows').mockRejectedValue(Object.assign(new Error('Text or call us.'), { statusCode: 409, code: 'MOVE_LIMIT' }));
    const refused = await both(lawn, '13:00');
    limit.mockRestore();
    expect(refused).toMatchObject({ status: 409, body: { code: 'MOVE_LIMIT', error: 'Text or call us.' } });
    expect(await places()).toEqual(STAYED);
  });

  test('the same request again, when another job of theirs is beside them on that day', async () => {
    const request = pick('13:00', { linked_choice: 'both', linked_stamp: (await call(lawn)).body.linkedJobs.stamp });
    expect((await call(lawn, request)).status).toBe(200);
    // Booked beside them: now the three are one visit.
    await visit('Mosquito', '14:00', { scheduled_date: next });
    expect(await call(lawn, request)).toMatchObject({ status: 200, body: { success: true, linkedJobs: [{ service: 'Lawn Care', start: '13:00' }, { service: 'Pest Control', start: '14:00' }] } });
    expect(mockTexts).toHaveLength(1);
  });

  test('the time they already have: nothing is written and nobody is told', async () => {
    expect(await both(lawn, '09:00', { date: day })).toMatchObject({ status: 200, body: { success: true, texted: false, linkedJobs: [{ start: '09:00' }, { start: '10:00' }] } });
    expect(await places()).toEqual(STAYED);
    expect(await trx('reschedule_log').whereIn('scheduled_service_id', [lawn.id, pest.id])).toHaveLength(0);
    expect(mockTexts).toHaveLength(0);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  test.each([['stayed', false, '13:00'], ['moved again meanwhile', true, '11:00']])("the booking's own copy of the time, visit %s", async (_what, again, start) => {
    const [{ id: copy }] = await trx('self_booked_appointments').insert({ customer_id: customerId, date: day, start_time: '09:00', end_time: '10:00' }).returning('id');
    await trx('scheduled_services').where({ id: lawn.id }).update({ self_booking_id: copy });
    if (again) {
      mockAsItSends = async () => {
        await trx('scheduled_services').where({ id: lawn.id }).update({ window_start: start, window_end: '12:00' });
        await trx('self_booked_appointments').where({ id: copy }).update({ date: next, start_time: start, end_time: '12:00' });
      };
    }
    expect((await both(lawn, '13:00')).status).toBe(200);
    expect((await trx('self_booked_appointments').where({ id: copy }).first()).start_time.slice(0, 5)).toBe(start);
  });

  test("a plan's later visits stay", async () => {
    const later = etDateString(addETDays(new Date(), 92));
    await trx('scheduled_services').where({ id: pest.id }).update({ is_recurring: true, recurring_pattern: 'quarterly' });
    const child = await visit('Pest Control', '10:00', { scheduled_date: later, is_recurring: true, recurring_pattern: 'quarterly', recurring_parent_id: pest.id });
    expect((await both(lawn, '13:00')).status).toBe(200);
    expect(await places()).toEqual(MOVED);
    expect(etDateString(parseETDateTime(`${later}T12:00`))).toBe(later);
    expect((await trx('scheduled_services').where({ id: child.id }).first(trx.raw("to_char(scheduled_date, 'YYYY-MM-DD') as date"))).date).toBe(later);
  });

  // A reschedule link never expires: a tenant who left may still hold it.
  test.each([['no key', () => ''], ["another visit's key", () => keyOf(pest)], ["another day's key", () => keyOf(lawn, next)], ['a garbled key', () => encodeURIComponent('é'.repeat(40))]])('a link with %s names no other job, moves its own one and cannot move both', async (_name, key) => {
    const { stamp } = (await call(lawn)).body.linkedJobs;
    expect((await call(lawn, undefined, key())).body).not.toHaveProperty('linkedJobs');
    const refused = await call(lawn, pick('13:00', { linked_choice: 'both', linked_stamp: stamp }), key());
    expect(refused).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect(JSON.stringify(refused.body)).not.toMatch(/Pest/);
    expect(await places()).toEqual(STAYED);
    // Its page asked nothing, so nothing is asked now.
    expect((await call(lawn, pick('13:00'), key())).status).toBe(200);
    expect(await places()).toEqual([MOVED[0], STAYED[1]]);
  });

  test.each([
    ['day', () => ({ scheduled_date: next })],
    ['customer', async () => ({ customer_id: (await neighbor('08:00')).customer_id })],
  ])('jobs that went to another %s after the link was read are not named', async (_what, change) => {
    const svc = await require('../routes/reschedule-public')._internals.loadById(lawn.id);
    const { customerOffer } = require('../services/linked-visits-customer');
    expect(await customerOffer(svc, keyOf(lawn))).not.toBeNull();
    await trx('scheduled_services').whereIn('id', [lawn.id, pest.id]).update(await change());
    expect(await customerOffer(svc, keyOf(lawn))).toBeNull();
  });

  test('the key of a day that is over names no other job', async () => {
    const past = etDateString(addETDays(new Date(), -1));
    await trx('scheduled_services').whereIn('id', [lawn.id, pest.id]).update({ scheduled_date: past });
    const { body } = await call(lawn, undefined, keyOf(lawn, past));
    expect(body.missed).toBe(true);
    expect(body).not.toHaveProperty('linkedJobs');
  });

  test('a link with no good key costs no read, and a single move with none goes straight on', async () => {
    const svc = await require('../routes/reschedule-public')._internals.loadById(lawn.id);
    const token = await tokenOf(lawn);
    const { commitChoice, customerOffer } = require('../services/linked-visits-customer');
    const read = jest.fn();
    const next = jest.fn();
    trx.on('query', read);
    try {
      expect(await customerOffer(svc, 'wrong')).toBeNull();
      await commitChoice({ params: { token }, query: {}, body: pick('13:00') }, {}, next);
    } finally { trx.removeListener('query', read); }
    expect(read).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  test("answers that are not text are refused, and a bad link stays a plain 404", async () => {
    const answer = (body, token) => fetch(`http://127.0.0.1:${server.address().port}/r/${token}?day=${keyOf(lawn)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const token = await tokenOf(lawn);
    expect((await answer(pick('13:00', { linked_choice: { toString: 1 } }), token)).status).toBe(400);
    expect((await answer(pick({ toString: 1 }, { linked_choice: 'both' }), token)).status).toBe(400);
    const missing = await answer(pick('13:00', { linked_choice: 'both' }), 'zz');
    expect([missing.status, await missing.json()]).toEqual([404, { error: 'Not found' }]);
    expect(await places()).toEqual(STAYED);
  });

  test('a repeated request needs the proof too', async () => {
    const request = pick('13:00', { linked_choice: 'both', linked_stamp: (await call(lawn)).body.linkedJobs.stamp });
    expect((await call(lawn, request)).status).toBe(200);
    const refused = await call(lawn, request, '');
    expect(refused).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect(JSON.stringify(refused.body)).not.toMatch(/Pest/);
  });

  test.each([
    ['a tenant', () => trx('customers').where({ id: customerId }).update({ service_contact_name: 'Tia Synthetic', service_contact_phone: '+19415550177' })],
    ['a payer', async () => { const [{ id }] = await trx('payers').insert({ display_name: 'Synthetic Payer' }).returning('id'); await trx('scheduled_services').where({ id: pest.id }).update({ payer_id: id }); }],
  ])("an account whose links also reach %s: the key names nothing and 'both' is refused", async (_who, add) => {
    const { stamp } = (await call(lawn)).body.linkedJobs;
    await add();
    expect((await call(lawn)).body).not.toHaveProperty('linkedJobs');
    expect(await call(lawn, pick('13:00', { linked_choice: 'both', linked_stamp: stamp }))).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect(await places()).toEqual(STAYED);
  });

  // Runs `change` when the move takes its locks: after every check made before them.
  async function asItLocks(change, run) {
    const occupancy = require('../services/scheduling/occupancy');
    const real = occupancy.acquireOccupancyLocks;
    const spy = jest.spyOn(occupancy, 'acquireOccupancyLocks').mockImplementationOnce(async (...args) => { await change(); return real(...args); });
    try { const result = await run(); expect(spy).toHaveBeenCalled(); return result; } finally { spy.mockRestore(); }
  }

  test('a tenant added while it waited for the locks: nothing moves', async () => {
    const add = () => trx('customers').where({ id: customerId }).update({ service_contact_name: 'Tia Synthetic', service_contact_phone: '+19415550177' });
    expect(await asItLocks(add, () => both(lawn, '13:00'))).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect(await places()).toEqual(STAYED);
    expect(mockTexts).toHaveLength(0);
  });

  test('two jobs at one hour and a visit booked into the second hour while it waited for the locks: nothing moves', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '09:00', window_end: '10:00' });
    expect(await asItLocks(() => neighbor('14:00'), () => both(lawn, '13:00'))).toMatchObject({ status: 409, body: { code: 'LINKED_NO_FIT' } });
    expect(await places()).toEqual([STAYED[0], STAYED[0]]);
    expect(mockTexts).toHaveLength(0);
  });

  test('a booking the office has not reviewed is never named, and the visit goes alone', async () => {
    const { stamp } = (await call(lawn)).body.linkedJobs;
    await trx('scheduled_services').where({ id: pest.id }).update({ source_action: 'voice_agent', customer_confirmed: false });
    expect((await call(lawn)).body).not.toHaveProperty('linkedJobs');
    expect((await call(lawn, pick('13:00', { linked_choice: 'both', linked_stamp: stamp }))).status).toBe(409);
    expect(await places()).toEqual(STAYED);
    expect((await call(lawn, pick('13:00'))).status).toBe(200);
    expect(await places()).toEqual([MOVED[0], STAYED[1]]);
  });

  test("'both' with spaces around the date or time still moves both", async () => {
    expect((await both(lawn, ' 13:00 ', { date: ` ${next} ` })).status).toBe(200);
    expect(await places()).toEqual(MOVED);
  });

  test.each([{ date: 'soon' }, { date: '2027-02-30' }, { start_time: '25:00' }, { start_time: '1 PM' }, { start_time: null }])("a malformed 'both' is refused, never a single move: %j", async (over) => {
    expect((await both(lawn, '13:00', over)).status).toBe(400);
    const next = jest.fn();
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await require('../services/linked-visits-customer').commitChoice({ params: { token: await tokenOf(lawn) }, query: {}, body: pick('13:00', { linked_choice: ' Both', ...over }) }, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
    expect(await places()).toEqual(STAYED);
  });

  test('the list, the proof and the stamp are of one read, and history is read once for all jobs', async () => {
    const seen = [];
    const note = (query) => seen.push(query.sql);
    trx.on('query', note);
    try { await require('../services/linked-visits-customer').customerOffer(await require('../routes/reschedule-public')._internals.loadById(lawn.id), keyOf(lawn)); } finally { trx.removeListener('query', note); }
    expect(seen.filter((sql) => /^select \* from "scheduled_services" where "id" in/.test(sql))).toHaveLength(1);
    expect(seen.filter((sql) => /from "reschedule_log"/.test(sql) && /"new_window"/.test(sql))).toHaveLength(1);
    expect(seen.filter((sql) => /from "scheduled_services" as "s"/.test(sql) && /"s"\."office_move_approved_for"/.test(sql))).toHaveLength(2); // this test's own read, then the others
  });

  // Ordinary jobs, each with its own price: the ones whose billing takes the most reading.
  const priced = async () => {
    await trx('customers').where({ id: customerId }).update({ billing_mode: 'per_application' });
    await trx('scheduled_services').whereIn('id', [lawn.id, pest.id]).update({ estimated_price: 80 });
  };

  // Two moves of the customer's own that still stand, hours ago: the next one depends on whether any visit was completed.
  const movedTwice = async (job) => trx('reschedule_log').insert([['08:00-09:00', '15:00-16:00', 200], ['15:00-16:00', `${job.window_start.slice(0, 5)}-17:00`, 100]].map(([from, to, ago]) => ({
    scheduled_service_id: job.id, customer_id: customerId, original_date: day, new_date: day, reason_code: 'customer_request', initiated_by: 'customer_self_serve', original_window: from, new_window: to, created_at: new Date(Date.now() - ago * 60000),
  })));

  test.each([['never moved', false], ['each moved twice', true]])('a third linked job adds no reads to the page: %s', async (_name, moved) => {
    const { customerOffer } = require('../services/linked-visits-customer');
    await priced();
    if (moved) {
      await visit('Pest Control', '09:00', { scheduled_date: '2026-01-05', status: 'completed' });
      for (const job of await trx('scheduled_services').whereIn('id', [lawn.id, pest.id])) await movedTwice(job);
    }
    await trx('scheduled_services').whereIn('id', [lawn.id, pest.id]).update({ customer_asked_time: true });
    const reads = async () => {
      const svc = await require('../routes/reschedule-public')._internals.loadById(lawn.id);
      const seen = [];
      const note = (query) => seen.push(query.sql);
      trx.on('query', note);
      try { expect((await customerOffer(svc, keyOf(lawn))).together).toBe(true); } finally { trx.removeListener('query', note); }
      return seen;
    };
    await reads(); // what is read once per process is out of the way
    const two = await reads();
    const third = await visit('Mosquito', '10:00', { customer_asked_time: true, estimated_price: 80 });
    if (moved) await movedTwice(await trx('scheduled_services').where({ id: third.id || third }).first());
    const three = await reads();
    expect(three).toHaveLength(two.length);
    expect(three.filter((sql) => /from "scheduled_services".*"status" = .*limit/.test(sql) && /^select "id"/.test(sql))).toHaveLength(moved ? 1 : 0);
  });

  test.each([
    ['one visit by the clock', { window_start: '10:00', window_end: '11:00' }, {}],
    ['hours apart, on one invoice', { window_start: '14:00', window_end: '15:00' }, { linked: true }],
    ['hours apart, one of them part paid', { window_start: '14:00', window_end: '15:00', prepaid_amount: 30 }, { linked: true }],
    ['hours apart, one of them unlinked', { window_start: '14:00', window_end: '15:00' }, { linked: false, unlinked: true }],
  ])('who goes along is the same when billing is read only if it can matter: %s', async (_name, change, said) => {
    const { loadDays } = require('../services/linked-day-jobs');
    await priced();
    await trx('scheduled_services').where({ id: pest.id }).update(change);
    if ('linked' in said) await trx('linked_day_choices').insert([lawn, pest].map(({ id }) => ({ scheduled_service_id: id, service_date: day, ...said })));
    const visits = async (options) => (await loadDays(trx, [day], customerId, options))[0].visits.map((one) => [...one].sort());
    const all = await visits();
    expect(await visits({ visitsOnly: true })).toEqual(all);
    expect(all).toEqual(said.unlinked || change.prepaid_amount ? [] : [[lawn.id, pest.id].sort()]);
  });

  test('who pays, read for all jobs at once, is what the single read says', async () => {
    const payer = require('../services/payer');
    const mk = async (active) => (await trx('payers').insert({ display_name: 'Synthetic Payer', active }).returning('id'))[0].id;
    const [on, off] = [await mk(true), await mk(false)];
    const jobs = [await visit('A', '09:00'), await visit('B', '09:00', { payer_id: on }), await visit('C', '09:00', { payer_id: off }), await visit('D', '09:00', { self_pay_override: true })];
    for (const [account, expected] of [[null, [null, on, null, null]], [on, [on, on, null, null]], [off, [null, on, null, null]]]) {
      await trx('customers').where({ id: customerId }).update({ payer_id: account });
      const many = await payer.payerIdsForVisits(trx, jobs.map(({ id }) => id));
      expect(jobs.map(({ id }) => many.get(id))).toEqual(expected);
      for (const { id } of jobs) expect((await payer.resolveForInvoice({ database: trx, customerId, scheduledServiceId: id, throwOnError: true })).payerId).toBe(many.get(id));
    }
  });

  test('the batched intent and restore count answer as the single ones do', async () => {
    const promise = require('../services/time-promise');
    const fence = require('../services/cancel-generation-fence');
    const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000);
    const log = (job, over) => trx('reschedule_log').insert({ scheduled_service_id: job.id, customer_id: customerId, original_date: day, new_date: day, reason_code: 'x', initiated_by: 'admin', original_window: '09:00-10:00', new_window: '11:00-12:00', created_at: at(30), ...over });
    const mk = async (asked, askedAt) => visit('Mosquito', '10:00', { customer_asked_time: asked, customer_asked_time_at: askedAt });
    const jobs = [await mk(true, null), await mk(true, at(60)), await mk(true, at(10)), await mk(false, null), await mk(null, null), await mk(true, at(60))];
    await log(jobs[1]); await log(jobs[2]); await log(jobs[3]);
    await log(jobs[5], { new_window: '09:00-12:00' }); // longer only: the choice still holds
    await trx('job_status_history').insert({ job_id: jobs[0].id, from_status: 'cancelled', to_status: 'confirmed' });
    const many = await promise.loadCurrentIntents(trx, jobs);
    const counts = await fence.restorationCounts(trx, jobs.map(({ id }) => id));
    for (const job of jobs) {
      expect([many.get(job.id), counts.get(job.id)]).toEqual([(await promise.memberIntentState(trx, job)).intent, await fence.countRestorations(trx, job.id)]);
    }
    expect([...many.values()]).toEqual([true, null, true, null, null, true]);
    expect([...counts.values()]).toEqual([1, 0, 0, 0, 0, 0]);
  });

  test('a text that did not go out is not promised', async () => {
    await trx('sms_templates').where({ template_key: 'appointment_rescheduled' }).update({ is_active: false });
    expect(await both(lawn, '13:00')).toMatchObject({ status: 200, body: { success: true, texted: false } });
    expect(await places()).toEqual(MOVED);
  });

  test('a linked job the customer cannot move is named, and stays', async () => {
    // Three moves today already: its day is full, the opened one's is not.
    await trx('reschedule_log').insert(Array.from({ length: 3 }, (_n, i) => ({ scheduled_service_id: pest.id, customer_id: customerId, original_date: day, new_date: day, reason_code: 'customer_request', initiated_by: 'customer_self_serve', original_window: '10:00-11:00', new_window: `${11 + i}:00-${12 + i}:00`, created_at: new Date(Date.now() - (i + 1) * 60000) })));
    expect((await call(lawn)).body.linkedJobs).toMatchObject({ together: false, stamp: null, jobs: [{ service: 'Lawn Care' }, { service: 'Pest Control' }] });
    // Nothing to choose, so no answer is asked for.
    expect((await call(lawn, pick('13:00'))).status).toBe(200);
    expect(await places()).toEqual([MOVED[0], STAYED[1]]);
  });

  test('jobs that changed since the page loaded are asked about again', async () => {
    const stamp = (await call(lawn)).body.linkedJobs.stamp;
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '11:00', window_end: '12:00' });
    expect(await call(lawn, pick('13:00', { linked_choice: 'both', linked_stamp: stamp }))).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect((await places())[0]).toBe(STAYED[0]);
  });

  test('a job refused once the jobs are locked takes the other one back', async () => {
    const limits = require('../services/scheduling/customer-move-limits');
    const real = limits.dayCapReached;
    const stamp = (await call(lawn)).body.linkedJobs.stamp;
    const spy = jest.spyOn(limits, 'dayCapReached').mockImplementation(async (svc, options) => (svc.id === lawn.id ? true : real(svc, options)));
    try {
      expect(await call(lawn, pick('13:00', { linked_choice: 'both', linked_stamp: stamp }))).toMatchObject({ status: 409 });
      expect(await places()).toEqual(STAYED);
      expect(mockTexts).toHaveLength(0);
    } finally { spy.mockRestore(); }
  });

  test('the same request again reports the move and sends nothing more', async () => {
    const stamp = (await call(lawn)).body.linkedJobs.stamp;
    const request = pick('13:00', { linked_choice: 'both', linked_stamp: stamp });
    expect((await call(lawn, request)).status).toBe(200);
    expect(await call(lawn, request)).toMatchObject({ status: 200, body: { success: true, linkedJobs: [{ start: '13:00' }, { start: '14:00' }] } });
    expect(mockTexts).toHaveLength(1);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(await trx('reschedule_log').where({ scheduled_service_id: lawn.id })).toHaveLength(1);
  });

  test('switched off: no other job is named, one moves as before, and "both" is refused', async () => {
    const stamp = (await call(lawn)).body.linkedJobs.stamp;
    delete process.env.GATE_LINKED_VISITS_TOGETHER;
    expect((await call(lawn)).body).not.toHaveProperty('linkedJobs');
    expect(await call(lawn, pick('13:00', { linked_choice: 'both', linked_stamp: stamp }))).toMatchObject({ status: 409, body: { code: 'SCOPE_CHANGED' } });
    expect(await places()).toEqual(STAYED);
    expect((await call(lawn, pick('13:00'))).status).toBe(200);
    expect(await places()).toEqual([MOVED[0], STAYED[1]]);
  });

  describe('on the phone', () => {
    const CALL = 'CA00000000000000000000000000000505';
    let ctx;
    beforeEach(async () => {
      await trx('call_log').insert({ twilio_call_sid: CALL, direction: 'inbound', from_phone: '+19415550124', to_phone: '+19415550100', source: 'test', customer_id: customerId });
      ctx = {
        db: require('../models/db'), callSid: CALL, customerId, callerVerified: true, attested: true, customerTier: 'full', callerTurns: 1, linkedAsks: new Map(),
        resolveVisitRef: () => ({ id: lawn.id }), resolveSlotRef: () => ({ date: next, startMinutes: 13 * 60, duration: 60 }), markRescheduled: jest.fn(),
      };
    });
    const say = (linked, over = {}) => require('../services/voice-agent/realtime-v2-tools').executeRealtimeV2Tool('reschedule_visit', { slot_ref: 'S1', visit_ref: 'V1', ...(linked ? { linked } : {}) }, { ...ctx, ...over });
    const agentAsks = () => require('../services/voice-agent/linked-visits-call').questionSaid(ctx.linkedAsks, ctx.callerTurns);
    const callerAnswers = () => { agentAsks(); ctx.callerTurns += 1; };

    test('names both jobs and asks; an answer the caller never gave moves nothing', async () => {
      expect(await say('both')).toMatch(/Nothing has moved yet.*: Lawn Care and Pest Control\. .*ask the caller whether to move both or only the Lawn Care/);
      expect(await say('both')).toMatch(/Nothing has moved yet/);
      expect(await places()).toEqual(STAYED);
      expect(ctx.markRescheduled).not.toHaveBeenCalled();
    });

    test('"both" moves both and sends one text', async () => {
      await say();
      callerAnswers();
      expect(await say('both')).toMatch(/^Visits rescheduled to .*Lawn Care \(arrival 1:00.*Pest Control \(arrival 2:00.*A text with the new time was sent\.$/);
      expect(await places()).toEqual(MOVED);
      expect(mockTexts.map(({ body }) => body)).toEqual([expect.stringMatching(/lawn care and pest control/i)]);
      expect(ctx.markRescheduled.mock.calls.map(([id]) => id).sort()).toEqual([lawn.id, pest.id].sort());
    });

    test('"one" moves the one and says the other stayed', async () => {
      await say();
      callerAnswers();
      expect(await say('one')).toMatch(/^Visit rescheduled to .*Also tell the caller: Pest Control on .*did not move\.$/);
      expect(await places()).toEqual([MOVED[0], STAYED[1]]);
      expect(mockTexts).toHaveLength(0);
    });

    test('jobs whose texts go to different people each get their own text', async () => {
      const reminders = require('../services/appointment-reminders');
      const real = reminders.cancellationRecipientKey;
      const spy = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (id, ...rest) => (id === pest.id ? 'a tenant' : real(id, ...rest)));
      try {
        await say();
        callerAnswers();
        await say('both');
        expect(await places()).toEqual(MOVED);
        expect(mockTexts).toHaveLength(2);
        expect(mockTexts.filter(({ body }) => /lawn care/i.test(body) && /pest control/i.test(body))).toEqual([]);
      } finally { spy.mockRestore(); }
    });

    test('a time that cannot fit both moves nothing and says so', async () => {
      await neighbor('15:00');
      await say();
      callerAnswers();
      expect(await say('both')).toMatch(/does not fit both jobs, so nothing moved/);
      expect(await places()).toEqual(STAYED);
      expect(ctx.markRescheduled).not.toHaveBeenCalled();
    });

    test('an answer about one time does not move them to another', async () => {
      await say();
      callerAnswers();
      expect(await say('both', { resolveSlotRef: () => ({ date: next, startMinutes: 15 * 60, duration: 60 }) })).toMatch(/Nothing has moved yet/);
      expect(await places()).toEqual(STAYED);
    });

    test('an unclear answer, asked again in the same breath: nothing moves until the caller speaks', async () => {
      await say();
      callerAnswers();
      expect(await say()).toMatch(/Nothing has moved yet/);
      expect(await say('both')).toMatch(/Nothing has moved yet/);
      expect(await places()).toEqual(STAYED);
    });

    test('the other job went away while they were moving: the one waits for a new answer', async () => {
      await say();
      callerAnswers();
      const relay = require('../services/voice-agent/relay-context');
      const spy = jest.spyOn(relay, 'claimOwnedElsewhere').mockResolvedValue(true);
      try { expect(await say('both', { sessionKey: 'now' })).toMatch(/just changed, so nothing moved/); } finally { spy.mockRestore(); }
      await trx('scheduled_services').where({ id: pest.id }).update({ status: 'cancelled' });
      expect(await say()).toMatch(/^Nothing has moved\..*ask whether to move only the Lawn Care/);
      expect((await places())[0]).toBe(STAYED[0]);
      callerAnswers();
      expect(await say('one')).toMatch(/^Visit rescheduled to/);
    });

    test('after a time that did not fit, another time waits for the caller to speak again', async () => {
      await neighbor('15:00');
      await say();
      callerAnswers();
      await say('both');
      const earlier = { resolveSlotRef: () => ({ date: next, startMinutes: 12 * 60, duration: 60 }) };
      expect(await say('both', earlier)).toMatch(/Nothing has moved yet/);
      expect(await say('one', earlier)).toMatch(/Nothing has moved yet/);
      expect(await places()).toEqual(STAYED);
      callerAnswers();
      expect(await say('both', earlier)).toMatch(/^Visits rescheduled to/);
    });

    test.each([
      ['was cancelled', { status: 'cancelled' }],
      ['can no longer go along', { window_end: null }],
    ])('"both" never moves only one: the other job %s since the question', async (_what, change) => {
      await say();
      callerAnswers();
      await trx('scheduled_services').where({ id: pest.id }).update(change);
      expect(await say('both')).toMatch(/^Nothing has moved\..*ask whether to move only the Lawn Care/);
      // Nobody has answered that yet.
      expect(await say('one')).toMatch(/^Nothing has moved\./);
      expect((await places())[0]).toBe(STAYED[0]);
      callerAnswers();
      expect(await say('one')).toMatch(/^Visit rescheduled to/);
      expect((await places())[0]).toBe(MOVED[0]);
    });

    test('jobs that changed since the question are asked about again', async () => {
      await say();
      callerAnswers();
      await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '11:00', window_end: '12:00' });
      expect(await say('both')).toMatch(/Nothing has moved yet.*Pest Control/);
      expect((await places())[0]).toBe(STAYED[0]);
    });

    test('a call that is no longer this session, a practice call and a call with no record move nothing', async () => {
      await say();
      callerAnswers();
      const relay = require('../services/voice-agent/relay-context');
      const spy = jest.spyOn(relay, 'claimOwnedElsewhere').mockResolvedValue(true);
      try { expect(await say('both', { sessionKey: 'old' })).toMatch(/nothing moved/); } finally { spy.mockRestore(); }
      await say();
      callerAnswers();
      expect(await say('both', { sandbox: true })).toMatch(/Nothing written on sandbox/);
      await say();
      callerAnswers();
      expect(await say('both', { callSid: 'CA-none' })).toMatch(/without a live call record/);
      expect(await places()).toEqual(STAYED);
      expect(mockTexts).toHaveLength(0);
    });

    test('a booking the office has not reviewed is not named, and the visit goes alone', async () => {
      await trx('scheduled_services').where({ id: pest.id }).update({ source_action: 'voice_agent', customer_confirmed: false });
      expect(await say()).not.toMatch(/Pest Control/);
      expect(await places()).toEqual([MOVED[0], STAYED[1]]);
    });

    test('"only this one" said about one visit never moves another that goes alone', async () => {
      await say();
      callerAnswers();
      const alone = await visit('Mosquito', '15:00');
      expect(await say('one', { resolveVisitRef: () => ({ id: alone.id || alone }) })).toMatch(/^Nothing has moved\. No other job can move with the Mosquito now\./);
      expect(await places()).toEqual(STAYED);
    });

    test('words spoken before the question was said are no answer', async () => {
      await say();
      ctx.callerTurns += 1;
      expect(await say('both')).toMatch(/Nothing has moved yet/);
      expect(await places()).toEqual(STAYED);
    });

    test('one answer moves one visit: a question about another visit takes the place of the first', async () => {
      const other = { resolveVisitRef: () => ({ id: pest.id }) };
      await say();
      await say(null, other);
      callerAnswers();
      expect(await say('one')).toMatch(/Nothing has moved yet/);
      expect(await places()).toEqual(STAYED);
    });

    test('after a time that did not fit both, "only this one" is asked once', async () => {
      await neighbor('15:00');
      await say();
      callerAnswers();
      await say('both');
      callerAnswers();
      expect(await say('one')).toMatch(/^Visit rescheduled to .*Pest Control .*did not move\.$/);
      expect(await places()).toEqual([MOVED[0], STAYED[1]]);
    });

    test('a job that cannot go along: the caller is asked first, then the one moves and the other stays', async () => {
      await trx('scheduled_services').where({ id: pest.id }).update({ window_end: null });
      expect(await say()).toMatch(/^Nothing has moved\. Pest Control cannot move with the Lawn Care\./);
      expect((await places())[0]).toBe(STAYED[0]);
      callerAnswers();
      expect(await say('one')).toMatch(/^Visit rescheduled to .*Pest Control .*did not move\. To move that too, offer log_callback/);
    });

    test('switched off: one visit moves with no question', async () => {
      delete process.env.GATE_LINKED_VISITS_TOGETHER;
      expect(await say()).toMatch(/^Visit rescheduled to .*Tell the caller clearly\.$/);
      expect(await places()).toEqual([MOVED[0], STAYED[1]]);
    });
  });
});
