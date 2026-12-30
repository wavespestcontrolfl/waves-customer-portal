/**
 * Technician alerts on real PostgreSQL (owner 2026-12-21). Clock: a technician at work with no shift gets one card and one
 * banner a day, and one when the truck starts or moves the shift. Customer texts: the phone rings only for a customer the
 * technician has today or tomorrow. DB-gated: skips without DATABASE_URL, runs in CI. Every row is synthetic and removed
 * afterwards; push is mocked, so nothing is sent.
 */
// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(), isKnownOwnerPhone: jest.fn(() => true) }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn().mockResolvedValue({}) }));
const mockSignedAgreement = new Map(); // technician id -> what the agreement check answers (none: not signed)
jest.mock('../services/staff-onboarding', () => ({
  ...jest.requireActual('../services/staff-onboarding'), hasCompletedIssuedRecord: async (_conn, id) => (mockSignedAgreement.get(id) || (() => false))(),
}));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const db = require('../models/db');
const TwilioService = require('../services/twilio');
const PushService = require('../services/push-notifications');
const { ACTIVE_WRITE_GENERATION } = require('../constants/staff-time');
const { parseETDateTime } = require('../utils/datetime-et');
const { sendClockNotices } = require('../services/time-tracking-crons');
const { technicianHasVisitSoon, technicianServicesCustomer } = require('../services/technician-visit-scope');

// A Tuesday far in the past, so no other suite shares the day.
const DAY = '2019-04-02';
const TUESDAY = 2;
const at = (hhmm) => parseETDateTime(`${DAY}T${hhmm}`);

describeDb('technician alerts on PostgreSQL', () => {
  const techIds = [];
  const customerIds = [];
  // 8:00 AM start on Tuesdays, hired, with the owner's own phone number on file: still a card, never a text.
  const makeTech = async (extra = {}) => {
    const id = randomUUID();
    techIds.push(id);
    await db('technicians').insert({
      id, name: `QA Clock ${id.slice(0, 8)}`, email: `qa-clock-${id.slice(0, 8)}@example.invalid`, role: 'technician', active: true,
      phone: '+19415550176', hire_date: '2019-01-07', work_days: [TUESDAY], shift_start: '08:00', shift_end: '18:00', ...extra,
    });
    return id;
  };
  // The truck starts the shift only for a linked truck and a signed vehicle agreement (truckStartsShiftFor).
  const makeDriver = async () => {
    const id = await makeTech({ bouncie_imei: `qa-${randomUUID().slice(0, 12)}` });
    mockSignedAgreement.set(id, () => true);
    return id;
  };
  const cards = (id) => db('tech_notifications').where({ technician_id: id }).select('type', 'message', 'payload');
  const visit = (technicianId, status, startedAt = null, arrivedAt = null, extra = {}) => db('scheduled_services').insert({
    id: randomUUID(), technician_id: technicianId, scheduled_date: DAY, service_type: 'Fixture Pest', status, en_route_at: startedAt, arrived_at: arrivedAt, ...extra,
  });
  const truck = (technicianId, extra) => db('truck_clock_in_shadow').insert({
    technician_id: technicianId, work_date: DAY, trigger: 'first_arrival', event_at: at('07:42'), would_clock_in: true, ...extra,
  });

  const GATES = { GATE_TRUCK_CLOCK_IN: 'start', GATE_VISIT_HOLD: 'true', GATE_TECH_SHIFT_HOURS: 'true', GATE_TECH_WORK_DAYS: 'true', STAFF_MAINTENANCE_MODE: 'false' };
  const gatesBefore = Object.keys(GATES).map((name) => [name, process.env[name]]);
  beforeEach(() => { jest.clearAllMocks(); Object.assign(process.env, GATES); });
  afterAll(async () => {
    for (const [name, value] of gatesBefore) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    for (const table of ['tech_notifications', 'truck_clock_in_shadow', 'payroll_time_off', 'technician_absences', 'time_entries', 'scheduled_services']) {
      await db(table).whereIn('technician_id', techIds).del();
    }
    await db('technicians').whereIn('id', techIds).del();
    await db('customers').whereIn('id', customerIds).del();
    await db.destroy();
  });

  test('a work day that started 15 minutes ago with no shift: one card and one banner, once', async () => {
    const id = await makeTech();
    await sendClockNotices(at('08:15'));
    await sendClockNotices(at('08:17'));
    expect(await cards(id)).toEqual([expect.objectContaining({
      type: 'tech_clock_notice', message: 'Tap Clock in to start your shift.', payload: { headline: 'You are not clocked in', kind: 'not_clocked_in' },
    })]);
    expect(PushService.sendToAdminUser.mock.calls.filter(([to]) => to === id)).toEqual([[id, expect.objectContaining({
      title: 'You are not clocked in', expiresAt: at('09:15').toISOString(), // a phone that was off never gets it hours later
    })]]);
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test.each([
    ['the first 10 minutes', {}, '08:05'],
    ['more than 70 minutes after the start', {}, '09:15'],
    ['a day they do not work', { work_days: [1, 3] }, '08:15'],
    ['no shift start set', { shift_start: null, shift_end: null }, '08:15'],
    ['a login with no hire date (the test login)', { hire_date: null }, '08:15'],
    ['a hire date still ahead', { hire_date: '2019-05-06' }, '08:15'],
    ['the owner', { role: 'admin' }, '08:15'],
  ])('no reminder: %s', async (_, extra, time) => {
    const id = await makeTech(extra);
    await sendClockNotices(at(time));
    expect(await cards(id)).toEqual([]);
  });

  test('what counts as a shift: one still running since last night does, a voided entry does not; no work-days list is every day', async () => {
    const [overnight, voided, everyDay] = [await makeTech(), await makeTech(), await makeTech({ work_days: null })];
    const shift = (technicianId, status, clockIn) => db('time_entries').insert({
      technician_id: technicianId, entry_type: 'shift', status, clock_in: clockIn, source: 'app', staff_write_generation: ACTIVE_WRITE_GENERATION,
    });
    await shift(overnight, 'active', parseETDateTime('2019-04-01T22:00'));
    await shift(voided, 'voided', at('07:55'));
    await sendClockNotices(at('08:15'));
    const sent = await Promise.all([overnight, voided, everyDay].map(async (id) => (await cards(id)).length));
    expect(sent).toEqual([0, 1, 1]);
  });

  test('no reminder: a shift that day, a day off, or marked out in Dispatch; marked back in, it rings', async () => {
    const [clockedIn, off, out, back] = [await makeTech(), await makeTech(), await makeTech(), await makeTech()];
    await db('time_entries').insert({
      technician_id: clockedIn, entry_type: 'shift', status: 'active', clock_in: at('08:01'), source: 'app', staff_write_generation: ACTIVE_WRITE_GENERATION,
    });
    await db('payroll_time_off').insert({ technician_id: off, work_date: DAY, kind: 'unpaid', minutes: 480 });
    await db('technician_absences').insert([
      { technician_id: out, absence_date: DAY, reason: 'sick' },
      { technician_id: back, absence_date: DAY, reason: 'sick', cleared_at: at('07:30') },
    ]);
    await sendClockNotices(at('08:15'));
    const sent = await Promise.all([clockedIn, off, out, back].map(async (id) => (await cards(id)).length));
    expect(sent).toEqual([0, 0, 0, 1]);
  });

  test('a day the company is closed: no reminder for the start of the day, one for a stop under way', async () => {
    const [home, working] = [await makeTech(), await makeTech()];
    await visit(working, 'on_site', at('07:50'), at('08:00'));
    await db('schedule_blackout_dates').insert({ date: DAY, reason: 'QA fixture' });
    try {
      await sendClockNotices(at('08:15'));
    } finally {
      await db('schedule_blackout_dates').where({ date: DAY, reason: 'QA fixture' }).del();
    }
    expect((await Promise.all([home, working].map(cards))).map((c) => c.length)).toEqual([0, 1]);
  });

  test('the Team tab switches: with shift hours off only a stop under way reminds; with work days off every day counts', async () => {
    const [atHome, working, dayOff] = [await makeTech(), await makeTech(), await makeTech({ work_days: [5] })];
    const sent = () => Promise.all([atHome, working, dayOff].map(async (id) => (await cards(id)).length));
    await visit(working, 'on_site', at('07:50'), at('08:00'));
    process.env.GATE_TECH_SHIFT_HOURS = 'false';
    await sendClockNotices(at('08:15'));
    expect(await sent()).toEqual([0, 1, 0]);
    Object.assign(process.env, { GATE_TECH_SHIFT_HOURS: 'true', GATE_TECH_WORK_DAYS: 'false' });
    await sendClockNotices(at('08:17'));
    expect(await sent()).toEqual([1, 1, 1]);
  });

  test('staff maintenance: silent while the clock is closed, and the reminder still comes once it opens', async () => {
    const id = await makeTech();
    process.env.STAFF_MAINTENANCE_MODE = 'true';
    await sendClockNotices(at('08:15'));
    expect(await cards(id)).toEqual([]);
    process.env.STAFF_MAINTENANCE_MODE = 'false';
    await sendClockNotices(at('08:17'));
    expect(await cards(id)).toHaveLength(1);
  });

  test('a truck that starts the shift: quiet before the first stop, a reminder after 10 minutes there or on a day with no stop', async () => {
    const [waiting, driving, justArrived, atStop, rideAlong, onHold] = [await makeDriver(), await makeDriver(), await makeDriver(), await makeDriver(), await makeDriver(), await makeDriver()];
    await visit(waiting, 'confirmed');
    await visit(driving, 'en_route', at('07:50'));
    await visit(justArrived, 'on_site', at('07:40'), at('08:10'));
    await visit(atStop, 'on_site', at('07:40'), at('08:05'));
    await visit(rideAlong, 'cancelled');
    await visit(onHold, 'confirmed', null, null, { held_at: at('07:00') });
    await sendClockNotices(at('08:15'));
    const sent = await Promise.all([waiting, driving, justArrived, atStop, rideAlong, onHold].map(async (id) => (await cards(id)).length));
    expect(sent).toEqual([0, 0, 0, 1, 1, 1]);
  });

  test('a truck start that was refused (agreement not signed) does not silence the reminder', async () => {
    const id = await makeTech({ bouncie_imei: `qa-${randomUUID().slice(0, 12)}` });
    await truck(id, { work_date: '2019-03-28', event_at: parseETDateTime('2019-03-28T07:42'), applied_at: at('07:44'), applied_action: 'skipped:agreement_not_signed_by_event' });
    await visit(id, 'confirmed');
    await sendClockNotices(at('08:15'));
    expect((await cards(id)).map((c) => c.payload.headline)).toEqual(['You are not clocked in']);
  });

  test('a technician who clocks in while the run looks things up gets nothing', async () => {
    const id = await makeTech({ bouncie_imei: `qa-${randomUUID().slice(0, 12)}` });
    mockSignedAgreement.set(id, async () => {
      await db('time_entries').insert({
        technician_id: id, entry_type: 'shift', status: 'active', clock_in: at('08:15'), source: 'app', staff_write_generation: ACTIVE_WRITE_GENERATION,
      });
      return false;
    });
    await sendClockNotices(at('08:15'));
    expect(await cards(id)).toEqual([]);
  });

  test('a stop under way for 10 minutes with no shift reminds on any day; a newer one waits', async () => {
    const [working, justStarted] = [await makeTech({ work_days: [5] }), await makeTech({ work_days: [5] })];
    await visit(working, 'on_site', at('10:48'));
    await visit(justStarted, 'en_route', at('10:55'));
    await sendClockNotices(at('11:00'));
    expect((await cards(working)).map((c) => c.payload.headline)).toEqual(['You are not clocked in']);
    expect(await cards(justStarted)).toEqual([]);
  });

  test('the truck started or moved the shift: the technician sees the time once; an unchanged start says nothing', async () => {
    const [started, moved, same] = [await makeTech({ work_days: null }), await makeTech({ work_days: null }), await makeTech({ work_days: null })];
    await truck(started, { applied_at: at('07:44'), applied_action: 'clocked_in' });
    await truck(moved, { applied_at: at('07:44'), applied_action: 'moved_earlier' });
    await truck(same, { applied_at: at('07:44'), applied_action: 'ok_within_tolerance' });
    await sendClockNotices(at('07:46'));
    await sendClockNotices(at('07:48'));
    const headlines = await Promise.all([started, moved, same].map(async (id) => (await cards(id)).map((c) => c.payload.headline)));
    expect(headlines).toEqual([['The truck clocked you in at 7:42 AM'], ['Your clock-in is now 7:42 AM'], []]);
  });

  test('a card that stopped being true goes by itself: the reminder once the shift starts, the truck start the next day', async () => {
    const [late, driver, waiting] = [await makeTech(), await makeTech({ work_days: [5] }), await makeTech()];
    const open = (id) => db('tech_notifications').where({ technician_id: id }).whereNull('dismissed_at').then((rows) => rows.map((r) => r.payload.headline));
    // A later day's card stays, also with a shift running: this run in 2019 must not close another suite's cards in a shared database.
    const later = await makeTech({ work_days: [5] });
    await db('tech_notifications').insert({
      technician_id: later, type: 'tech_clock_notice', dedupe_key: `tech_clock_in:${later}:2026-12-22`, message: 'QA', payload: { headline: 'A later day' },
    });
    await truck(driver, { applied_at: at('07:44'), applied_action: 'clocked_in' });
    await sendClockNotices(at('08:15'));
    await db('time_entries').insert([late, later].map((id) => ({
      technician_id: id, entry_type: 'shift', status: 'active', clock_in: at('08:16'), source: 'app', staff_write_generation: ACTIVE_WRITE_GENERATION,
    })));
    await sendClockNotices(at('08:17'));
    expect(await Promise.all([late, driver, waiting].map(open))).toEqual([[], ['The truck clocked you in at 7:42 AM'], ['You are not clocked in']]);
    await sendClockNotices(parseETDateTime('2019-04-03T06:00'));
    expect(await Promise.all([late, driver, waiting, later].map(open))).toEqual([[], [], [], ['A later day']]);
  });

  test.each([
    ['a visit today', 0, 'confirmed', true],
    ['a visit today on hold', 0, 'confirmed', false, { held_at: new Date() }],
    ['a visit finished today', 0, 'completed', true],
    ['a visit tomorrow', 1, 'pending', true],
    ['a visit next week', 7, 'confirmed', false],
    ['a cancelled visit today', 0, 'cancelled', false],
  ])('customer text banner, %s', async (_, days, status, rings, extra = {}) => {
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const [technicianId, other, customerId] = [await makeTech(), await makeTech(), randomUUID()];
    customerIds.push(customerId);
    await db('customers').insert({ id: customerId, first_name: 'Test', last_name: 'Sample', phone: testPhone() });
    const now = new Date();
    await db('scheduled_services').insert({
      id: randomUUID(), technician_id: technicianId, customer_id: customerId, scheduled_date: etDateString(addETDays(now, days)), service_type: 'Fixture Pest', status, ...extra,
    });
    expect(await technicianHasVisitSoon(technicianId, customerId, now)).toBe(rings);
    expect(await technicianHasVisitSoon(other, customerId, now)).toBe(false);
    // The list row and every other customer alert keep the wider route rule: any visit that is not cancelled.
    expect(await technicianServicesCustomer({ techRole: 'technician', technicianId }, customerId)).toBe(status !== 'cancelled');
  });

  test('a card carries its visits as they are now: only the caller\'s own, never an ended, held or old one', async () => {
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const { attachCardVisits } = require('../services/tech-notice-visits');
    const day = (n) => etDateString(addETDays(new Date(), n));
    const [technicianId, other, customerId] = [await makeTech(), await makeTech(), randomUUID()];
    customerIds.push(customerId);
    const phone = testPhone();
    await db('customers').insert({ id: customerId, first_name: 'Test', last_name: 'Sample', phone, address_line1: '1 Sample St', city: 'Sampleton', state: 'FL', zip: '34200' });
    const add = async (extra = {}) => {
      const id = randomUUID();
      await db('scheduled_services').insert({
        id, technician_id: technicianId, customer_id: customerId, scheduled_date: day(2), service_type: 'Fixture Pest', status: 'confirmed', window_start: '09:00', ...extra,
      });
      return id;
    };
    const [mine, stamped, theirs, cancelled, skipped, held, picking, old] = [
      await add(), await add({ service_address_line1: '9 Rental Rd', service_address_city: 'Venice' }), await add({ technician_id: other }),
      await add({ status: 'cancelled' }), await add({ status: 'skipped' }), await add({ held_at: new Date() }),
      await add({ customer_pick_by: new Date(Date.now() + 86400000), window_start: null }), await add({ scheduled_date: day(-20) }),
    ];
    const card = (type, payload) => ({ id: randomUUID(), type, payload });
    const cards = [
      card('visit_rescheduled', { visit_id: mine }), card('follow_through_tracking', { visit_id: mine }),
      card('storm_watch_alert', { job_id: mine }), card('weather_safety_advisory', { job_id: mine }),
      card('customer_visit_photos', { scheduled_service_id: mine, visit_id: theirs }), card('lawn_watering_tech_note', { service_id: mine }),
      card('tech_line_sms', { reply_visit_id: mine }), card('tech_open_visit_nudge', { visit_ids: [mine, theirs, stamped], carryover_ids: [old] }),
      ...[theirs, cancelled, skipped, held, picking, old].map((id) => card('visit_assigned', { visit_id: id })),
      card('visit_assigned', { visit_id: 'not-an-id' }), card('tech_clock_notice', {}),
    ];
    const holdGate = process.env.GATE_VISIT_HOLD;
    process.env.GATE_VISIT_HOLD = 'true';
    let reads = 0;
    const count = () => { reads += 1; };
    db.on('query', count);
    const out = await attachCardVisits(cards, technicianId, db).finally(() => {
      db.removeListener('query', count);
      if (holdGate === undefined) delete process.env.GATE_VISIT_HOLD; else process.env.GATE_VISIT_HOLD = holdGate;
    });
    expect(reads).toBe(1);
    expect(out.map((c) => (c.visits || []).map((v) => v.id))).toEqual([
      ...Array(7).fill([mine]), [mine, stamped], ...Array(8).fill([]),
    ]);
    expect(out[0].visits[0]).toEqual({
      id: mine, date: day(2), status: 'confirmed', customerId, customerName: 'Test Sample', customerFirstName: 'Test', customerPhone: phone,
      serviceType: 'Fixture Pest', windowStart: '09:00:00', windowEnd: null, address: '1 Sample St, Sampleton, FL 34200',
    });
    expect(out[7].visits[1].address).toBe('9 Rental Rd, Venice, FL 34200');
  });
});
