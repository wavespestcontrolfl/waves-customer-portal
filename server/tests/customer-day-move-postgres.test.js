/**
 * Quick Move, "all of this customer's stops" (services/customer-day-move.js, GATE_QUICKMOVE_CUSTOMER_DAY, owner 2026-12-30) on
 * REAL Postgres rows: the dispatch route, the Quick Move engine, the mover, the reminders and the linked jobs are all real. Only
 * the phone company is a stub. Fixtures are fictitious; every row is removed after its test. Skips without DATABASE_URL.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/weather-forecast', () => ({
  getDailyRainOutlook: jest.fn().mockResolvedValue(null), getHourlyRainOutlook: jest.fn().mockResolvedValue(null), forecastLinkForZip: jest.fn(() => null),
}));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { etDateString, addETDays, dateOnlyString, parseETDateTime } = require('../utils/datetime-et');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');

jest.setTimeout(120000);

const GATES = {
  GATE_QUICKMOVE_CUSTOMER_DAY: 'true', GATE_DAY_REMINDER_FIRST_STOP: 'true', GATE_APPOINTMENT_PAGE: 'true', GATE_LINKED_JOBS_ONE_INVOICE: 'true',
  GATE_COLLECTIVE_SERIES_ANCHOR: 'true', GATE_ADMIN_COLLECTIVE_MOVE: 'true', GATE_RAINOUT_MOVE_BANNER: 'true', GATE_TECH_MOVE_SERIES: 'true',
};

postgres('Quick Move moves one customer\'s whole day with one text (real Postgres)', () => {
  let db;
  let dispatch;
  let before;
  const made = { customers: [], techs: [], payers: [] };
  const today = etDateString();
  const day = (n) => etDateString(addETDays(new Date(), n));
  const texts = () => sendCustomerMessage.mock.calls.map(([message]) => message);

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local database');
    before = Object.fromEntries(Object.keys(GATES).map((k) => [k, process.env[k]]));
    db = require('../models/db');
    dispatch = require('../routes/admin-dispatch');
  });
  beforeEach(() => {
    Object.assign(process.env, GATES);
    // The clock reads 7:30 AM today, so a move later today is always possible.
    jest.useFakeTimers({ now: parseETDateTime(`${today}T07:30`), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'hrtime', 'queueMicrotask'] });
    sendCustomerMessage.mockReset().mockImplementation(async () => ({ sent: true, providerMessageId: `SM${randomUUID().replace(/-/g, '')}`, auditLogId: randomUUID() }));
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    const mine = (table) => db(table).whereIn('customer_id', made.customers);
    const visits = (await mine('scheduled_services').select('id')).map((v) => v.id);
    await db('messaging_audit_log').whereIn('customer_id', made.customers).del();
    await db('linked_day_choices').whereIn('scheduled_service_id', visits).del();
    await mine('appointment_reminders').del();
    await mine('reschedule_log').del();
    await mine('series_moves').del();
    await mine('short_codes').del();
    await mine('scheduled_services').update({ visit_id: null });
    await mine('service_visits').del();
    await mine('scheduled_services').whereNotNull('recurring_parent_id').del();
    await mine('scheduled_services').del();
    await mine('customer_properties').del();
    await db('customers').whereIn('id', made.customers).del();
    await db('technicians').whereIn('id', made.techs).del();
    await db('payers').whereIn('id', made.payers).del();
    made.customers.length = 0;
    made.payers.length = 0;
    made.techs.length = 0;
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });

  async function makeTech() {
    const id = randomUUID();
    await db('technicians').insert({ id, name: `Synthetic Day ${id.slice(0, 6)}`, employment_status: 'active', field_dispatchable: true });
    made.techs.push(id);
    return id;
  }
  async function makeCustomer(over = {}) {
    const id = randomUUID();
    await db('customers').insert({
      id, first_name: 'Dayzq', last_name: 'Movefixture', active: true, email: `${id}@example.invalid`, address_line1: '1 Example Way', city: 'Test City', zip: '00000',
      phone: testPhone(), billing_mode: 'per_visit', ...over,
    });
    made.customers.push(id);
    return id;
  }
  async function makeVisit(customerId, technicianId, start, end, over = {}) {
    const [row] = await db('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: technicianId, service_type: 'Quarterly Pest Control', status: 'confirmed', reschedule_token: randomUUID(),
      scheduled_date: today, window_start: start, window_end: end, estimated_duration_minutes: 30, estimated_price: 100, ...over,
    }).returning('*');
    return row;
  }
  // Three stops of one customer today: 9:00, 10:00 and, an hour after it ends, 12:00.
  async function fixture({ customer = {}, third = {} } = {}) {
    const customerId = await makeCustomer(customer);
    const techId = await makeTech();
    const stops = [
      await makeVisit(customerId, techId, '09:00', '10:00'),
      await makeVisit(customerId, techId, '10:00', '11:00', { service_type: 'Monthly Lawn Care' }),
      await makeVisit(customerId, techId, '12:00', '13:00', { service_type: 'Mosquito Control', ...third }),
    ];
    return { customerId, techId, stops };
  }
  const shown = (stops) => stops.map((v) => ({
    id: v.id, customer: v.customer_id, date: dateOnlyString(v.scheduled_date), start: String(v.window_start).slice(0, 5), end: String(v.window_end).slice(0, 5),
    job: [v.property_id, v.service_address_line1, v.service_address_line2, v.service_type].map((part) => part || '').join('|'),
    address: v.service_address_line1 || '1 Example Way',
    plan: v.is_recurring ? [v.recurring_parent_id || v.id, v.recurring_pattern, dateOnlyString(v.scheduled_date)].join(' ') : null,
  }));
  const body = (stops, date, start, over = {}) => ({
    reasonCode: 'weather_rain', scope: 'customer', shownStops: shown(stops), notifyCustomer: true,
    target: { date, window: { start, end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}${start.slice(2)}` } }, ...over,
  });
  const move = (f, tapped, asked) => dispatch.quickMoveReply('commit', { serviceId: tapped.id, body: asked, actorTechnicianId: f.techId });
  const slots = async (stops) => {
    const rows = await db('scheduled_services').whereIn('id', stops.map((v) => v.id));
    return stops.map((v) => { const r = rows.find((x) => x.id === v.id); return `${dateOnlyString(r.scheduled_date)} ${String(r.window_start).slice(0, 5)}`; });
  };
  const offered = async (f, tapped) => (await dispatch.quickMoveReply('options', { serviceId: tapped.id, actorTechnicianId: f.techId })).json.customerDay;

  test('to another day: every stop, same order and spacing, one text about the day, nobody else moves', async () => {
    const f = await fixture();
    const other = await makeCustomer();
    const theirs = await makeVisit(other, f.techId, '13:00', '14:00');
    // The second stop is the one tapped: it books the picked hour and the others keep their distance to it.
    const { status, json } = await move(f, f.stops[1], body(f.stops, day(4), '14:00'));
    expect(status).toBe(200);
    expect(await slots(f.stops)).toEqual([`${day(4)} 13:00`, `${day(4)} 14:00`, `${day(4)} 16:00`]);
    expect(await slots([theirs])).toEqual([`${today} 13:00`]);
    expect(texts()).toHaveLength(1);
    const [text] = texts();
    expect(text).toMatchObject({ customerId: f.customerId, appointmentId: f.stops[0].id, purpose: 'appointment' });
    expect(text.body).toMatch(/^Hi Dayzq, Waves moved your 3 services to .*first arrival 1:00 PM - 3:00 PM/);
    expect(json).toMatchObject({ movedCount: 3, failedCount: 0 });
    expect(json.results.map((r) => r.smsSent)).toEqual([true, true, true]);
  });

  test('the text\'s link opens the page that lists the new day', async () => {
    const f = await fixture();
    await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    const [{ body: sent }] = texts();
    const code = sent.match(/Change time: (\S+)/)[1].split('/').pop();
    const { target_url: url } = await db('short_codes').where({ code }).first();
    const { pathname, searchParams } = new URL(url);
    expect(pathname).toBe(`/appointment/${f.stops[0].reschedule_token}`);
    const svc = await db('scheduled_services').where({ id: f.stops[0].id }).first();
    const page = await require('../services/day-visits').listedDay(db, svc, day(4), searchParams.get('day'));
    expect(page.visits.map((v) => v.id)).toEqual(f.stops.map((v) => v.id));
  });

  test('later today: the last stop goes first, so the stops never sit on each other', async () => {
    const f = await fixture();
    const { json } = await move(f, f.stops[0], body(f.stops, today, '10:00'));
    expect(json.overlapWarnings).toEqual([]);
    expect(await slots(f.stops)).toEqual([`${today} 10:00`, `${today} 11:00`, `${today} 13:00`]);
    expect(texts()).toHaveLength(1);
  });

  test('a second tap, one after the other or at the same moment: one move, one text', async () => {
    const f = await fixture();
    const asked = body(f.stops, today, '10:00');
    const replies = await Promise.all([move(f, f.stops[0], asked), move(f, f.stops[0], asked)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(texts()).toHaveLength(1);
    expect(await move(f, f.stops[0], asked)).toMatchObject({ status: 409, json: { error: 'stops_changed' } });
    expect(await slots(f.stops)).toEqual([`${today} 10:00`, `${today} 11:00`, `${today} 13:00`]);
    expect(texts()).toHaveLength(1);
  });

  test('a second tap on plan visits, whose repeated move answers as done: still one text', async () => {
    const f = await fixture();
    await planFor(f, f.stops);
    const asked = body(f.stops, day(4), '09:00');
    await Promise.all([move(f, f.stops[0], asked), move(f, f.stops[0], asked)]);
    expect(texts()).toHaveLength(1);
  });

  // Each stop becomes the current visit of its own quarterly plan, with one later visit.
  async function planFor(f, stops) {
    const base = { is_recurring: true, recurring_ongoing: true, recurring_pattern: 'quarterly' };
    const later = [];
    for (const stop of stops) {
      const over = { ...base, service_type: stop.service_type };
      const root = await makeVisit(f.customerId, f.techId, stop.window_start, stop.window_end, { ...over, status: 'completed', scheduled_date: day(-91) });
      const joined = { ...base, recurring_parent_id: root.id };
      await db('scheduled_services').where({ id: stop.id }).update(joined);
      Object.assign(stop, joined);
      later.push(await makeVisit(f.customerId, f.techId, stop.window_start, stop.window_end, { ...over, recurring_parent_id: root.id, status: 'pending', scheduled_date: day(91) }));
    }
    return later;
  }

  test('plan visits: each stop moves its own plan, and the customer still gets one text', async () => {
    const f = await fixture();
    const later = await planFor(f, f.stops);
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(json).toMatchObject({ movedCount: 3, failedCount: 0 });
    expect((await slots(later)).map((s) => s.slice(0, 10))).not.toContain(day(91));
    expect(texts()).toHaveLength(1);
    const moves = await db('series_moves').where({ customer_id: f.customerId });
    expect(moves).toHaveLength(3);
    expect(moves.every((m) => m.customer_notified === true && m.notified_at)).toBe(true);
  });

  test('a plan that cannot follow its visit: the visit moves alone, and the sheet hears which plan stayed', async () => {
    const f = await fixture();
    const later = await planFor(f, [f.stops[0], f.stops[1]]);
    const rebooker = require('../services/rebooker');
    const real = rebooker.rescheduleSeries;
    jest.spyOn(rebooker, 'rescheduleSeries').mockImplementation((id, ...rest) => (id === f.stops[1].id
      ? Promise.reject(new Error('a later visit cannot move')) : real.call(rebooker, id, ...rest)));
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(json).toMatchObject({ movedCount: 3, failedCount: 0, plansStayed: [f.stops[1].id] });
    expect((await slots([later[1]]))[0]).toBe(`${day(91)} 10:00`);
  });

  // The most common day in production: two services at one home at the same time.
  test.each([['one-time visits', false], ['plan visits', true]])('two services at the same time are no clash with each other: %s', async (_name, plans) => {
    const customerId = await makeCustomer();
    const techId = await makeTech();
    const stops = [await makeVisit(customerId, techId, '14:00', '15:00'), await makeVisit(customerId, techId, '14:00', '15:00', { service_type: 'Monthly Lawn Care' })];
    const f = { customerId, techId, stops };
    if (plans) await planFor(f, stops);
    const { json: sheet } = await dispatch.quickMoveReply('options', { serviceId: stops[0].id, actorTechnicianId: techId });
    expect([...sheet.sameDay, ...sheet.days].flatMap((time) => time.customerDay.conflicts || [])).toEqual([]);
    const { json } = await move(f, stops[0], body(stops, day(4), '14:00'));
    expect(json).toMatchObject({ movedCount: 2, failedCount: 0, overlapWarnings: [] });
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toMatch(/2 services/);
  });

  test("someone else's visit in the new hour is still called a clash after the move", async () => {
    const customerId = await makeCustomer();
    const techId = await makeTech();
    const stops = [await makeVisit(customerId, techId, '14:00', '15:00'), await makeVisit(customerId, techId, '14:00', '15:00', { service_type: 'Monthly Lawn Care' })];
    await makeVisit(await makeCustomer(), techId, '14:00', '15:00', { scheduled_date: day(4) });
    const { json } = await move({ customerId, techId, stops }, stops[0], body(stops, day(4), '14:00'));
    expect(json).toMatchObject({ movedCount: 2, overlapWarnings: [expect.stringMatching(/^Overlaps another appointment on /)] });
  });

  test('a booked job interview in the new hour is still called a clash after the move', async () => {
    const customerId = await makeCustomer();
    const techId = await makeTech();
    const stops = [await makeVisit(customerId, techId, '14:00', '15:00'), await makeVisit(customerId, techId, '14:00', '15:00', { service_type: 'Monthly Lawn Care' })];
    const [{ id }] = await db('job_applications').insert({
      status: 'interview', contact_snapshot: JSON.stringify({}), interview_at: parseETDateTime(`${day(4)}T14:00`), interview_end_at: parseETDateTime(`${day(4)}T14:30`),
    }).returning('id');
    try {
      const { json } = await move({ customerId, techId, stops }, stops[0], body(stops, day(4), '14:00'));
      expect(json).toMatchObject({ movedCount: 2, overlapWarnings: [expect.stringMatching(/^Overlaps another appointment on /)] });
    } finally { await db('job_applications').where({ id }).del(); }
  });

  test.each([['one-time visits', false], ['plan visits', true]])('a stop that cannot move takes the others back, their later visits too: %s', async (_name, plans) => {
    const f = await fixture();
    const later = plans ? await planFor(f, f.stops) : [];
    const rebooker = require('../services/rebooker');
    const real = rebooker.reschedule;
    jest.spyOn(rebooker, 'reschedule').mockImplementation(async (id, ...rest) => {
      if (id === f.stops[2].id) throw new Error('Cannot reschedule');
      return real.call(rebooker, id, ...rest);
    });
    const series = rebooker.rescheduleSeries;
    jest.spyOn(rebooker, 'rescheduleSeries').mockImplementation(async (id, ...rest) => {
      if (id === f.stops[2].id) throw new Error('a later visit cannot move');
      return series.call(rebooker, id, ...rest);
    });
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')), 'stops_not_moved');
    expect((await slots(later)).map((slot) => slot.slice(0, 10))).toEqual(later.map(() => day(91)));
  });

  test('a stop its technician is finishing right now: nothing moves', async () => {
    const f = await fixture();
    beforeSave(() => db('service_completion_attempts').insert({ service_id: f.stops[1].id, idempotency_key: randomUUID(), status: 'pending' }));
    try { await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')), 'stop_completing'); } finally {
      await db('service_completion_attempts').where({ service_id: f.stops[1].id }).del();
    }
  });

  test('a stop someone else moved in the meantime: nothing moves, and it stays where they put it', async () => {
    const f = await fixture();
    beforeSave(() => db('scheduled_services').where({ id: f.stops[1].id }).update({ window_start: '16:00', window_end: '17:00' }));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
    expect(await slots(f.stops)).toEqual([`${today} 09:00`, `${today} 16:00`, `${today} 12:00`]);
  });

  // Another person's change just before the stops are saved: the day was read, its locks are not taken yet.
  const beforeSave = (change) => {
    const occupancy = require('../services/scheduling/occupancy');
    const real = occupancy.acquireOccupancyLocks;
    let done = false;
    jest.spyOn(occupancy, 'acquireOccupancyLocks').mockImplementation(async (...args) => {
      if (!done) { done = true; await change(); }
      return real(...args);
    });
  };
  // ... and just after it, before anybody is told.
  const afterSave = (f, change) => {
    const rebooker = require('../services/rebooker');
    for (const name of ['reschedule', 'rescheduleSeries']) {
      const real = rebooker[name];
      jest.spyOn(rebooker, name).mockImplementation(async (id, ...rest) => {
        const done = await real.call(rebooker, id, ...rest);
        return id === f.stops[0].id ? { ...done, postCommit: async () => { await done.postCommit(); await change(); } } : done;
      });
    }
  };
  // Both or neither (owner 2026-12-30): every stop is where it was, nobody was texted and the sheet hears why.
  const nothingMoved = async (f, { status, json }, error = 'stops_changed') => {
    expect({ status, error: json.error }).toEqual({ status: 409, error });
    const rows = await db('scheduled_services').whereIn('id', f.stops.map((v) => v.id)).select('scheduled_date');
    expect(rows.map((row) => dateOnlyString(row.scheduled_date))).toEqual(f.stops.map(() => today));
    expect(await db('reschedule_log').where({ customer_id: f.customerId })).toEqual([]);
    expect(await db('series_moves').where({ customer_id: f.customerId, status: 'committed' })).toEqual([]);
    expect(texts()).toEqual([]);
  };

  test.each([['one-time visits', false], ['plan visits', true]])('a stop its technician starts in the meantime stays under way, and nothing moves: %s', async (_name, plans) => {
    const f = await fixture();
    if (plans) await planFor(f, f.stops);
    beforeSave(() => db('scheduled_services').where({ id: f.stops[1].id }).update({ status: 'en_route', track_state: 'en_route' }));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
    expect(await db('scheduled_services').where({ id: f.stops[1].id }).first('status', 'track_state')).toEqual({ status: 'en_route', track_state: 'en_route' });
  });

  test.each([['a one-time visit', false], ['a plan visit', true]])('%s at half past would start off the hour: refused, and the sheet says it does not fit', async (_name, plans) => {
    const f = await fixture({ third: { window_start: '11:30', window_end: '12:30' } });
    if (plans) await planFor(f, f.stops);
    const { json } = await dispatch.quickMoveReply('options', { serviceId: f.stops[0].id, actorTechnicianId: f.techId });
    expect(json.days.length).toBeGreaterThan(0);
    expect(json.days.map((time) => time.customerDay)).toEqual(json.days.map(() => ({ fits: false })));
    expect((await move(f, f.stops[0], body(f.stops, day(4), '09:00'))).json.error).toBe('stops_do_not_fit');
    expect(await slots(f.stops)).toEqual([`${today} 09:00`, `${today} 10:00`, `${today} 11:30`]);
  });

  async function payerVisit(f, date) {
    const [{ id }] = await db('payers').insert({ display_name: 'Synthetic payer' }).returning('id');
    made.payers.push(id);
    return makeVisit(f.customerId, f.techId, '16:00', '17:00', { scheduled_date: date, payer_id: id });
  }
  const checked = (f, date, start, tapped = f.stops[0]) => require('../services/rain-out').checkTarget({
    serviceId: tapped.id, caller: { isAdmin: true, technicianId: null }, target: { date, window: { start, end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00` } },
  });

  test('the sheet does not offer what the move would refuse: an hour already past, or the hour they are at', async () => {
    const f = await fixture();
    // The last stop at 9:00 would put the first one at 6:00. It is 7:30 now.
    expect((await checked(f, today, '09:00', f.stops[2])).customerDay).toEqual({ fits: false });
    expect((await move(f, f.stops[2], body(f.stops, today, '09:00'))).json.error).toBe('stops_do_not_fit');
    expect((await checked(f, today, '09:00')).customerDay).toEqual({ fits: false });
    expect((await move(f, f.stops[0], body(f.stops, today, '09:00'))).json.error).toBe('stops_do_not_move');
    expect((await checked(f, today, '10:00')).customerDay.fits).toBe(true);
  });

  test.each([['one-time visits', false], ['plan visits', true]])('a stop made longer in the meantime keeps its new length, and nothing moves: %s', async (_name, plans) => {
    const f = await fixture();
    if (plans) await planFor(f, f.stops);
    beforeSave(() => db('scheduled_services').where({ id: f.stops[1].id }).update({ window_end: '12:00' }));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
    const now = await db('scheduled_services').where({ id: f.stops[1].id }).first();
    expect([dateOnlyString(now.scheduled_date), now.window_start, now.window_end]).toEqual([today, '10:00:00', '12:00:00']);
  });

  test('a stop made longer after the sheet was opened: nothing moves', async () => {
    const f = await fixture();
    await db('scheduled_services').where({ id: f.stops[1].id }).update({ window_end: '12:00' });
    expect((await move(f, f.stops[0], body(f.stops, day(4), '09:00'))).json.error).toBe('stops_changed');
    expect(texts()).toEqual([]);
  });

  test.each([['every stop may wait for the day before', false, /We'll text your arrival window the day before/], ['the customer picked one stop\'s hour online', true, /first arrival 9:00 AM/]])('the hour in the text: %s', async (_name, picked, words) => {
    process.env.GATE_DAY_ONLY_PROMISE = 'true';
    try {
      const f = await fixture();
      await db('appointment_reminders').insert(f.stops.map((stop, i) => ({
        scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: parseETDateTime(`${today}T${String(stop.window_start).slice(0, 5)}`), service_type: stop.service_type,
        source: picked && i === 2 ? 'booking_new' : 'admin_manual', confirmation_sent: true,
      })));
      await move(f, f.stops[0], body(f.stops, day(5), '09:00'));
      expect(texts()).toHaveLength(1);
      expect(texts()[0].body).toMatch(words);
      expect(texts()[0].metadata.digest_members.map((m) => m.promise_level || 'hour')).toEqual(f.stops.map(() => (picked ? 'hour' : 'day')));
    } finally { delete process.env.GATE_DAY_ONLY_PROMISE; }
  });

  test('a visit someone else pays for on the new day: its page may not list the day, so each stop sends its own text', async () => {
    const f = await fixture();
    await payerVisit(f, day(4));
    expect((await checked(f, day(4), '09:00')).customerDay.oneText).toBe(false);
    expect((await checked(f, day(5), '09:00')).customerDay.oneText).toBe(true);
    await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(texts().map((t) => t.appointmentId)).toEqual(f.stops.map((v) => v.id));
    expect(texts().some((t) => /services|first arrival/.test(t.body))).toBe(false);
  });

  test('such a visit booked before the text: each stop sends its own, the note goes with the tapped one', async () => {
    const f = await fixture();
    afterSave(f, () => payerVisit(f, day(4)));
    const { json } = await move(f, f.stops[1], body(f.stops, day(4), '10:00', { customerNote: 'Gate open please' }));
    expect(json).toMatchObject({ movedCount: 3 });
    expect(texts().map((t) => t.appointmentId)).toEqual(f.stops.map((v) => v.id));
    expect(texts().map((t) => /Gate open please/.test(t.body))).toEqual([false, true, false]);
  });

  const noteOf = (n) => 'Please keep the side gate open for us today and thanks a lot '.repeat(6).slice(0, n).trim();
  // The longest note the sheet lets staff add to the one text about three stops.
  async function longestNote(f, target) {
    const RainOut = require('../services/rain-out');
    const fits = async (n) => (await RainOut.previewMovedSms({ serviceId: f.stops[0].id, reasonCode: 'weather_rain', customMessage: noteOf(n), target, stops: 3 })).withinCap;
    let longest = 200;
    while (longest > 1 && !(await fits(longest))) longest -= 1;
    return longest;
  }

  test.each([['with the link to change it', 4, '10:00'], ['too soon to change it online', 1, '07:00']])('the longest note the move accepts still fits two segments, and the counter on the sheet agrees: %s', async (_name, days, start) => {
    const { countSegments } = require('../services/messaging/segment-counter');
    const f = await fixture();
    const longest = await longestNote(f, { date: day(days), window: { start, end: '11:00' } });
    expect(longest).toBeGreaterThan(20);
    expect(longest).toBeLessThan(200);
    expect((await move(f, f.stops[0], body(f.stops, day(days), start, { customerNote: noteOf(longest + 12) }))).json.error).toBe('note_too_many_segments');
    expect(texts()).toEqual([]);
    await move(f, f.stops[0], body(f.stops, day(days), start, { customerNote: noteOf(longest - 8) }));
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toContain(noteOf(longest - 8));
    expect(countSegments(texts()[0].body).segmentCount).toBeLessThanOrEqual(2);
  });

  test('a stop moved again before the run ends still gets its reminder: the text named the earlier time', async () => {
    const f = await fixture();
    const at = (date, time) => parseETDateTime(`${date}T${time}`);
    await db('appointment_reminders').insert(f.stops.map((stop) => ({
      scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: at(today, String(stop.window_start).slice(0, 5)), service_type: stop.service_type, source: 'test', confirmation_sent: true,
    })));
    sendCustomerMessage.mockImplementation(async () => {
      await db('scheduled_services').where({ id: f.stops[0].id }).update({ scheduled_date: day(1), window_start: '06:30', window_end: '07:30' });
      await db('appointment_reminders').where({ scheduled_service_id: f.stops[0].id }).update({ appointment_time: at(day(1), '06:30') });
      return { sent: true, providerMessageId: `SM${randomUUID().replace(/-/g, '')}`, auditLogId: randomUUID() };
    });
    await move(f, f.stops[0], body(f.stops, day(1), '07:00'));
    const rows = await db('appointment_reminders').where({ customer_id: f.customerId });
    const timeOf = (stop) => new Date(rows.find((row) => row.scheduled_service_id === stop.id).appointment_time).getTime();
    expect(f.stops.map(timeOf)).toEqual([at(day(1), '06:30'), at(day(1), '08:00'), at(day(1), '10:00')].map((d) => d.getTime()));
    expect(rows.find((row) => row.scheduled_service_id === f.stops[0].id).reminder_24h_sent).toBe(false);
  });

  test('two technicians that day: each stop is judged on its own technician\'s route', async () => {
    process.env.GATE_MULTI_TECH_CONFIRM = 'true';
    try {
      const f = await fixture();
      const second = await makeTech();
      await db('scheduled_services').where({ id: f.stops[2].id }).update({ technician_id: second });
      const other = await makeCustomer();
      await makeVisit(other, second, '12:00', '13:00', { scheduled_date: day(4) });
      await makeVisit(other, second, '10:00', '11:00', { scheduled_date: day(4) });
      const { customerDay } = await checked(f, day(4), '09:00');
      expect(customerDay.conflicts.map((c) => c.windowStart)).toEqual(['12:00']);
    } finally { delete process.env.GATE_MULTI_TECH_CONFIRM; }
  });

  test.each([['job'], ['customer']])('nothing in the request can put a link or words into the text: scope %s', async (scope) => {
    const f = await fixture();
    const asked = body(f.stops, day(4), '09:00', { scope });
    Object.assign(asked.target.window, { dayLink: 'https://elsewhere.example/x', firstArrival: true, dayText: { link: 'https://elsewhere.example/y' } });
    Object.assign(asked.target, { dayText: { link: 'https://elsewhere.example/z' } });
    await move(f, f.stops[0], asked);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).not.toMatch(/elsewhere/);
    expect(/first arrival/.test(texts()[0].body)).toBe(scope === 'customer');
  });

  test.each([['one-time visits', false], ['plan visits', true]])('a stop that went to another account in the meantime: nothing moves: %s', async (_name, plans) => {
    const f = await fixture();
    if (plans) await planFor(f, f.stops);
    const other = await makeCustomer();
    beforeSave(() => db('scheduled_services').where({ id: f.stops[1].id }).update({ customer_id: other }));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
  });

  test('a stop that went to another account after it moved is not in the text, and the sheet hears it was not told', async () => {
    const f = await fixture();
    const other = await makeCustomer();
    afterSave(f, () => db('scheduled_services').where({ id: f.stops[0].id }).update({ customer_id: other }));
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(json.results.map((r) => [r.ok, r.smsSent])).toEqual([[true, false], [true, true], [true, true]]);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatchObject({ appointmentId: f.stops[1].id, body: expect.stringMatching(/2 services/) });
  });

  test('no link to the day in the text: each stop sends its own', async () => {
    const own = (f) => {
      expect(texts().map((t) => t.appointmentId)).toEqual(f.stops.map((v) => v.id));
      expect(texts().some((t) => /services|first arrival/.test(t.body))).toBe(false);
    };
    const older = await fixture();
    process.env.GATE_RAINOUT_MOVE_BANNER = 'false';
    expect((await checked(older, day(4), '09:00')).customerDay.oneText).toBe(false);
    await move(older, older.stops[0], body(older.stops, day(4), '09:00'));
    own(older);
    process.env.GATE_RAINOUT_MOVE_BANNER = 'true';
    sendCustomerMessage.mockClear();
    const linkless = await fixture();
    jest.spyOn(require('../services/appointment-link'), 'buildAppointmentLink').mockResolvedValue({ url: null, line: '' });
    await move(linkless, linkless.stops[0], body(linkless.stops, day(4), '09:00'));
    own(linkless);
  });

  test('the tapped stop was moved again before the text: its note does not go out with another stop', async () => {
    const f = await fixture();
    afterSave(f, () => db('scheduled_services').where({ id: f.stops[1].id }).update({ window_start: '16:00', window_end: '17:00' }));
    await move(f, f.stops[1], body(f.stops, day(4), '10:00', { customerNote: 'Gate open please' }));
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatchObject({ appointmentId: f.stops[0].id, body: expect.not.stringMatching(/Gate open please/) });
  });

  test('a later plan visit that lands on one that stayed is still called a clash', async () => {
    const landed = await fixture();
    const [first] = await planFor(landed, landed.stops);
    await move(landed, landed.stops[0], body(landed.stops, day(4), '09:00'));
    const [slot] = await slots([first]);
    // Off the calendar again: only the date was wanted.
    await db('scheduled_services').where({ customer_id: landed.customerId }).update({ status: 'cancelled' });
    const f = await fixture();
    await planFor(f, f.stops);
    const { recurring_parent_id: root } = await db('scheduled_services').where({ id: f.stops[1].id }).first();
    const stayed = await makeVisit(f.customerId, f.techId, '09:00', '10:00', { scheduled_date: slot.slice(0, 10), recurring_parent_id: root, is_recurring: true, recurring_pattern: 'quarterly', status: 'on_site' });
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(await slots([stayed])).toEqual([slot]);
    const { slotOverlapWarning } = require('../services/scheduling/window-rules');
    expect(json.overlapWarnings).toEqual([slotOverlapWarning(slot.slice(0, 10))]);
  });

  test('a stop that goes to another account while the day is being read is never moved', async () => {
    const f = await fixture();
    const other = await makeCustomer();
    const visits = require('../services/day-visits');
    const real = visits.loadDayVisits;
    jest.spyOn(visits, 'loadDayVisits').mockImplementation(async (...args) => {
      const found = await real(...args);
      await db('scheduled_services').where({ id: f.stops[1].id }).update({ customer_id: other });
      return found;
    });
    expect((await move(f, f.stops[0], body(f.stops, day(4), '09:00'))).json.error).toBe('stops_changed');
    expect(await slots(f.stops)).toEqual([`${today} 09:00`, `${today} 10:00`, `${today} 12:00`]);
  });

  test.each([['one-time visits', false], ['plan visits', true]])('a stop that must be reviewed by the office first, since the sheet was opened: nothing moves: %s', async (_name, plans) => {
    const f = await fixture();
    if (plans) await planFor(f, f.stops);
    beforeSave(() => db('scheduled_services').where({ id: f.stops[1].id }).update({ source_action: 'voice_agent', customer_confirmed: false }));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
  });

  test('the whole day went to another account after the sheet was opened (a customer merge): nothing moves', async () => {
    const f = await fixture();
    const asked = body(f.stops, day(4), '09:00', { customerNote: 'Gate open please' });
    await db('scheduled_services').whereIn('id', f.stops.map((v) => v.id)).update({ customer_id: await makeCustomer() });
    expect((await move(f, f.stops[0], asked)).json.error).toBe('stops_changed');
    expect(texts()).toEqual([]);
  });

  test('only the hours and minutes of a picked time go on to the move', () => {
    const [service, other] = [['a', '09:00', '10:00'], ['b', '10:00', '11:00']].map(([id, start, end]) => ({ id, scheduled_date: today, window_start: start, window_end: end }));
    const { landingsOf } = require('../services/customer-day-move');
    const landings = landingsOf({ service, stops: [service, other], target: { date: day(4), window: { start: '09:00:45', end: '10:00 oops', display: 'x' } } });
    expect([...landings.values()]).toEqual([{ start: '09:00', end: '10:00' }, { start: '10:00', end: '11:00' }]);
  });

  test.each([['service', { service_type: 'Termite Inspection' }], ['home', { service_address_line1: '9 Example Bend' }]])('a stop whose %s is edited after the sheet was opened, or just before the save: nothing moves', async (_name, change) => {
    const opened = await fixture();
    const asked = body(opened.stops, day(4), '09:00');
    await db('scheduled_services').where({ id: opened.stops[1].id }).update(change);
    expect((await move(opened, opened.stops[0], asked)).json.error).toBe('stops_changed');
    // The address the sheet named was the customer's own.
    const named = await fixture();
    const same = body(named.stops, day(4), '09:00');
    await db('customers').where({ id: named.customerId }).update({ address_line1: '7 Example Row' });
    expect((await move(named, named.stops[0], same)).json.error).toBe('stops_changed');
    const f = await fixture();
    beforeSave(() => db('scheduled_services').where({ id: f.stops[1].id }).update(change));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
  });

  test('the customer\'s own address changes just before the save: nothing moves', async () => {
    const f = await fixture();
    beforeSave(() => db('customers').where({ id: f.customerId }).update({ address_line1: '7 Example Row' }));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
  });

  test('a tapped stop the office has not reviewed yet moves on its own only', async () => {
    const f = await fixture();
    await db('scheduled_services').where({ id: f.stops[0].id }).update({ source_action: 'voice_agent', customer_confirmed: false });
    expect(await offered(f, f.stops[0])).toBeUndefined();
    expect((await move(f, f.stops[0], body(f.stops, day(4), '09:00'))).json.error).toBe('stops_changed');
  });

  test('the text goes out with the link that was checked, not a second one', async () => {
    const f = await fixture();
    const links = require('../services/appointment-link');
    const real = links.buildAppointmentLink;
    let asked = 0;
    jest.spyOn(links, 'buildAppointmentLink').mockImplementation(async (...args) => { asked += 1; return asked === 1 ? real(...args) : { url: null, line: '' }; });
    await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(texts()).toHaveLength(1);
    const code = texts()[0].body.match(/Change time: (\S+)/)[1].split('/').pop();
    expect((await db('short_codes').where({ code }).first()).target_url).toContain('?day=');
  });

  test('the stops cannot be read again after they moved: no text, and the sheet still hears what moved', async () => {
    const f = await fixture();
    let failing = false;
    afterSave(f, () => { failing = true; });
    const visits = require('../services/day-visits');
    const real = visits.loadDayVisits;
    jest.spyOn(visits, 'loadDayVisits').mockImplementation((...args) => (failing && args[2] === day(4) ? Promise.reject(new Error('read failed')) : real(...args)));
    const { status, json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(status).toBe(200);
    expect(json).toMatchObject({ movedCount: 3 });
    expect(json.results.map((r) => r.smsSent)).toEqual([false, false, false]);
    expect(texts()).toEqual([]);
  });

  // The sender asks this as the text leaves (send-customer-message.js preSendCheck).
  const senderAsks = (change) => sendCustomerMessage.mockImplementation(async (message) => {
    await change();
    const verdict = await message.preSendCheck({ channel: 'sms' });
    return verdict.ok ? { sent: true, providerMessageId: `SM${randomUUID().replace(/-/g, '')}`, auditLogId: randomUUID() } : { sent: false, blocked: true, code: verdict.code };
  });

  test('the customer\'s number or stops change as the text leaves: it is held, and the sheet says nobody was texted', async () => {
    const same = await fixture();
    senderAsks(() => {});
    expect((await move(same, same.stops[0], body(same.stops, day(4), '09:00'))).json.results.map((r) => r.smsSent)).toEqual([true, true, true]);
    const other = await makeCustomer();
    for (const change of [
      (f) => db('customers').where({ id: f.customerId }).update({ phone: testPhone() }),
      (f) => db('scheduled_services').where({ id: f.stops[2].id }).update({ customer_id: other }),
      // Its page may not list the day any more: a service contact, or a visit someone else pays for.
      (f) => db('customers').where({ id: f.customerId }).update({ service_contact_name: 'Contact Fixture', service_contact_phone: testPhone() }),
      (f) => payerVisit(f, day(4)),
    ]) {
      const f = await fixture();
      senderAsks(() => change(f));
      const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
      expect(json.results.map((r) => [r.ok, r.smsSent, r.smsReason])).toEqual(Array(3).fill([true, false, 'CUSTOMER_CHANGED']));
    }
  });

  test.each([['one-time visits', false], ['plan visits', true]])('a stop the office unlinks in the meantime: nothing moves: %s', async (_name, plans) => {
    const f = await fixture();
    if (plans) await planFor(f, f.stops);
    beforeSave(() => db('linked_day_choices').insert({ scheduled_service_id: f.stops[1].id, service_date: today, linked: false, unlinked: true }));
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
    expect(await db('linked_day_choices').where({ scheduled_service_id: f.stops[1].id }).first()).toMatchObject({ linked: false });
  });

  test('the note no longer fits the text of the stops that moved: the sheet hears it did not go out', async () => {
    const f = await fixture();
    const links = require('../services/appointment-link');
    const real = links.buildAppointmentLink;
    let asked = 0;
    const note = noteOf(await longestNote(f, { date: day(4), window: { start: '09:00', end: '10:00' } }) - 8);
    jest.spyOn(links, 'buildAppointmentLink').mockImplementation(async (...args) => { asked += 1; return asked === 1 ? real(...args) : { url: null, line: '' }; });
    // It fits the one text ("3 services"). The link is gone by the time that is sent, and the stop's own long name leaves no room.
    f.stops[0].service_type = 'Quarterly Pest Control '.repeat(4).trim();
    await db('scheduled_services').where({ id: f.stops[0].id }).update({ service_type: f.stops[0].service_type });
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00', { customerNote: note }));
    expect(texts().some((t) => t.body.includes(note))).toBe(false);
    expect(texts()).toHaveLength(3);
    expect(json.noteLeftOut).toBe(true);
    const kept = await fixture();
    jest.restoreAllMocks();
    sendCustomerMessage.mockClear();
    const whole = await move(kept, kept.stops[0], body(kept.stops, day(4), '09:00', { customerNote: note }));
    expect(texts()[0].body).toContain(note);
    expect(whole.json.noteLeftOut).toBeUndefined();
  });

  test.each([['14:00', '25:00'], ['14:00', '14:99'], ['13:60', '15:00'], ['14:00', '13:00']])('a picked time that is no real hour (%s to %s) is refused before anything moves', async (start, end) => {
    const f = await fixture();
    const { json } = await move(f, f.stops[2], body(f.stops, day(4), '14:00', { target: { date: day(4), window: { start, end } } }));
    expect(json.error).toBe('stops_do_not_fit');
    expect(await slots(f.stops)).toEqual([`${today} 09:00`, `${today} 10:00`, `${today} 12:00`]);
  });

  test('the sheet is told which stops take their later visits along', async () => {
    const f = await fixture();
    await planFor(f, [f.stops[1]]);
    const plans = async (date) => (await checked(f, date, '14:00')).customerDay.stops.map((stop) => stop.movesPlan);
    expect(await plans(day(4))).toEqual([false, true, false]);
    expect(await plans(today)).toEqual([false, false, false]);
  });

  test('a stop that joins a plan after the sheet was opened, or while the stops move, does not take the plan along', async () => {
    const opened = await fixture();
    const asked = body(opened.stops, day(4), '09:00');
    const [later] = await planFor(opened, [opened.stops[1]]);
    expect((await move(opened, opened.stops[0], asked)).json.error).toBe('stops_changed');
    expect((await slots([later]))[0]).toMatch(day(91));
    // Only its cadence changes: the same plan, and a move that now decides otherwise about its later visits.
    const paced = await fixture();
    await planFor(paced, [paced.stops[1]]);
    const before = body(paced.stops, day(4), '09:00');
    await db('scheduled_services').where({ id: paced.stops[1].id }).update({ recurring_pattern: 'lawn_rounds_9' });
    expect((await move(paced, paced.stops[0], before)).json.error).toBe('stops_changed');
    const f = await fixture();
    let joined;
    beforeSave(async () => { [joined] = await planFor(f, [f.stops[1]]); });
    await nothingMoved(f, await move(f, f.stops[0], body(f.stops, day(4), '09:00')));
    expect(await slots([f.stops[1], joined])).toEqual([`${today} 10:00`, `${day(91)} 10:00`]);
  });

  test('not on offer when a stop that stays belongs to the plan of one that moves', async () => {
    const f = await fixture();
    await planFor(f, [f.stops[0]]);
    const stays = await makeVisit(f.customerId, f.techId, '15:00', '16:00', {
      is_recurring: true, recurring_ongoing: true, recurring_pattern: 'quarterly', recurring_parent_id: f.stops[0].recurring_parent_id,
    });
    await db('linked_day_choices').insert({ scheduled_service_id: stays.id, service_date: today, linked: false });
    expect(await offered(f, f.stops[0])).toBeUndefined();
    expect((await move(f, f.stops[0], body(f.stops, day(4), '09:00'))).json.error).toBe('stops_changed');
    expect((await slots([stays]))[0]).toBe(`${today} 15:00`);
  });

  test.each([['cancelled', { status: 'cancelled' }], ['moved to another hour', { window_start: '15:00', window_end: '16:00' }]])('a stop %s after it moved is not in the text; when that happens as it leaves, the text is held', async (_name, change) => {
    const f = await fixture();
    const apply = (stops) => db('scheduled_services').where({ id: stops[0].id }).update(change);
    afterSave(f, () => apply(f.stops));
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatchObject({ appointmentId: f.stops[1].id, body: expect.stringMatching(/2 services/) });
    expect(json.results.map((r) => r.smsSent)).toEqual([false, true, true]);
    const late = await fixture();
    senderAsks(() => apply([late.stops[2]]));
    expect((await move(late, late.stops[0], body(late.stops, day(4), '09:00'))).json.results.map((r) => r.smsSent)).toEqual([false, false, false]);
  });

  test('nothing moved: no text', async () => {
    const f = await fixture();
    jest.spyOn(require('../services/rebooker'), 'reschedule').mockRejectedValue(new Error('Cannot reschedule'));
    expect((await move(f, f.stops[0], body(f.stops, day(4), '09:00'))).status).toBe(409);
    expect(texts()).toEqual([]);
  });

  test('a text that did not go out is said so on every stop, and staff who chose no text send none', async () => {
    const f = await fixture();
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: 'OPTED_OUT' });
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(json.results.map((r) => [r.smsSent, r.smsReason])).toEqual(Array(3).fill([false, 'OPTED_OUT']));
    const quiet = await fixture();
    sendCustomerMessage.mockClear();
    await move(quiet, quiet.stops[0], body(quiet.stops, day(5), '09:00', { notifyCustomer: false }));
    expect(await slots(quiet.stops)).toEqual([`${day(5)} 09:00`, `${day(5)} 10:00`, `${day(5)} 12:00`]);
    expect(texts()).toEqual([]);
  });

  test('a contact on the account: the stops move, and each sends its own text as today, naming no other home', async () => {
    const f = await fixture({ customer: { service_contact_name: 'Casey Tenant', service_contact_phone: testPhone(), service_contact_role: 'tenant' } });
    expect((await checked(f, day(4), '09:00')).customerDay.oneText).toBe(false);
    const { json } = await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(texts().map((t) => t.appointmentId)).toEqual(f.stops.map((v) => v.id));
    expect(texts().some((t) => /services|first arrival|appointment\//.test(t.body))).toBe(false);
  });

  test('a job the office unlinked stays; the links the office made follow the day, on one invoice', async () => {
    const f = await fixture({ third: { window_start: '15:00', window_end: '16:00' } });
    const left = await makeVisit(f.customerId, f.techId, '16:00', '17:00');
    const chosenAt = new Date();
    const choose = (row, linked) => db('linked_day_choices').insert({ scheduled_service_id: row.id, service_date: today, linked, unlinked: !linked, chosen_by: f.techId, chosen_at: chosenAt });
    for (const stop of f.stops) await choose(stop, true);
    await choose(left, false);
    expect((await offered(f, f.stops[0])).stops.map((s) => s.id)).toEqual(f.stops.map((v) => v.id));
    expect((await offered(f, f.stops[0])).staying).toBe(1);
    expect(await offered(f, left)).toBeUndefined();
    await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect(await slots([left])).toEqual([`${today} 16:00`]);
    // The third job is hours after the second: only the office's own Link keeps it on the invoice.
    const [found] = await require('../services/linked-day-jobs').loadDays(db, [day(4)], f.customerId);
    expect(found.linked).toEqual(new Set(f.stops.map((v) => v.id)));
  });

  test('a job the office unlinked stays also when it bills on its own', async () => {
    const f = await fixture();
    const left = await payerVisit(f, today);
    await db('linked_day_choices').insert({ scheduled_service_id: left.id, service_date: today, linked: false, unlinked: true });
    const [found] = await require('../services/linked-day-jobs').loadDays(db, [today], f.customerId);
    expect(found.jobs.find((job) => job.id === left.id)).toMatchObject({ choice: false, billsAlone: expect.any(String) });
    expect((await offered(f, f.stops[0])).stops.map((s) => s.id)).toEqual(f.stops.map((v) => v.id));
  });

  test('a job left off the invoice, but not unlinked, moves with the day', async () => {
    const f = await fixture();
    await db('linked_day_choices').insert({ scheduled_service_id: f.stops[1].id, service_date: today, linked: false });
    expect((await offered(f, f.stops[0])).stops.map((s) => s.id)).toEqual(f.stops.map((v) => v.id));
    await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    expect((await slots(f.stops)).every((slot) => slot.startsWith(day(4)))).toBe(true);
  });

  test('only some stops moved: those are still linked on the new day, and so are the ones that stayed', async () => {
    const f = await fixture({ third: { window_start: '15:00', window_end: '16:00' } });
    const fourth = await makeVisit(f.customerId, f.techId, '18:00', '19:00');
    const [chosenAt, group] = [new Date(), require('node:crypto').randomUUID()];
    await db('linked_day_choices').insert([...f.stops, fourth].map((v) => ({ scheduled_service_id: v.id, service_date: today, linked: true, visit_group: group, chosen_by: f.techId, chosen_at: chosenAt })));
    const linkedOn = async (date) => (await require('../services/linked-day-jobs').loadDays(db, [date], f.customerId))[0];
    await db('scheduled_services').whereIn('id', [f.stops[0].id, f.stops[2].id]).update({ scheduled_date: day(4) });
    for (const [date, stops] of [[day(4), [f.stops[0], f.stops[2]]], [today, [f.stops[1], fourth]]]) {
      const ids = new Set(stops.map((v) => v.id));
      expect(await linkedOn(date)).toMatchObject({ linked: ids, visits: [ids] });
    }
  });

  test('the tapped stop moved while the day was being read: the new times count from where it is now', () => {
    const { landingsOf } = require('../services/customer-day-move');
    const at = (id, start, end) => ({ id, scheduled_date: today, window_start: start, window_end: end });
    const landings = landingsOf({ service: at('a', '10:00', '11:00'), stops: [at('a', '09:00', '10:00'), at('b', '11:00', '12:00')], target: { date: day(4), window: { start: '14:00', end: '15:00' } } });
    expect([...landings.values()].map((l) => l.start)).toEqual(['14:00', '16:00']);
  });

  test.each([['rain_out_moved_day_v2', '{link_clause}'], ['rain_out_moved_day_v2', '{service_type}'], ['rain_out_moved_v4', '{service_type}']])('%s was edited to leave %s out: each stop sends its own text', async (key, part) => {
    const f = await fixture();
    const row = () => db('sms_templates').where({ template_key: key });
    const { body: before } = await row().first('body');
    await row().update({ body: before.replace(part, 'visit') });
    try {
      expect((await checked(f, day(4), '09:00')).customerDay.oneText).toBeFalsy();
      await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
      expect(texts()).toHaveLength(3);
    } finally { await row().update({ body: before }); }
  });

  test('the 72-hour and 24-hour reminders follow the new day, for every stop', async () => {
    const f = await fixture();
    for (const stop of f.stops) {
      await db('appointment_reminders').insert({
        scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: parseETDateTime(`${today}T${String(stop.window_start).slice(0, 5)}`),
        service_type: stop.service_type, source: 'test', confirmation_sent: true, reminder_72h_sent: true, reminder_24h_sent: true,
      });
    }
    const rows = async () => (await db('appointment_reminders').where({ customer_id: f.customerId }).orderBy('appointment_time'))
      .map((r) => [new Date(r.appointment_time).getTime(), r.reminder_72h_sent, r.reminder_24h_sent]);
    const at = (date, time) => parseETDateTime(`${date}T${time}`).getTime();
    // Five days out: both reminders are owed again, at the new hours.
    await move(f, f.stops[0], body(f.stops, day(5), '09:00'));
    expect(await rows()).toEqual([[at(day(5), '09:00'), false, false], [at(day(5), '10:00'), false, false], [at(day(5), '12:00'), false, false]]);
  });

  test('moved to tomorrow: the one text stands for every stop\'s 24-hour reminder, and a failed text for none', async () => {
    const flags = async (f) => (await db('appointment_reminders').where({ customer_id: f.customerId }).orderBy('appointment_time')).map((r) => r.reminder_24h_sent);
    const remind = (f) => db('appointment_reminders').insert(f.stops.map((stop) => ({
      scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: parseETDateTime(`${today}T09:00`), service_type: stop.service_type, source: 'test', confirmation_sent: true,
    })));
    const told = await fixture();
    await remind(told);
    await move(told, told.stops[0], body(told.stops, day(1), '07:00'));
    // Too soon to change online: the reply line, and the page with every stop's hour all the same.
    const [, code] = texts()[0].body.match(/3 services .*first arrival .*Need another time\? Reply here\. Everything about your visit: \S+\/(\S+)$/);
    expect((await db('short_codes').where({ code }).first()).target_url).toContain(`/appointment/${told.stops[0].reschedule_token}?day=`);
    expect(texts()[0].metadata.digest_members.every((m) => m.rendered_slot_ms)).toBe(true);
    expect((await flags(told))[0]).toBe(true);
    const untold = await fixture();
    await remind(untold);
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: 'OPTED_OUT' });
    await move(untold, untold.stops[0], body(untold.stops, day(1), '07:00'));
    expect(await flags(untold)).toEqual([false, false, false]);
  });

  test.each([['undelivered', false], ['failed', false], ['delivered', true]])('the moved text comes back %s: are the stops\' reminders still closed?', async (status, stillClosed) => {
    jest.setSystemTime(parseETDateTime(`${today}T13:00`));
    const f = await fixture();
    const at = new Date();
    await move(f, f.stops[0], body(f.stops, day(1), '09:00'));
    await logged(f, texts()[0], at);
    const { provider_message_id: sid } = await db('messaging_audit_log').where({ customer_id: f.customerId }).first('provider_message_id');
    await db('sms_log').insert({ direction: 'outbound', from_phone: 'x', to_phone: 'x', twilio_sid: sid, status });
    await db('appointment_reminders').insert(f.stops.map((stop, i) => ({
      scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: parseETDateTime(`${day(1)}T${['09:00', '10:00', '12:00'][i]}`),
      service_type: stop.service_type, source: 'test', confirmation_sent: true, reminder_24h_sent: true, reminder_24h_sent_at: at,
    })));
    const { reopenLostDays } = require('../services/reminder-day');
    const closed = () => db('appointment_reminders').where({ customer_id: f.customerId }).pluck('reminder_24h_sent');
    await reopenLostDays(new Date(at.getTime() + 15 * 60000));
    expect(await closed()).toEqual([stillClosed, stillClosed, stillClosed]);
    // Their own reminder goes out an hour later: the next pass leaves it alone.
    await db('appointment_reminders').where({ customer_id: f.customerId }).update({ reminder_24h_sent: true, reminder_24h_sent_at: new Date(at.getTime() + 60 * 60000) });
    await reopenLostDays(new Date(at.getTime() + 75 * 60000));
    expect(await closed()).toEqual([true, true, true]);
  });

  test('the first stop goes to another account after the text: the others get their reminder back', async () => {
    jest.setSystemTime(parseETDateTime(`${today}T13:00`));
    const f = await fixture();
    const at = new Date();
    await move(f, f.stops[0], body(f.stops, day(1), '09:00'));
    await logged(f, texts()[0], at);
    await db('appointment_reminders').insert(f.stops.slice(1).map((stop, i) => ({
      scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: parseETDateTime(`${day(1)}T${['10:00', '12:00'][i]}`),
      service_type: stop.service_type, source: 'test', confirmation_sent: true, reminder_24h_sent: true, reminder_24h_sent_at: at,
    })));
    await db('scheduled_services').where({ id: f.stops[0].id }).update({ customer_id: await makeCustomer() });
    await require('../services/reminder-day').reopenLostDays(new Date(at.getTime() + 15 * 60000));
    expect(await db('appointment_reminders').where({ customer_id: f.customerId }).pluck('reminder_24h_sent')).toEqual([false, false]);
  });

  test('the sender could not save its record of the text: only the first stop\'s reminder is closed', async () => {
    jest.setSystemTime(parseETDateTime(`${today}T13:00`));
    const f = await fixture();
    for (const stop of f.stops) {
      await db('appointment_reminders').insert({
        scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: parseETDateTime(`${today}T${String(stop.window_start).slice(0, 5)}`),
        service_type: stop.service_type, source: 'test', confirmation_sent: true,
      });
    }
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: `SM${randomUUID().replace(/-/g, '')}`, auditLogId: null });
    const { json } = await move(f, f.stops[0], body(f.stops, day(1), '09:00'));
    expect(json.results.map((r) => r.smsSent)).toEqual([true, true, true]);
    const rows = await db('appointment_reminders').where({ customer_id: f.customerId }).orderBy('appointment_time');
    expect(rows.map((r) => r.reminder_24h_sent)).toEqual([true, false, false]);
  });

  // The sender's own record of a text that went out.
  const logged = (f, text, at = new Date()) => db('messaging_audit_log').insert({
    to_hash: 'x', to_last4: '0000', customer_id: f.customerId, appointment_id: text.appointmentId, audience: 'customer', purpose: 'appointment', channel: 'sms',
    identity_trust_level: 'phone_matches_customer', body_hash: 'x', provider: 'twilio', provider_message_id: `SM${randomUUID().replace(/-/g, '')}`,
    sent_at: at, metadata: JSON.stringify(text.metadata),
  });

  test.each([['24-hour', 1, 'reminder_24h_sent'], ['72-hour', 2, 'reminder_72h_sent']])('the first stop leaves the day after the text: the others get their %s reminder back, once', async (_name, days, flag) => {
    jest.setSystemTime(parseETDateTime(`${today}T13:00`));
    const f = await fixture();
    const reminder = (stop) => db('appointment_reminders').where({ scheduled_service_id: stop.id });
    for (const stop of f.stops) {
      await db('appointment_reminders').insert({
        scheduled_service_id: stop.id, customer_id: f.customerId, appointment_time: parseETDateTime(`${today}T${String(stop.window_start).slice(0, 5)}`),
        service_type: stop.service_type, source: 'test', confirmation_sent: true,
      });
    }
    await move(f, f.stops[0], body(f.stops, day(days), '09:00'));
    const sentAt = new Date();
    await logged(f, texts()[0], sentAt);
    const { reopenLostDays } = require('../services/reminder-day');
    const later = (minutes) => new Date(sentAt.getTime() + minutes * 60000);
    // The first stop's own reminder follows its own move (a database trigger).
    const closed = async () => Promise.all(f.stops.slice(1).map(async (stop) => (await reminder(stop).first())[flag]));
    await reopenLostDays(later(15));
    expect(await closed()).toEqual([true, true]);
    await db('scheduled_services').where({ id: f.stops[0].id }).update({ scheduled_date: day(6) });
    await reopenLostDays(later(2));
    expect(await closed()).toEqual([true, true]);
    // A reminder that belongs to another visit's row, or to a visit with no hour yet, is never opened.
    for (const mark of ['suppressed_by_sibling', 'windows_preclosed']) {
      await reminder(f.stops[2]).update({ [mark]: true });
      await reminder(f.stops[1]).update({ [mark]: true });
      await reopenLostDays(later(15));
      expect(await closed()).toEqual([true, true]);
      await reminder(f.stops[2]).update({ [mark]: false });
      await reminder(f.stops[1]).update({ [mark]: false });
    }
    // The second stop was moved to the third one's hour right after, with a notice of its own.
    const [, second, third] = await Promise.all(f.stops.map((stop) => reminder(stop).first()));
    await reminder(f.stops[1]).update({ appointment_time: third.appointment_time });
    await reopenLostDays(later(15));
    expect(await closed()).toEqual([true, false]);
    await reminder(f.stops[1]).update({ appointment_time: second.appointment_time });
    await reopenLostDays(later(15));
    expect(await closed()).toEqual([false, false]);
    // Their own reminder goes out in that pass: the next one leaves it alone.
    for (const stop of f.stops.slice(1)) await reminder(stop).update({ [flag]: true, [`${flag}_at`]: later(15) });
    await reopenLostDays(later(30));
    expect(await closed()).toEqual([true, true]);
  });

  test('what each stop\'s customer was last told is the new time, so nobody is chased for the old one', async () => {
    const f = await fixture();
    await move(f, f.stops[0], body(f.stops, day(4), '09:00'));
    await logged(f, texts()[0]);
    const told = await require('../services/auto-dispatch/told-visits').resolvePromises(db, f.stops.map((v) => v.id), new Date(Date.now() + 1000));
    expect(f.stops.map((v) => new Date(told.get(v.id)?.start_at).getTime()))
      .toEqual(['09:00', '10:00', '12:00'].map((t) => parseETDateTime(`${day(4)}T${t}`).getTime()));
  });

  test('a stop under way or finished stays where it is', async () => {
    const f = await fixture();
    await db('scheduled_services').where({ id: f.stops[0].id }).update({ status: 'on_site', track_state: 'on_property' });
    expect((await offered(f, f.stops[1])).stops.map((s) => s.id)).toEqual([f.stops[1].id, f.stops[2].id]);
    await db('scheduled_services').where({ id: f.stops[1].id }).update({ status: 'completed' });
    expect(await offered(f, f.stops[2])).toBeUndefined();
  });

  test.each([
    ['one stop that day', async (f) => db('scheduled_services').whereIn('id', [f.stops[1].id, f.stops[2].id]).update({ status: 'cancelled' })],
    ['a stop with no time', async (f) => db('scheduled_services').where({ id: f.stops[2].id }).update({ window_start: null, window_end: null })],
    ['two stops of one plan', async (f) => db('scheduled_services').where({ id: f.stops[2].id }).update({ recurring_parent_id: f.stops[1].id })],
    ['the gate off', async () => { process.env.GATE_QUICKMOVE_CUSTOMER_DAY = '1'; }],
  ])('not on offer, and refused if asked: %s', async (_name, change) => {
    const f = await fixture();
    await change(f);
    expect(await offered(f, f.stops[0])).toBeUndefined();
    const was = await slots(f.stops);
    expect(await move(f, f.stops[0], body(f.stops, day(4), '09:00'))).toMatchObject({ status: 409, json: { error: 'stops_changed' } });
    expect(await slots(f.stops)).toEqual(was);
    expect(texts()).toEqual([]);
  });

  test.each(['customer_noshow', 'gate_locked', 'custom'])('%s is about one stop: refused', async (reasonCode) => {
    Object.assign(process.env, { GATE_QUICKMOVE_EXTRA_REASONS: 'true', GATE_QUICKMOVE_CUSTOM_REASON: 'true' });
    const f = await fixture();
    expect(await move(f, f.stops[0], body(f.stops, day(4), '09:00', { reasonCode }))).toMatchObject({ status: 400, json: { error: 'customer_day_reason' } });
    delete process.env.GATE_QUICKMOVE_EXTRA_REASONS;
    delete process.env.GATE_QUICKMOVE_CUSTOM_REASON;
  });

  test('a time that would push a stop past midnight, into the past, or nowhere is refused before anything moves', async () => {
    const f = await fixture();
    expect((await move(f, f.stops[0], body(f.stops, day(4), '22:00'))).json.error).toBe('stops_do_not_fit');
    expect((await move(f, f.stops[2], body(f.stops, today, '08:00'))).json.error).toBe('stops_do_not_fit');
    expect((await move(f, f.stops[0], body(f.stops, today, '09:00'))).json.error).toBe('stops_do_not_move');
    expect(await slots(f.stops)).toEqual([`${today} 09:00`, `${today} 10:00`, `${today} 12:00`]);
  });

  test('offered only where the move takes it: the retired technician route does not', async () => {
    const f = await fixture();
    const caller = { isAdmin: false, technicianId: f.techId };
    const { getOptions } = require('../services/rain-out');
    expect((await getOptions(f.stops[0].id, { caller, wholeDay: true })).customerDay.stops).toHaveLength(3);
    const retired = await getOptions(f.stops[0].id, { caller });
    expect(retired.customerDay).toBeUndefined();
    expect([...retired.sameDay, ...retired.days].some((time) => time.customerDay)).toBe(false);
  });

  test('a technician gets it for their own stops only', async () => {
    const f = await fixture();
    const { addToSheet } = require('../services/customer-day-move');
    const asked = async (technicianId) => addToSheet(await db('scheduled_services').where({ id: f.stops[0].id }).first(), [], { caller: { isAdmin: false, technicianId }, office: true, wholeDay: true });
    expect((await asked(f.techId)).stops).toHaveLength(3);
    await db('scheduled_services').where({ id: f.stops[2].id }).update({ technician_id: await makeTech() });
    expect(await asked(f.techId)).toBeUndefined();
  });

  test('the sheet is told where each stop lands and what it would overlap', async () => {
    const f = await fixture();
    const other = await makeCustomer();
    await makeVisit(other, f.techId, '16:00', '17:00', { scheduled_date: day(4) });
    const { json } = await dispatch.quickMoveReply('options', { serviceId: f.stops[0].id, actorTechnicianId: f.techId });
    expect(json.customerDay).toEqual({ stops: shown(f.stops), staying: 0 });
    const check = await require('../services/rain-out').checkTarget({
      serviceId: f.stops[0].id, caller: { isAdmin: true, technicianId: null }, target: { date: day(4), window: { start: '13:00', end: '14:00' } },
    });
    expect(check.customerDay.stops.map((s) => `${s.start}-${s.end}`)).toEqual(['13:00-14:00', '14:00-15:00', '16:00-17:00']);
    expect(check.customerDay.conflicts.map((c) => c.windowStart)).toEqual(['16:00']);
  });

  test('the tapped stop\'s own overlap is not crowded out by the stops that move with it', async () => {
    const customerId = await makeCustomer();
    const techId = await makeTech();
    const stops = [];
    for (const service of ['Quarterly Pest Control', 'Monthly Lawn Care', 'Mosquito Control', 'Tree & Shrub Care']) stops.push(await makeVisit(customerId, techId, '09:00', '10:00', { service_type: service }));
    const theirs = await makeVisit(await makeCustomer(), techId, '10:00', '11:00');
    await db('scheduled_services').whereIn('id', stops.slice(1).map((v) => v.id)).update({ window_start: '10:00', window_end: '11:00' });
    const { customerDay } = await checked({ stops }, today, '10:00');
    expect(customerDay.conflicts.map((c) => c.id)).toEqual([theirs.id]);
  });

  test('two units at one street address are told apart on the sheet', async () => {
    const f = await fixture();
    for (const [i, unit] of ['Unit 1', 'Unit 2'].entries()) {
      await db('scheduled_services').where({ id: f.stops[i].id }).update({ service_address_line1: '5 Example Court', service_address_line2: unit });
    }
    const { customerDay } = await checked(f, day(4), '09:00');
    expect(customerDay.stops.map((s) => s.address)).toEqual(['5 Example Court, Unit 1', '5 Example Court, Unit 2', '1 Example Way']);
  });
});
