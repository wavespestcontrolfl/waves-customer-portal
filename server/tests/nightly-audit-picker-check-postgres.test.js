const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
/**
 * The nightly picker check on real PostgreSQL with its real collaborators: its own reads, the route-aware finder and the
 * multi-day planner's snapshot (which visits may move, and when). Synthetic customers on far-future days. The whole test
 * runs inside one transaction that always rolls back, and it refuses any database but a private QA one or CI's.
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
const logger = require('../services/logger');
const { runPickerCheck, formatPickerLines } = require('../services/auto-dispatch/picker-audit');

jest.setTimeout(120000);

const NOW = new Date('2097-06-05T09:41:00Z'); // 5:41 AM ET on Wednesday
const PICKED_DAY = '2097-06-10'; // Monday
const NEAR_DAY = '2097-06-12';
const HQ = { lat: 27.4330885, lng: -82.4056801 };
const EAST = { lat: HQ.lat, lng: HQ.lng + 0.16 };
const NORTH = { lat: HQ.lat + 0.12, lng: HQ.lng };
const GATES = { GATE_CUSTOMER_ROUTE_CHECK: undefined, GATE_BOOK_CAPACITY_COMMIT: undefined, GATE_RESCHEDULE_MOVE_LIMITS: undefined, GATE_SLOT_TRAVEL_GAP: undefined, SLOT_TRAVEL_BUFFER_MINUTES: undefined, GATE_AUTO_DISPATCH_FLEX_TIER: 'true', GATE_ADMIN_ARRIVAL_WINDOWS: 'true', GATE_SCHEDULING_CAPACITY: undefined, GATE_TECH_SHIFT_HOURS: undefined, GATE_TECH_START_POINTS: undefined };
const words = { label: (r) => `${r.first_name} (${r.city})`, day: (d) => d, time: (t) => String(t).slice(0, 5) };

maybeDescribe('nightly picker check on real PostgreSQL', () => {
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
    mockConn = await database.transaction();
    techId = randomUUID();
    await mockConn('technicians').insert({ id: techId, name: 'Synthetic picker tech', employment_status: 'active', field_dispatchable: true });
  });
  afterEach(async () => { await mockConn.rollback(); });

  async function visit(name, date, hour, at, extra = {}) {
    n += 1;
    const customerId = randomUUID();
    const id = randomUUID();
    const pad = (v) => String(v).padStart(2, '0');
    await mockConn('customers').insert({
      id: customerId, first_name: name, last_name: 'Fixturezq', email: `${customerId}@example.invalid`, phone: `+1941555${String(3000 + n)}`,
      address_line1: `${300 + n} Picker Test Lane`, city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer',
    });
    await mockConn('scheduled_services').insert({
      id, customer_id: customerId, technician_id: techId, scheduled_date: date, service_type: 'Quarterly Pest Control Service', status: 'pending',
      window_start: `${pad(hour)}:00`, window_end: `${pad(hour + 1)}:00`, estimated_duration_minutes: 60, lat: at.lat, lng: at.lng, ...extra,
    });
    return { id, customerId };
  }
  async function estimatePick(name, date, hour, at, acceptedAt) {
    const [estimate] = await mockConn('estimates').insert({ status: 'accepted', accepted_at: acceptedAt }).returning('id');
    return visit(name, date, hour, at, { source_estimate_id: estimate.id, is_recurring: true });
  }
  const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600 * 1000);

  test('a pick far from its day is compared with the near day, and only online picks of the last day count', async () => {
    for (const hour of [8, 11]) await visit(`North${hour}`, PICKED_DAY, hour, NORTH);
    await visit('East', NEAR_DAY, 9, EAST);
    await estimatePick('Pat', PICKED_DAY, 9, EAST, hoursAgo(5));
    await estimatePick('Older', PICKED_DAY, 13, NORTH, hoursAgo(30));
    const moved = await visit('Remy', NEAR_DAY, 11, EAST);
    const byOffice = await visit('Office', NEAR_DAY, 13, EAST);
    const log = (v, by) => ({
      scheduled_service_id: v.id, customer_id: v.customerId, original_date: PICKED_DAY, new_date: NEAR_DAY, reason_code: 'customer_request',
      initiated_by: by, original_window: '10:00-11:00', new_window: v === moved ? '11:00-12:00' : '13:00-14:00', created_at: hoursAgo(3),
    });
    await mockConn('reschedule_log').insert([log(moved, 'customer_self_serve'), log(byOffice, 'admin')]);
    await mockConn('booking_make_room_checks').insert({ mode: 'on', surface: 'estimate', fired: false, report: JSON.stringify({ timedOut: true }), created_at: hoursAgo(2) });

    const check = await runPickerCheck(mockConn, NOW);
    expect(logger.warn.mock.calls.map((c) => c[0]).filter((m) => m.includes('picker-audit'))).toEqual([]);
    expect(check.picks.map((r) => [r.pick.first_name, r.pick.from]).sort()).toEqual([['Pat', 'estimate'], ['Remy', 'reschedule']]);
    const pat = check.picks.find((r) => r.pick.first_name === 'Pat');
    expect(pat.best.date).toBe(NEAR_DAY);
    expect(pat.picked.detour_minutes - pat.best.detour_minutes).toBeGreaterThanOrEqual(10);
    expect(check.picks.find((r) => r.pick.first_name === 'Remy').best).toBeNull();
    expect(check.makeRoom).toEqual({ checked: 1, found: 0, timedOut: 1, moved: 0 });
    expect(formatPickerLines(check, words)[0]).toBe('Online date picks (last 24 hours): 2. 1 took a time within 10 min of the best one open; 1 could have saved 10 min or more at another open time.');
  });

  test('a full near day: moving its one far visit to the far day opens the spot, and no visit changes', async () => {
    for (const hour of [8, 11]) await visit(`North${hour}`, PICKED_DAY, hour, NORTH);
    await estimatePick('Pat', PICKED_DAY, 9, EAST, hoursAgo(5));
    // Every other hour of the near day holds an east stop that must stay (a first visit); Mo lives north and may move.
    for (const hour of [8, 9, 10, 11, 12, 14, 15, 16, 17]) await visit(`East${hour}`, NEAR_DAY, hour, EAST);
    const mo = await visit('Mo', NEAR_DAY, 13, NORTH, { is_recurring: true, recurring_parent_id: randomUUID(), recurring_pattern: 'quarterly' });
    const rows = () => mockConn('scheduled_services').where({ technician_id: techId }).orderBy('id').select('id', 'scheduled_date', 'window_start', 'route_order', 'updated_at');
    const before = await rows();
    const check = await runPickerCheck(mockConn, NOW);
    const [{ move, picked }] = check.picks;
    expect(move.other.id).toBe(mo.id);
    expect(move.spot.date).toBe(NEAR_DAY);
    expect(move.next.date).toBe(PICKED_DAY);
    expect(move.savingMin).toBeGreaterThan(picked.detour_minutes);
    expect(formatPickerLines(check, words).join('\n')).toMatch(/Moving Mo \(Test City\) from 2097-06-12 to 2097-06-10 \d\d:00 would open 2097-06-12 \d\d:00 for Pat \(Test City\) and save \d+ min in total\. Nothing was moved\./);
    expect(await rows()).toEqual(before);
  });

  test.each(['true', 'false'])('services booked together are one stop, measured with arrival windows %s, and a pick for today counts', async (arrivalWindows) => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = arrivalWindows;
    try {
      await visit('North', PICKED_DAY, 9, NORTH);
      await visit('East', NEAR_DAY, 9, EAST);
      const pat = await estimatePick('Pat', PICKED_DAY, 13, EAST, hoursAgo(5));
      const [lawn] = await mockConn('scheduled_services').insert({
        customer_id: pat.customerId, technician_id: techId, scheduled_date: PICKED_DAY, service_type: 'Lawn Care Service', status: 'pending',
        window_start: '13:00', window_end: '14:00', estimated_duration_minutes: 45, lat: EAST.lat, lng: EAST.lng,
      }).returning('id');
      await estimatePick('Today', '2097-06-05', 14, NORTH, hoursAgo(20));
      const check = await runPickerCheck(mockConn, NOW);
      const byName = Object.fromEntries(check.picks.map((r) => [r.pick.first_name, r]));
      expect(byName.Pat.pick.memberIds.sort()).toEqual([pat.id, lawn.id].sort());
      expect(byName.Pat.pick.estimated_duration_minutes).toBe(105);
      expect(byName.Pat.picked).not.toBeNull();
      expect(byName.Pat.best.date).toBe(NEAR_DAY);
      expect(byName.Today.picked).toMatchObject({ date: '2097-06-05' });
    } finally {
      process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    }
  });

  test.each(['true', 'false'])('a time without the gap customers are given is not a better time, with arrival windows %s', async (arrivalWindows) => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = arrivalWindows;
    try {
      // No catalog length for this service, so each stop takes its whole hour.
      const whole = { service_type: 'Synthetic zq work' };
      await visit('North', PICKED_DAY, 9, NORTH, whole);
      await estimatePick('Pat', PICKED_DAY, 13, EAST, hoursAgo(5));
      // The near day has one open hour, with a stop right before and right after it.
      for (const hour of [8, 9, 11, 12, 13, 14, 15, 16, 17]) await visit(`East${hour}`, NEAR_DAY, hour, EAST, whole);
      expect((await runPickerCheck(mockConn, NOW)).picks[0].best).toMatchObject({ date: NEAR_DAY });
      process.env.GATE_SLOT_TRAVEL_GAP = 'true';
      const gapped = (await runPickerCheck(mockConn, NOW)).picks[0];
      expect(gapped.picked).not.toBeNull();
      expect(gapped.best?.date).not.toBe(NEAR_DAY);
    } finally {
      process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
      delete process.env.GATE_SLOT_TRAVEL_GAP;
    }
  });

  test('an hour held by a visit with no technician yet is not a better time', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'false';
    try {
      await visit('North', PICKED_DAY, 9, NORTH);
      await estimatePick('Pat', PICKED_DAY, 13, EAST, hoursAgo(5));
      for (const hour of [8, 9, 11, 12, 13, 14, 15, 16, 17]) await visit(`East${hour}`, NEAR_DAY, hour, EAST);
      expect((await runPickerCheck(mockConn, NOW)).picks[0].best).toMatchObject({ date: NEAR_DAY, start_time: '10:00' });
      await visit('Nobody', NEAR_DAY, 10, NORTH, { technician_id: null });
      const held = (await runPickerCheck(mockConn, NOW)).picks[0];
      expect(held.compared).toBe(true);
      expect(held.best?.date).not.toBe(NEAR_DAY);
    } finally {
      process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    }
  });

  test('an hour only staff can book is not a better time', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'false';
    try {
      await visit('North', PICKED_DAY, 9, NORTH);
      await estimatePick('Pat', PICKED_DAY, 13, EAST, hoursAgo(5));
      // Only 8 AM is open on the near day: staff may book it, the pages start at 9.
      for (const hour of [9, 10, 11, 12, 13, 14, 15, 16, 17]) await visit(`East${hour}`, NEAR_DAY, hour, EAST);
      const [{ picked, compared, best }] = (await runPickerCheck(mockConn, NOW)).picks;
      expect(picked).not.toBeNull();
      expect(compared).toBe(true);
      expect(best?.date).not.toBe(NEAR_DAY);
    } finally {
      process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    }
  });

  test('a moved visit is not compared with a date past its late-move limit, unless the page would drop the limit', async () => {
    const LATE = '2097-06-17';
    await visit('North', PICKED_DAY, 9, NORTH);
    await visit('East', LATE, 9, EAST);
    // Monthly: at most 7 days after the day it was due (June 7), so June 14.
    const moved = await visit('Remy', PICKED_DAY, 13, EAST, { is_recurring: true, recurring_pattern: 'monthly' });
    await mockConn('reschedule_log').insert({
      scheduled_service_id: moved.id, customer_id: moved.customerId, original_date: '2097-06-07', new_date: PICKED_DAY, reason_code: 'customer_request',
      initiated_by: 'customer_self_serve', original_window: '10:00-11:00', new_window: '13:00-14:00', created_at: hoursAgo(3),
    });
    const best = async (deps) => (await runPickerCheck(mockConn, NOW, deps)).picks[0];
    expect((await best()).best).toMatchObject({ date: LATE });
    process.env.GATE_RESCHEDULE_MOVE_LIMITS = 'true';
    try {
      const limited = await best();
      expect(limited.compared).toBe(true);
      expect(limited.best?.date).not.toBe(LATE);
      const onlyLate = async () => ({ days: [{ date: LATE, slots: ['10:00', '11:00', '12:00'].map((start_time) => ({ start_time })) }] });
      expect((await best({ build: onlyLate })).best).toMatchObject({ date: LATE });
    } finally {
      delete process.env.GATE_RESCHEDULE_MOVE_LIMITS;
    }
  });

  test('a moved plan visit is not compared with a day its page hides as too far', async () => {
    const moved = await visit('Remy', PICKED_DAY, 13, EAST, { is_recurring: true, recurring_pattern: 'quarterly' });
    await mockConn('reschedule_log').insert({
      scheduled_service_id: moved.id, customer_id: moved.customerId, original_date: PICKED_DAY, new_date: PICKED_DAY, reason_code: 'customer_request',
      initiated_by: 'customer_self_serve', original_window: '10:00-11:00', new_window: '13:00-14:00', created_at: hoursAgo(3),
    });
    const { ROUTE_FACTS } = require('../services/scheduling/customer-drive-limit');
    const listed = (date, start_time, detour_minutes) => ({ date, slots: [{ start_time, detour_minutes, [ROUTE_FACTS]: { measured: true, wet: false } }] });
    const find = async () => ({ slots: [{ date: PICKED_DAY, start_time: '13:00', detour_minutes: 60 }, { date: NEAR_DAY, start_time: '10:00', detour_minutes: 35 }] });
    // The closer days are outside the week the audit compares, inside the page's range.
    const closer = ['2097-06-18', '2097-06-19', '2097-06-20'].map((date) => listed(date, '10:00', 5));
    const run = async (days) => (await runPickerCheck(mockConn, NOW, { find, build: async () => ({ days: [listed(NEAR_DAY, '10:00', 35), ...days] }) })).picks[0];
    expect((await run(closer.slice(1))).best).toMatchObject({ date: NEAR_DAY });
    expect(await run(closer)).toMatchObject({ compared: true, best: null });
  });

  test('each pick is listed by its own page: the route check by name, a moved visit by the reschedule page, nothing bought', async () => {
    const booking = require('../routes/booking')._internals;
    const build = jest.spyOn(booking, 'buildBookingAvailability');
    try {
      await visit('North', PICKED_DAY, 9, NORTH);
      await visit('East', NEAR_DAY, 9, EAST);
      await estimatePick('Pat', PICKED_DAY, 13, EAST, hoursAgo(5));
      const moved = await visit('Remy', PICKED_DAY, 15, EAST, { is_recurring: true, recurring_pattern: 'quarterly' });
      await mockConn('reschedule_log').insert({
        scheduled_service_id: moved.id, customer_id: moved.customerId, original_date: NEAR_DAY, new_date: PICKED_DAY, reason_code: 'customer_request',
        initiated_by: 'customer_self_serve', original_window: '10:00-11:00', new_window: '15:00-16:00', created_at: hoursAgo(3),
      });
      const check = await runPickerCheck(mockConn, NOW);
      expect(check.picks.map((r) => r.compared)).toEqual([true, true]);
      const bySurface = Object.fromEntries(build.mock.calls.map(([args]) => [args.surface, args]));
      expect(Object.keys(bySurface).sort()).toEqual(['estimate', 'reschedule']);
      for (const args of Object.values(bySurface)) expect(args).toMatchObject({ paidLookups: false, allowMakeRoom: false, mintSignedOffers: false, today: NOW, technicianId: techId });
      expect(bySurface.reschedule).toMatchObject({ routeCheckServiceId: moved.id, capacityPlacement: false });
      expect(bySurface.reschedule.excludeServiceIds).toContain(moved.id);
    } finally {
      build.mockRestore();
    }
  });

  test('a visit moved since the customer picked it is not their pick', async () => {
    const book = async (name, date, start_time) => {
      const v = await visit(name, PICKED_DAY, 13, EAST);
      const [row] = await mockConn('self_booked_appointments').insert({ customer_id: v.customerId, technician_id: techId, date, start_time, end_time: '14:00', created_at: hoursAgo(4) }).returning('id');
      await mockConn('scheduled_services').where({ id: v.id }).update({ self_booking_id: row.id });
    };
    await book('Stayed', PICKED_DAY, '13:00');
    await book('MovedDay', NEAR_DAY, '13:00');
    await book('MovedHour', PICKED_DAY, '10:00');
    const moved = await estimatePick('MovedEstimate', PICKED_DAY, 15, EAST, hoursAgo(5));
    await mockConn('reschedule_log').insert({
      scheduled_service_id: moved.id, customer_id: moved.customerId, original_date: NEAR_DAY, new_date: PICKED_DAY, reason_code: 'route_optimization',
      initiated_by: 'admin', original_window: '10:00-11:00', new_window: '15:00-16:00', created_at: hoursAgo(1),
    });
    const { picks } = await runPickerCheck(mockConn, NOW);
    expect(picks.map((r) => r.pick.first_name)).toEqual(['Stayed']);
  });

  test('an estimate with a first allowed date is not compared with an earlier one', async () => {
    const EARLY = '2097-06-07';
    await visit('North', PICKED_DAY, 9, NORTH);
    await visit('East', EARLY, 9, EAST);
    const pat = await estimatePick('Pat', PICKED_DAY, 13, EAST, hoursAgo(5));
    expect((await runPickerCheck(mockConn, NOW)).picks[0].best).toMatchObject({ date: EARLY });
    const { source_estimate_id: id } = await mockConn('scheduled_services').where({ id: pat.id }).first('source_estimate_id');
    const offer = { jobId: randomUUID(), endsAt: '2097-07-01T04:00:00.000Z', firstVisitFrom: PICKED_DAY };
    await mockConn('estimates').where({ id }).update({ estimate_data: JSON.stringify({ planStart: { offer } }) });
    const later = (await runPickerCheck(mockConn, NOW)).picks[0];
    expect(later.compared).toBe(true);
    expect(later.best?.date).not.toBe(EARLY);
  });
});
