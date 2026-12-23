/**
 * Real HTTP saves against a dedicated dev/preview PostgreSQL database.
 * Fixture rows and writes live in a rolled-back transaction. Provider calls,
 * notices and broadcasts are isolated; scheduling queries and locks are real.
 */
process.env.JWT_SECRET = 'arrival-save-fixture-secret';
jest.setTimeout(30000);
let mockConn;
let mockBeforeSave;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = async (...args) => {
    const before = mockBeforeSave;
    mockBeforeSave = null;
    if (before) await before();
    return mockConn.transaction(...args);
  };
  Object.defineProperty(proxy, 'fn', { get: () => mockConn.fn });
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = '10000000-0000-4000-8000-000000000001';
    req.techRole = 'admin';
    next();
  },
}));
jest.mock('../services/dispatch-assignment', () => ({
  ...jest.requireActual('../services/dispatch-assignment'),
  emitDispatchJobUpdate: jest.fn(),
}));
jest.mock('../services/tech-visit-notifications', () => ({
  notifyAssignmentChange: jest.fn().mockResolvedValue(null),
  notifyVisitRescheduled: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/appointment-tagger', () => ({
  classifyAppointmentType: jest.fn(() => ({ tag: 'general' })),
}));
jest.mock('../services/geocoder', () => ({
  ...jest.requireActual('../services/geocoder'), geocodeAddress: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/visit-groups', () => ({
  ...jest.requireActual('../services/visit-groups'),
  handleChildStopChanged: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/appointment-reminders', () => ({
  releaseMoveHoldIfRepaired: jest.fn().mockResolvedValue(null),
  handleReschedule: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/appointment-address', () => ({
  ...jest.requireActual('../services/appointment-address'),
  refreshAppointmentAddressBriefs: jest.fn().mockResolvedValue(null),
}));

const knex = require('knex');
const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');
const router = require('../routes/admin-schedule');
const { dateOnly } = require('../services/visit-groups');
const { geocodeAddress } = require('../services/geocoder');
const connection = process.env.ARRIVAL_ROUTE_TEST_DATABASE_URL;
const describeDb = connection ? describe : describe.skip;
// The seeder shifts weekend occurrences (recurring-appointment-seeder
// shiftPastWeekend), so a series anchored on a Saturday rewrites its cadence
// dates away from the day these tests expect. Anchor every fixture date on a
// weekday; the offsets below keep the same spacing.
function weekdayFrom(days) {
  let date = addETDays(new Date(), days);
  while ([0, 6].includes(new Date(`${etDateString(date)}T12:00:00Z`).getUTCDay())) date = addETDays(date, 1);
  return date;
}
const DAY_DATE = weekdayFrom(10);
const DAY = etDateString(DAY_DATE);
const LATER_DATE = weekdayFrom(40);
const LATER = etDateString(LATER_DATE);
const { warningDate } = require('../services/scheduling/route-warning-detail');
const TECH = '10000000-0000-4000-8000-000000000001';
const OLD_TECH = '10000000-0000-4000-8000-000000000002';
const CUSTOMER = '30000000-0000-4000-8000-000000000001';
const PARENT = '20000000-0000-4000-8000-000000000001';
const CHILD = '20000000-0000-4000-8000-000000000002';
const NEIGHBOUR = '20000000-0000-4000-8000-000000000003';
const PROPERTY = '40000000-0000-4000-8000-000000000001';

describeDb('staff series/address arrival checks on PostgreSQL', () => {
  let database;
  let server;
  let baseUrl;
  const gateNames = ['GATE_ADMIN_ARRIVAL_WINDOWS'];
  const savedGates = Object.fromEntries(gateNames.map(key => [key, process.env[key]]));
  beforeAll(async () => {
    gateNames.forEach(key => { process.env[key] = 'true'; });
    database = knex({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/schedule', router);
    app.use((error, _req, res, _next) => res.status(error.statusCode || error.status || 500)
      .json({ error: error.message, code: error.code }));
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    await database.destroy();
    gateNames.forEach(key => {
      if (savedGates[key] === undefined) delete process.env[key]; else process.env[key] = savedGates[key];
    });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    mockBeforeSave = null;
    geocodeAddress.mockReset().mockResolvedValue(null);
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    mockConn = await database.transaction();
    // Own the calendar too: seeded weekly/holiday closures must not shift
    // this arrival-warning fixture's expected cadence date as time advances.
    for (const table of [
      'scheduled_services', 'customers', 'technicians', 'customer_properties', 'service_visits',
      'system_settings', 'schedule_blackout_dates',
    ]) {
      await mockConn.raw('CREATE TEMP TABLE ?? ON COMMIT DROP AS SELECT * FROM public.?? WITH NO DATA', [table, table]);
    }
    await mockConn('technicians').insert([TECH, OLD_TECH].map(id => ({
      id, name: 'Fixture technician', active: true, employment_status: 'active', field_dispatchable: true,
    })));
    await mockConn('customers').insert({ id: CUSTOMER, first_name: 'Fixture', last_name: 'Account' });
    const base = {
      customer_id: CUSTOMER, status: 'confirmed', service_type: 'General Pest Control',
      technician_id: OLD_TECH, window_start: '09:00', window_end: '10:00',
      estimated_duration_minutes: 60, is_recurring: true, recurring_pattern: 'monthly',
      lat: 27.55, lng: -82.4, created_at: '2020-01-01T12:00:00Z',
    };
    await mockConn('scheduled_services').insert([
      { ...base, id: PARENT, scheduled_date: DAY },
      { ...base, id: CHILD, recurring_parent_id: PARENT, scheduled_date: LATER },
      { ...base, id: NEIGHBOUR, scheduled_date: LATER, is_recurring: false,
        technician_id: TECH, window_start: '10:00', window_end: '11:00', lat: 27.45 },
    ]);
    await mockConn('customer_properties').insert({
      id: PROPERTY, customer_id: CUSTOMER, active: true,
      address_line1: '100 Fixture Property Street', city: 'Parrish', state: 'FL', zip: '34219',
      latitude: 27.55, longitude: -82.4,
    });
  });
  afterEach(async () => { await mockConn.rollback(); });

  async function save(body, id = PARENT) {
    const res = await fetch(`${baseUrl}/api/admin/schedule/${id}/update-details`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  test('a series reassignment checks a later occurrence even when the anchor already has that technician', async () => {
    await mockConn('scheduled_services').where({ id: PARENT }).update({ technician_id: TECH });
    await mockConn('scheduled_services').where({ id: CHILD }).update({ estimated_duration_minutes: 240 });
    const before = await mockConn('scheduled_services').where({ id: NEIGHBOUR }).first();
    const result = await save({ technicianId: TECH, assignmentScope: 'series' });
    expect(result.status).toBe(200);
    expect(result.body.assignmentUpdatedCount).toBe(1);
    expect(result.body.warnings).toEqual([expect.stringContaining(warningDate(LATER))]);
    expect(await mockConn('scheduled_services').where({ id: CHILD }).first('technician_id'))
      .toEqual({ technician_id: TECH });
    expect(await mockConn('scheduled_services').where({ id: NEIGHBOUR }).first()).toEqual(before);
  });

  test.each([true, false])('the saved route warns for an expired hold only when staff booked it (booked: %s)', async booked => {
    await mockConn('scheduled_services').where({ id: CHILD }).update({ estimated_duration_minutes: 240 });
    await mockConn('scheduled_services').where({ id: NEIGHBOUR }).update({
      customer_id: booked ? CUSTOMER : null,
      reservation_expires_at: mockConn.raw("NOW() - INTERVAL '1 minute'"),
    });
    const result = await save({ technicianId: TECH, assignmentScope: 'following' }, CHILD);
    expect(result.status).toBe(200);
    expect(result.body.warnings || []).toEqual(booked ? [expect.stringContaining(warningDate(LATER))] : []);
  });

  test('all affected occupancy dates are locked before the first reassignment write', async () => {
    const statements = [];
    const listener = query => { statements.push({ sql: query.sql, bindings: query.bindings }); };
    mockConn.on('query', listener);
    try {
      expect((await save({ technicianId: TECH, assignmentScope: 'series' })).status).toBe(200);
    } finally { mockConn.removeListener('query', listener); }
    const firstWrite = statements.findIndex(q => /^update "scheduled_services"/.test(q.sql));
    for (const date of [DAY, LATER]) {
      const position = statements.findIndex(q => q.sql.includes('pg_advisory_xact_lock')
        && q.bindings?.includes(`occupancy:${date}`));
      expect(position).toBeGreaterThanOrEqual(0);
      expect(position).toBeLessThan(firstWrite);
    }
  });

  test('a combined series reassignment and cadence edit checks the new occurrence date', async () => {
    const rewrittenDay = etDateString(addETDays(DAY_DATE, 7)); // one weekly step from the anchor
    await mockConn('scheduled_services').where({ id: CHILD }).update({ estimated_duration_minutes: 240 });
    await mockConn('scheduled_services').where({ id: NEIGHBOUR }).update({ scheduled_date: rewrittenDay });
    const result = await save({
      technicianId: TECH, assignmentScope: 'series', isRecurring: true,
      recurringPattern: 'weekly', spawnRecurringChildren: false,
    });
    expect(result.status).toBe(200);
    expect(result.body.warnings).toEqual(expect.arrayContaining([expect.stringContaining(warningDate(rewrittenDay))]));
    const child = await mockConn('scheduled_services').where({ id: CHILD }).first();
    expect(dateOnly(child.scheduled_date)).toBe(rewrittenDay);
    expect(child.technician_id).toBe(TECH);
  });

  test('busy series maintenance returns a retry before any reassignment instead of waiting with route locks', async () => {
    const maintenance = await database.transaction();
    try {
      await maintenance.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['recurring-series-maintenance', PARENT]);
      // A blocking implementation would time out and return a PG error.
      await mockConn.raw("SET LOCAL lock_timeout = '250ms'");
      const result = await save({ technicianId: TECH, assignmentScope: 'series' });
      expect(result.status).toBe(409);
      expect(result.body.code).toBe('VISIT_CHANGED_RETRY');
      expect((await mockConn('scheduled_services').where({ id: PARENT }).first()).technician_id).toBe(OLD_TECH);
    } finally { await maintenance.rollback(); }
  });

  test('a missing property pin is geocoded before scheduling locks and only read from cache inside the save', async () => {
    await mockConn('customer_properties').where({ id: PROPERTY }).update({ latitude: null, longitude: null });
    const events = [];
    const listener = query => { if (query.sql.includes('pg_advisory_xact_lock')) events.push('lock'); };
    const cache = new Map();
    geocodeAddress.mockImplementation(async (address, { cacheOnly }) => {
      events.push(cacheOnly ? 'cache' : 'provider');
      if (!cacheOnly) cache.set(address, { lat: 27.55, lng: -82.4 });
      return cache.get(address) || null;
    });
    mockConn.on('query', listener);
    try {
      expect((await save({ propertyId: PROPERTY })).status).toBe(200);
    } finally { mockConn.removeListener('query', listener); }
    expect(events.filter(event => event === 'provider')).toHaveLength(1);
    expect(events.indexOf('provider')).toBeLessThan(events.indexOf('lock'));
    expect(events.indexOf('cache')).toBeGreaterThan(events.indexOf('lock'));
    expect(await mockConn('scheduled_services').where({ id: CHILD }).first('lat', 'lng'))
      .toEqual({ lat: null, lng: null });
  });

  test('an unavailable address is attempted once for the whole series and remains advisory', async () => {
    await mockConn('customers').where({ id: CUSTOMER }).update({
      address_line1: '100 Fixture Series Street', city: 'Parrish', state: 'FL', zip: '34219',
    });
    await mockConn('scheduled_services').whereIn('id', [PARENT, CHILD]).update({ lat: null, lng: null });
    const result = await save({ technicianId: TECH, assignmentScope: 'series' });
    expect(result.status).toBe(200);
    expect(result.body.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining(warningDate(DAY)), expect.stringContaining(warningDate(LATER)),
    ]));
    expect(geocodeAddress.mock.calls.filter(([, options]) => options.cacheOnly === false)).toHaveLength(1);
  });

  test('an address-only series edit warns for a later route and keeps other arrival promises unchanged', async () => {
    await mockConn('scheduled_services').whereIn('id', [PARENT, CHILD]).update({ technician_id: TECH });
    await mockConn('scheduled_services').where({ id: CHILD }).update({ estimated_duration_minutes: 240 });
    const result = await save({ propertyId: PROPERTY });
    expect(result).toEqual(expect.objectContaining({ status: 200 }));
    expect(result.body.addressUpdatedCount).toBe(2);
    expect(result.body.warnings).toEqual([expect.stringContaining(warningDate(LATER))]);
    const rows = await mockConn('scheduled_services').whereIn('id', [PARENT, CHILD]).orderBy('id');
    expect(rows.every(row => row.property_id === PROPERTY)).toBe(true);
    expect(rows.every(row => row.window_start === '09:00:00' && row.window_end === '10:00:00')).toBe(true);
  });

  test.each([
    ['date', { scheduled_date: etDateString(addETDays(LATER_DATE, 1)) }], // always differs from LATER
    ['technician', { technician_id: null }],
  ])('a stale series %s plan returns 409 before assigning any occurrence', async (_field, change) => {
    mockBeforeSave = () => mockConn('scheduled_services').where({ id: CHILD }).update(change);
    const result = await save({ technicianId: TECH, assignmentScope: 'series' });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('VISIT_CHANGED_RETRY');
    expect((await mockConn('scheduled_services').where({ id: PARENT }).first()).technician_id).toBe(OLD_TECH);
  });

  test('a newly added series occurrence invalidates the planned lock set', async () => {
    mockBeforeSave = async () => {
      const child = await mockConn('scheduled_services').where({ id: CHILD }).first();
      await mockConn('scheduled_services').insert({
        ...child, id: '20000000-0000-4000-8000-000000000004',
        scheduled_date: etDateString(addETDays(new Date(), 70)),
      });
    };
    const result = await save({ technicianId: TECH, assignmentScope: 'series' });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('VISIT_CHANGED_RETRY');
    expect((await mockConn('scheduled_services').where({ id: PARENT }).first()).technician_id).toBe(OLD_TECH);
  });

  test('following scope checks and changes only the selected and later occurrences', async () => {
    await mockConn('scheduled_services').where({ id: CHILD }).update({ estimated_duration_minutes: 240 });
    const result = await save({ technicianId: TECH, assignmentScope: 'following' }, CHILD);
    expect(result.status).toBe(200);
    expect(result.body.assignmentUpdatedCount).toBe(1);
    expect(result.body.warnings).toEqual([expect.stringContaining(warningDate(LATER))]);
    expect((await mockConn('scheduled_services').where({ id: PARENT }).first()).technician_id).toBe(OLD_TECH);
  });

  // GATE_TECH_SHIFT_HOURS (D4 part 3c): the office is told about the plan's OTHER visits from the rows the
  // save leaves (services/scheduling/plan-office-lines.js). PARENT is the edited visit and CHILD the other
  // one, unless a test says otherwise. The diff rules are proven on their own in plan-office-lines-postgres.
  describe('the plan\'s other visits are told the day off and the shift', () => {
    const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const weekday = (day) => new Date(`${day}T12:00:00Z`).getUTCDay();
    // CHILD's day here: a weekday that is not DAY's weekday, so a line about it is not a line about PARENT.
    const OTHER = [40, 41, 42, 43, 44, 45, 46].map((n) => etDateString(addETDays(new Date(), n)))
      .find((day) => ![0, 6, weekday(DAY)].includes(weekday(day)));
    const WEEK_LATER = etDateString(addETDays(DAY_DATE, 7)); // where a weekly rewrite puts CHILD: DAY's weekday
    const offLine = (day) => `Fixture morning does not work on ${WEEKDAYS[weekday(day)]}s.`;
    const shiftLine = (hours) => `Fixture morning's shift is ${hours}. This visit is outside those hours.`;
    const dayLines = (result) => (result.body.warnings || []).filter((w) => /does not work|shift is/.test(w));
    const worksAllBut = (day) => [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== weekday(day));
    const setTech = (id, over) => mockConn('technicians').where({ id }).update({ name: 'Fixture morning', ...over });
    const child = () => mockConn('scheduled_services').where({ id: CHILD }).first();
    const saved = async (body, id) => {
      const result = await save(body, id);
      expect({ status: result.status, error: result.body.error }).toEqual({ status: 200, error: undefined });
      return dayLines(result);
    };
    const WEEKLY = { isRecurring: true, recurringPattern: 'weekly', spawnRecurringChildren: false };
    beforeEach(async () => {
      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      process.env.GATE_TECH_WORK_DAYS = 'true';
      await mockConn('scheduled_services').where({ id: CHILD }).update({ scheduled_date: OTHER });
    });
    afterEach(() => { delete process.env.GATE_TECH_SHIFT_HOURS; delete process.env.GATE_TECH_WORK_DAYS; });

    test('the whole plan to a technician who does not work on the other visit\'s day: the day-off line', async () => {
      await setTech(TECH, { work_days: worksAllBut(OTHER) });
      expect(await saved({ technicianId: TECH, assignmentScope: 'series' })).toEqual([offLine(OTHER)]);
      expect(await child()).toMatchObject({ technician_id: TECH });
    });

    test('the whole plan to a technician whose shift does not hold the other visit: the shift line, once', async () => {
      await setTech(TECH, { shift_start: '08:00', shift_end: '12:00' });
      await mockConn('scheduled_services').where({ id: CHILD }).update({ window_start: '11:30', window_end: '12:30' });
      expect(await saved({ technicianId: TECH, assignmentScope: 'series' })).toEqual([shiftLine('8:00 AM to 12:00 PM')]);
    });

    test('the edited visit and the other visit both outside the shift: the same line is stated once', async () => {
      await setTech(TECH, { shift_start: '13:00', shift_end: '17:00' });
      expect(await saved({ technicianId: TECH, assignmentScope: 'series' })).toEqual([shiftLine('1:00 PM to 5:00 PM')]);
    });

    test('this and following, saved from the later visit: the earlier visit keeps its technician and is not asked', async () => {
      await setTech(TECH, { work_days: worksAllBut(DAY) });
      expect(await saved({ technicianId: TECH, assignmentScope: 'following' }, CHILD)).toEqual([]);
      expect((await mockConn('scheduled_services').where({ id: PARENT }).first()).technician_id).toBe(OLD_TECH);
    });

    // The reason the line is read from the final rows: one save can assign the plan and then re-date it.
    test('a new technician and a new cadence in one save: the line is about the day the other visit has when the save ends', async () => {
      // TECH does not work on the day the other visit has as the save finds it. The weekly rewrite then puts
      // that visit one week after PARENT, on PARENT's weekday, which TECH works.
      await setTech(TECH, { work_days: worksAllBut(OTHER) });
      expect(await saved({ technicianId: TECH, assignmentScope: 'series', ...WEEKLY })).toEqual([]);
      expect(await child()).toMatchObject({ technician_id: TECH });
      expect(dateOnly((await child()).scheduled_date)).toBe(WEEK_LATER);
    });

    test('a new cadence alone puts the other visit on a day its technician does not work: the day-off line', async () => {
      // OLD_TECH does not work on PARENT's weekday. PARENT keeps its day and technician (it is not asked);
      // the weekly rewrite puts the other visit on that weekday.
      await setTech(OLD_TECH, { work_days: worksAllBut(DAY) });
      expect(await saved(WEEKLY)).toEqual([offLine(DAY)]);
      expect(dateOnly((await child()).scheduled_date)).toBe(WEEK_LATER);
      expect((await child()).technician_id).toBe(OLD_TECH);
    });

    test('GATE_TECH_SHIFT_HOURS off: the plan\'s other visits get no line, with the work-days gate on', async () => {
      delete process.env.GATE_TECH_SHIFT_HOURS;
      await setTech(TECH, { work_days: worksAllBut(OTHER) });
      expect(await saved({ technicianId: TECH, assignmentScope: 'series' })).toEqual([]);
      expect(await child()).toMatchObject({ technician_id: TECH });
    });
  });

  // Staff route insertion (owner 2026-10-25, "save order"): an Edit
  // appointment save that moves a visit onto a numbered day checks it between
  // the stops and numbers the day in that order.
  describe('staff route insertion', () => {
    const NORTH_STOP = '20000000-0000-4000-8000-000000000011';
    const SOUTH_STOP = '20000000-0000-4000-8000-000000000012';
    const MOVER = '20000000-0000-4000-8000-000000000013';
    const move = (extra = {}) => save({ scheduledDate: DAY, windowStart: '09:00', windowEnd: '10:00', ...extra }, MOVER);
    const numbers = async () => Object.fromEntries((await mockConn('scheduled_services')
      .whereIn('id', [NORTH_STOP, SOUTH_STOP, MOVER]).select('id', 'route_order')).map(row => [row.id, row.route_order]));
    beforeEach(async () => {
      await mockConn.raw('CREATE TEMP TABLE ?? ON COMMIT DROP AS SELECT * FROM public.?? WITH NO DATA', ['audit_log', 'audit_log']);
      // Only TECH's own day: another technician's stop is a fixed block here.
      await mockConn('scheduled_services').whereIn('id', [PARENT, CHILD]).delete();
      const stop = { customer_id: CUSTOMER, status: 'confirmed', service_type: 'General Pest Control', technician_id: TECH,
        estimated_duration_minutes: 60, is_recurring: false, lng: -82.4, created_at: '2020-01-01T12:00:00Z' };
      await mockConn('scheduled_services').insert([
        { ...stop, id: NORTH_STOP, scheduled_date: DAY, window_start: '08:00', window_end: '09:00', lat: 27.55, route_order: 1 },
        { ...stop, id: SOUTH_STOP, scheduled_date: DAY, window_start: '10:00', window_end: '11:00', lat: 27.45, route_order: 2 },
        { ...stop, id: MOVER, scheduled_date: LATER, window_start: '09:00', window_end: '10:00', lat: 27.545 },
      ]);
    });
    test.each([false, true])('the save numbers all booked stops around the inserted visit (retained hold expiry: %s)', async retained => {
      if (retained) {
        await mockConn('scheduled_services').where({ id: SOUTH_STOP })
          .update({ reservation_expires_at: mockConn.raw("NOW() - INTERVAL '1 minute'") });
      }
      const result = await move();
      expect(result.status).toBe(200);
      expect(result.body.warnings).toBeUndefined();
      expect(await numbers()).toEqual({ [NORTH_STOP]: 1, [MOVER]: 2, [SOUTH_STOP]: 3 });
      expect(await mockConn('audit_log').where({ action: 'schedule.route_order_placed', resource_id: MOVER })).toHaveLength(1);
    });

    test('the stored number the form sends back is not a typed one', async () => {
      await mockConn('scheduled_services').where({ id: MOVER }).update({ scheduled_date: DAY, window_start: '13:00', window_end: '14:00', route_order: 3 });
      expect((await move({ scheduledDate: DAY, routeOrder: 3 })).status).toBe(200);
      expect(await numbers()).toEqual({ [NORTH_STOP]: 1, [MOVER]: 2, [SOUTH_STOP]: 3 });
    });

    test('a new number the office typed is kept, and checked where it puts the visit', async () => {
      await mockConn('scheduled_services').where({ id: MOVER }).update({ scheduled_date: DAY, window_start: '13:00', window_end: '14:00', route_order: 3 });
      const result = await move({ scheduledDate: DAY, routeOrder: 7 });
      expect(result.status).toBe(200);
      // Number 7 runs the 9 AM visit after the 10 AM stop: the save warns.
      expect(result.body.warnings).toEqual([expect.stringContaining(warningDate(DAY))]);
      expect(await numbers()).toEqual({ [NORTH_STOP]: 1, [SOUTH_STOP]: 2, [MOVER]: 7 });
      expect(await mockConn('audit_log').where({ action: 'schedule.route_order_placed' })).toHaveLength(0);
    });
  });

  test('the kill switch leaves series reassignment advisory behavior unchanged', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'false';
    await mockConn('scheduled_services').where({ id: CHILD }).update({ estimated_duration_minutes: 240 });
    const result = await save({ technicianId: TECH, assignmentScope: 'series' });
    expect(result.status).toBe(200);
    expect(result.body.warnings).toBeUndefined();
    expect(result.body.assignmentUpdatedCount).toBe(2);
  });
});
