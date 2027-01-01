'use strict';
// Stops added from the Truck page against a real database (rolled back). Every name, address, point and price is synthetic; Google is never called.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const knex = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/calendar-reminders-geo', () => ({ ...jest.requireActual('../services/calendar-reminders-geo'), resolveReminderPin: jest.fn() }));
jest.mock('../services/scheduling/tech-day-lock', () => { const actual = jest.requireActual('../services/scheduling/tech-day-lock'); return { ...actual, lockTechDays: jest.fn(actual.lockTechDays) }; });
const { resolveReminderPin } = require('../services/calendar-reminders-geo');
const { lockTechDays } = require('../services/scheduling/tech-day-lock');
const { addStop, addedStops, refitStops, stopAhead, gasFor, siteOneStop } = require('../services/truck-stops');
const { loadRouteDay, bestSlot } = require('../services/truck-stop-plan');
const { MONTH_LIMIT } = require('../services/gas-stations');
const { loadDayBlocks } = require('../services/scheduling/day-blocks');
const { simulateArrivalRoute, effectiveWindowRange } = require('../services/route-reorder-window-fit');
const RouteOptimizer = require('../services/route-optimizer');

jest.setTimeout(30000);

postgres('stops added to a day', () => {
  // A Wednesday, planned from the Monday before it.
  const now = new Date('2031-03-03T15:00:00Z');
  const date = '2031-03-05';
  const WEST = { lat: 27.44, lng: -82.46 };
  const EAST = { lat: 27.44, lng: -82.36 };
  let database;
  let trx;
  let sam;
  let alex;
  let actor;
  const kept = { ...process.env };

  const insert = async (table, row) => { const id = randomUUID(); await trx(table).insert({ id, ...row }); return id; };
  const technician = (name) => insert('technicians', { name, email: `${randomUUID()}@example.invalid`, role: 'technician', active: true });
  async function visit(technicianId, at, start, extra = {}) {
    const customerId = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    return insert('scheduled_services', {
      customer_id: customerId, technician_id: technicianId, service_type: 'Synthetic service', scheduled_date: date, status: 'confirmed',
      window_start: `${start}:00`, estimated_duration_minutes: 45, lat: at?.lat ?? null, lng: at?.lng ?? null, ...extra,
    });
  }
  const add = (more = {}) => addStop({ technicianId: sam, date, stopKey: 'siteone:238', actor, now, conn: trx, ...more });
  const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const visits = async (day, times, at = WEST) => { for (const time of times) await visit(sam, at, time, { scheduled_date: day }); };
  // When each visit is reached, as every route reader works it out with the day's reminders on it.
  async function reached(day = date, at = now) {
    const { stops, startMin, origin, home: end, blocks } = await loadRouteDay({ technicianId: sam, date: day, now: at, conn: trx });
    return simulateArrivalRoute(RouteOptimizer, (stop) => stop.arrivalRange || effectiveWindowRange(stop), stops, { startMin, origin, end, reportLate: true, blockedIntervals: blocks }).arrivals.map((stop) => stop.arrivalMin);
  }

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use an isolated local/CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    sam = await technician('Sam Sample');
    alex = await technician('Alex Sample');
    actor = { id: sam, role: 'technician', name: 'Sam Sample' };
    resolveReminderPin.mockResolvedValue({ pin: { lat: 27.4402, lng: -82.361, source: 'county' }, definitive: true });
    process.env.GATE_GAS_STATIONS = 'true';
    process.env.GATE_AUTO_DISPATCH_DAY_RULES = 'true'; // as the live portal is set: the van leaves at 7:30
    process.env.GOOGLE_API_KEY = 'synthetic';
    global.fetch = jest.fn(async () => { throw new Error('not expected'); });
  });
  afterEach(async () => { await trx.rollback(); process.env = { ...kept }; });
  afterAll(() => database.destroy());

  test('a store goes beside the visit it is near, as a timed reminder with its place that routing reads', async () => {
    await visit(sam, WEST, '08:00');
    await visit(sam, EAST, '11:00');
    const added = await add();
    // After the west visit and before the east one's window closes: on the way, never across town and back.
    expect(minutes(added.time)).toBeGreaterThan(8 * 60 + 45);
    expect(added.addedMin).toBeLessThan(20);
    const [block] = await loadDayBlocks(trx, { date, technicianId: sam });
    expect(block).toMatchObject({ reminderId: added.id, lat: 27.4402, lng: -82.361, durationMinutes: 15, startMin: minutes(added.time) });
    expect(await addedStops({ technicianId: sam, date, conn: trx })).toMatchObject([{ id: added.id, stopKey: 'siteone:238', time: added.time, status: 'active', destination: '5115 Lena Rd, Bradenton, FL 34211' }]);
  });

  test('nobody is reached later: a stop that would push the first visit back, on time or not, waits for a gap', async () => {
    await visits(date, ['08:00', '09:00', '10:00']);
    const before = await reached();
    // The store is east and the visits west, so before the first or after the last adds the same driving.
    expect(minutes((await add()).time)).toBeGreaterThan(10 * 60 + 45);
    expect(await reached()).toEqual(before);
  });

  describe('a day with no gap until the store closes', () => {
    const FULL = Array.from({ length: 9 }, (_, i) => `${String(8 + i).padStart(2, '0')}:00`);
    beforeEach(() => visits(date, FULL));

    test('the stop is as the store opens, before the first visit, and nobody is reached later', async () => {
      const before = await reached();
      expect(await add()).toMatchObject({ date, time: '07:00' });
      expect(await reached()).toEqual(before);
    });

    test('a preview says the same time as adding it, and adds nothing', async () => {
      const slot = await add({ preview: true });
      expect(await trx('calendar_reminders').where({ assigned_to_id: sam })).toEqual([]);
      expect(await add()).toMatchObject(slot);
    });

    test('that day it is too late for that, so the stop goes on the next day with visits', async () => {
      const tenFive = new Date('2031-03-05T15:05:00Z');
      await trx('scheduled_services').where({ technician_id: sam, scheduled_date: date }).where('window_start', '<', '10:00').update({ status: 'skipped' });
      await visits('2031-03-07', ['09:00']);
      expect(await add({ now: tenFive })).toMatchObject({ date: '2031-03-07' });
    });

    const call = (time, duration, at) => insert('calendar_reminders', { kind: 'reminder', title: 'Call', reminder_date: date, reminder_time: time, duration_minutes: duration, assigned_to_id: sam, created_by_id: sam, status: 'active', ...at });
    test.each([['at opening time', '07:00', 15, {}], ['on the drive there', '06:30', 30, {}], ['somewhere else first', '05:00', 15, WEST]])('something already %s takes its place', async (_when, time, duration, at) => {
      await call(time, duration, at);
      await expect(add()).rejects.toThrow('It does not fit in the next 7 days.');
    });

    test('something over before the drive there is not in the way', async () => {
      await call('05:00', 15, {});
      expect(await add()).toMatchObject({ date, time: '07:00' });
    });

    test('an early visit still under way is finished first', async () => {
      const halfPastSix = new Date('2031-03-05T11:30:00Z');
      const [first] = await trx('scheduled_services').where({ technician_id: sam, scheduled_date: date }).orderBy('window_start');
      expect(await add({ now: halfPastSix })).toMatchObject({ date, time: '07:00' });
      await trx('calendar_reminders').where({ assigned_to_id: sam }).delete();
      await trx('scheduled_services').where({ id: first.id }).update({ status: 'on_site', arrived_at: '2031-03-05T11:15:00Z', estimated_duration_minutes: 105 });
      await expect(add({ now: halfPastSix })).rejects.toThrow('It does not fit in the next 7 days.');
    });

    test('an hour there does not fit before the first visit', async () => {
      const day = await loadRouteDay({ technicianId: sam, date, now, conn: trx });
      const store = { ...EAST, hours: [7 * 60, 16 * 60] };
      expect(bestSlot(day, store)).toMatchObject({ startMin: 7 * 60 });
      expect(bestSlot(day, { ...store, minutes: 60 })).toBeNull();
    });

    test('gas goes after the last visit', async () => {
      const before = await reached();
      expect(minutes((await add({ stopKey: 'gas', station: { placeId: 'synthetic-nearby-one', ...EAST } })).time)).toBeGreaterThan(16 * 60 + 45);
      expect(await reached()).toEqual(before);
    });
  });

  test.each([
    ['a holiday and a weekend', '2031-07-03', ['2031-07-04', '2031-07-05', '2031-07-07'], '2031-07-07'],
    ['the Monday a Sunday holiday is taken on', '2027-07-02', ['2027-07-05', '2027-07-06'], '2027-07-06'],
    ['days with a visit that has no pin', '2031-03-05', ['2031-03-06', '2031-03-07'], '2031-03-07'],
  ])('at 6 PM with a visit still open, the stop goes on the next day the store is open, past %s', async (_past, today, days, expected) => {
    await visits(today, ['17:00']);
    for (const day of days) await visits(day, ['09:00']);
    if (today === '2031-03-05') for (const day of [today, '2031-03-06']) await visit(sam, null, '11:00', { scheduled_date: day });
    const six = new Date(`${today}T${today === '2031-03-05' ? '23' : '22'}:00:00Z`);
    const { id, date: day, time } = await add({ date: today, now: six });
    expect(day).toBe(expected);
    // Today's page says so, with the day; tomorrow's says nothing about it.
    const shown = (more) => addedStops({ technicianId: sam, date: today, now: six, conn: trx, ...more });
    expect(await shown({ ahead: true })).toMatchObject([{ id, date: expected, time }]);
    expect(await shown()).toEqual([]);
  });

  test('the store is still open when the stop ends, in the route as it will be saved', () => {
    const home = { lat: 27.4402, lng: -82.361 };
    const day = { stops: [{ id: 'v', ...home, window_start: '15:00:00', window_end: null, estimated_duration_minutes: 10 }], origin: home, home, startMin: 15 * 60 + 5, freeMin: 15 * 60 + 5, blocks: [] };
    // Past the visit first, the van would reach it eight minutes after its time: inside a reminder's ten minutes, and leave at 4:03.
    const store = (close) => ({ lat: home.lat - 11.5 / 69, lng: home.lng, hours: [7 * 60, close] });
    expect(bestSlot(day, store(16 * 60))).toBeNull();
    expect(bestSlot(day, store(16 * 60 + 3))).toMatchObject({ startMin: 15 * 60 + 40 });
  });

  test('a stop is never saved across time that is blocked off', () => {
    const home = { lat: 27.4402, lng: -82.361 };
    const day = { stops: [{ id: 'v', ...home, window_start: '08:00:00', window_end: null, estimated_duration_minutes: 10 }], origin: home, home, startMin: 8 * 60, freeMin: 0,
      blocks: [{ id: 'b', startMin: 8 * 60 + 25, endMin: 9 * 60 + 25 }] };
    // Planned at 8:10 it would look clear of the block, but the van reaches it after the visit, at 8:19, and is there until 8:34.
    const slot = bestSlot(day, { lat: home.lat - 0.5 / 69, lng: home.lng, hours: [7 * 60, 16 * 60] });
    expect(slot.startMin).toBeGreaterThanOrEqual(9 * 60 + 25);
  });

  test('a technician\'s login reaches every call the cards make, and an admin-only one is still refused', () => {
    const { technicianMayReach } = require('../middleware/technician-scope');
    const reaches = (method, path) => Boolean(technicianMayReach(method, path));
    expect([['GET', '/api/tech/truck-day'], ['GET', '/api/tech/truck-day/ready'], ['POST', '/api/tech/truck-day/gas'], ['POST', '/api/tech/truck-day/stops'], ['POST', '/api/tech/truck-day/stops/preview'], ['POST', '/api/tech/truck-day/picked-up'], ['PATCH', `/api/admin/schedule/reminders/${randomUUID()}`]]
      .map(([method, path]) => reaches(method, path))).toEqual(Array(7).fill(true));
    expect([reaches('POST', '/api/tech/truck-day'), reaches('POST', '/api/tech/truck-day/ready')]).toEqual([false, false]);
  });

  test('no visits all week, a visit with no pin on the day on screen, an unknown branch and gas on an empty day all say so and add nothing', async () => {
    await expect(add()).rejects.toThrow('It does not fit in the next 7 days.');
    await expect(add({ stopKey: 'gas', station: { placeId: 'synthetic-nearby-one', ...EAST } })).rejects.toThrow('No visits left that day.');
    await visit(sam, null, '09:00');
    await expect(add()).rejects.toThrow('A visit that day has no map location.');
    await expect(add({ stopKey: 'siteone:999' })).rejects.toThrow('Unknown store.');
    expect(await trx('calendar_reminders').where({ assigned_to_id: sam })).toHaveLength(0);
  });

  describe('while a day is under way', () => {
    // 10:05 on the day itself.
    const during = new Date('2031-03-05T15:05:00Z');
    test('a visit under way with no pin, or a finished one with no end time, is refused, not skipped', async () => {
      await visit(sam, EAST, '13:00');
      const open = await visit(sam, null, '10:00', { status: 'on_site', arrived_at: '2031-03-05T15:00:00Z', estimated_duration_minutes: 120 });
      await expect(add({ now: during })).rejects.toThrow('no map location');
      await trx('scheduled_services').where({ id: open }).update({ status: 'completed', ...EAST });
      await expect(add({ now: during })).rejects.toThrow('no end time');
    });

    test('nothing goes in before the visit under way is done', async () => {
      await visit(sam, WEST, '15:00');
      await visit(sam, EAST, '10:00', { status: 'on_site', arrived_at: '2031-03-05T15:00:00Z', estimated_duration_minutes: 120 });
      expect(minutes((await add({ now: during })).time)).toBeGreaterThanOrEqual(12 * 60);
    });
  });

  test('a slot a customer is holding counts as a visit until the hold runs out', async () => {
    const held = await visit(sam, EAST, '10:00', { reservation_expires_at: '2099-01-01T00:00:00Z' });
    await trx('scheduled_services').where({ id: held }).update({ customer_id: null });
    const read = () => loadRouteDay({ technicianId: sam, date, now, conn: trx });
    expect((await read()).stops.map((stop) => stop.id)).toEqual([held]);
    await trx('scheduled_services').where({ id: held }).update({ reservation_expires_at: '2001-01-01T00:00:00Z' });
    await expect(read()).rejects.toThrow('No visits left that day.');
  });

  test('a measured property is read before its visit is timed', async () => {
    const sizing = jest.spyOn(require('../services/property-sizing-sync'), 'attachPropertySizing');
    const id = await visit(sam, EAST, '10:00');
    await loadRouteDay({ technicianId: sam, date, now, conn: trx });
    expect(sizing.mock.calls[0][1].map((row) => row.id)).toEqual([id]);
    sizing.mockRestore();
  });

  test('the same stop is added once, can be added again after Remove, and others see only who has the store', async () => {
    await visit(sam, EAST, '10:00');
    const { id } = await add();
    await expect(add()).rejects.toMatchObject({ message: 'Already added.', status: 409 });
    expect(await addedStops({ technicianId: alex, date, conn: trx })).toEqual([{ stopKey: 'siteone:238', status: 'active', technicianId: sam, technicianName: 'Sam' }]);
    await trx('calendar_reminders').where({ id }).update({ status: 'dismissed' });
    expect(await addedStops({ technicianId: sam, date, conn: trx })).toEqual([]);
    expect((await add()).id).not.toBe(id);
  });

  test('a second stop is placed around the first, under the day\'s lock', async () => {
    await visit(sam, EAST, '10:00');
    const queries = [];
    trx.on('query', ({ sql, bindings }) => { if (/pg_advisory_xact_lock/.test(sql) && bindings[0] === 'slot-reserve') queries.push(bindings); });
    const first = await add();
    const second = await add({ stopKey: 'siteone:9' });
    expect(Math.abs(minutes(second.time) - minutes(first.time))).toBeGreaterThanOrEqual(15);
    expect(queries).toEqual([['slot-reserve', `${sam}:${date}`], ['slot-reserve', `${sam}:${date}`]]);
  });

  test('a stop still ahead keeps the page on its day, until it is done or an hour past', async () => {
    await visit(sam, EAST, '10:00');
    const { id, time } = await add();
    const at = (offset) => new Date(Date.parse(`${date}T00:00:00-05:00`) + (minutes(time) + offset) * 60000);
    expect(await stopAhead({ technicianId: sam, now: at(-30), conn: trx })).toBe(true);
    expect(await stopAhead({ technicianId: sam, now: at(61), conn: trx })).toBe(false);
    expect(await stopAhead({ technicianId: alex, now: at(-30), conn: trx })).toBe(false);
    await trx('calendar_reminders').where({ id }).update({ status: 'completed' });
    expect(await stopAhead({ technicianId: sam, now: at(-30), conn: trx })).toBe(false);
  });

  test('one technician collects a store\'s order: a second is refused until the first gives it up; gas is each one\'s own', async () => {
    await visit(sam, EAST, '10:00');
    await visit(alex, EAST, '10:00');
    const theirs = (more) => add({ technicianId: alex, ...more });
    const locks = [];
    trx.on('query', ({ sql, bindings }) => { if (/pg_advisory_xact_lock/.test(sql)) locks.push(bindings); });
    const { id } = await add({ keptUntil: () => { locks.push('its last day'); return null; } });
    // The store's lock comes first, whatever the day, so two technicians asking at once are taken one after the other, and so is one collecting there.
    expect(locks).toEqual([['truck-stop', 'siteone:238'], 'its last day', ['slot-reserve', `${sam}:${date}`]]);
    await expect(theirs()).rejects.toMatchObject({ message: 'Sam has it.', status: 409 });
    await theirs({ stopKey: 'siteone:9' });
    const near = { placeId: 'synthetic-nearby-one', ...EAST };
    await add({ stopKey: 'gas', station: near });
    await theirs({ stopKey: 'gas', station: near });
    await trx('calendar_reminders').where({ id }).update({ status: 'dismissed' });
    expect((await theirs()).time).toBeTruthy();
  });

  test('a day looked at further ahead than the search is still tried', async () => {
    await visits('2031-03-14', ['09:00']);
    expect(await add({ date: '2031-03-14' })).toMatchObject({ date: '2031-03-14' });
  });

  test('a stop for an order goes no later than the last day it is kept', async () => {
    await visits('2031-03-07', ['09:00']);
    const by = (day) => ({ keptUntil: async () => day });
    await expect(add(by('2031-03-06'))).rejects.toMatchObject({ message: 'It does not fit by Thu, Mar 6.', status: 409 });
    await expect(add({ date: '2031-03-07', ...by('2031-03-06') })).rejects.toThrow('It does not fit by Thu, Mar 6.');
    await expect(add({ keptUntil: async () => { throw new Error('gone'); } })).rejects.toThrow('gone');
    expect(await trx('calendar_reminders').where({ assigned_to_id: sam })).toEqual([]);
    expect(await add(by('2031-03-07'))).toMatchObject({ date: '2031-03-07' });
  });

  test('a stop that is done holds nothing: an order ready since then is another trip, for anyone', async () => {
    await visit(sam, EAST, '10:00');
    await visit(alex, EAST, '10:00');
    const done = async ({ id }) => trx('calendar_reminders').where({ id }).update({ status: 'completed', completed_at: now });
    await done(await add());
    await done(await add({ technicianId: alex }));
    expect(await add()).toMatchObject({ date });
  });

  test('a store is one technician\'s on whatever day their stop is, until an hour past its time', async () => {
    const [before, tomorrow] = ['2031-03-04', '2031-03-06'];
    for (const day of [before, date, tomorrow]) for (const who of [sam, alex]) await visit(who, EAST, '10:00', { scheduled_date: day });
    const { time } = await add();
    await expect(add({ date: before })).rejects.toThrow('Already added.');
    await expect(add({ technicianId: alex, date: before })).rejects.toThrow('Sam has it.');
    await expect(add({ technicianId: alex, date: tomorrow })).rejects.toThrow('Sam has it.');
    expect(await addedStops({ technicianId: alex, date: tomorrow, ahead: true, now, conn: trx })).toEqual([{ stopKey: 'siteone:238', status: 'active', technicianId: sam, technicianName: 'Sam' }]);
    const past = new Date(Date.parse(`${date}T00:00:00-05:00`) + (minutes(time) + 61) * 60000);
    expect(await add({ technicianId: alex, date: tomorrow, now: past })).toMatchObject({ date: tomorrow });
  });

  describe('after an Optimize', () => {
    // Two visits with one arrival time, west then east, and one in the afternoon: the store is beside the east one.
    let west;
    let east;
    let mine;
    const timeOf = async ({ id }) => (await trx('calendar_reminders').where({ id }).first()).reminder_time;
    const optimize = async () => { for (const [i, id] of [east, west].entries()) await trx('scheduled_services').where({ id }).update({ route_order: i + 1 }); };
    beforeEach(async () => {
      west = await visit(sam, WEST, '08:15', { route_order: 1 });
      east = await visit(sam, EAST, '08:15', { route_order: 2 });
      await visit(sam, WEST, '13:00', { route_order: 3 });
      mine = await add();
      expect(minutes(mine.time)).toBeGreaterThan(9 * 60);
    });

    test('a stop finds its best place in the new order, and nobody else\'s stop moves', async () => {
      const early = await visit(alex, WEST, '08:15');
      await visit(alex, EAST, '13:00');
      const theirs = await add({ technicianId: alex, actor: { id: alex, role: 'technician', name: 'Alex Sample' }, stopKey: 'siteone:9' });
      await trx('scheduled_services').where({ id: early }).update({ status: 'skipped' });
      await optimize();
      const before = await reached();
      await refitStops({ date, technicianId: sam, now, conn: trx });
      expect(minutes(await timeOf(mine))).toBeLessThan(8 * 60);
      expect(await reached()).toEqual(before);
      expect(await timeOf(theirs)).toBe(theirs.time);
      await refitStops({ date, now, conn: trx });
      expect(await timeOf(theirs)).not.toBe(theirs.time);
    });

    test('a stop someone made longer is placed at its own length', async () => {
      const stop = trx('calendar_reminders').where({ id: mine.id });
      await optimize();
      await stop.clone().update({ status: 'dismissed' });
      const without = await reached();
      await stop.clone().update({ status: 'active', duration_minutes: 60 });
      await refitStops({ date, now, conn: trx });
      // A quarter of an hour fits before the first visit; an hour does not.
      expect(minutes(await timeOf(mine))).toBeGreaterThan(9 * 60);
      expect(await reached()).toEqual(without);
    });

    test('nothing moves when nothing changed, when it fits nowhere, once its time has passed, or when the day cannot be read', async () => {
      const keeps = async (at = now) => { await refitStops({ date, now: at, conn: trx }); expect(await timeOf(mine)).toBe(mine.time); };
      await keeps();
      await optimize();
      await keeps(new Date(Date.parse(`${date}T00:00:00-05:00`) + (minutes(mine.time) + 1) * 60000));
      const off = await insert('tech_schedule_blocks', { technician_id: sam, date, start_time: '06:00', end_time: '16:00', block_type: 'time_off' });
      await keeps();
      await trx('tech_schedule_blocks').where({ id: off }).delete();
      await visit(sam, null, '10:00');
      await keeps();
    });

    test.each([
      ['moved to another day', () => ({ reminder_date: '2031-03-06' })],
      ['given to someone else', () => ({ assigned_to_id: alex })],
      ['given another address', () => ({ lat: null, lng: null })],
      ['made longer', () => ({ duration_minutes: 60 })],
    ])('a stop %s while its new place is worked out keeps its time', async (_what, edit) => {
      await optimize();
      lockTechDays.mockImplementationOnce(async (conn) => { await conn('calendar_reminders').where({ id: mine.id }).update(edit()); });
      await refitStops({ date, now, conn: trx });
      expect(await timeOf(mine)).toBe(mine.time);
    });
  });

  test('an order names the branch it waits at, else the usual one', () => {
    expect(siteOneStop('9')).toEqual({ stopKey: 'siteone:9', branch: 'Sarasota' });
    expect(siteOneStop(null)).toEqual({ stopKey: 'siteone:238', branch: 'Lakewood Ranch' });
    expect(siteOneStop('1255')).toEqual({ stopKey: null, branch: null });
  });

  describe('gas', () => {
    const station = (id, name, at, dollars, extra = {}) => ({
      id: `synthetic-${id}`, displayName: { text: name }, location: { latitude: at.lat, longitude: at.lng }, businessStatus: 'OPERATIONAL',
      ...(dollars ? { fuelOptions: { fuelPrices: [{ type: 'DIESEL', price: { currencyCode: 'USD', units: '1' }, updateTime: now.toISOString() },
        { type: 'REGULAR_UNLEADED', price: { currencyCode: 'USD', units: String(Math.floor(dollars)), nanos: Math.round((dollars % 1) * 1e9) }, updateTime: extra.at || now.toISOString() }] } } : {}),
    });
    const google = (places) => { global.fetch = jest.fn(async (url) => ({ ok: true, json: async () => (url.includes('computeRoutes') ? { routes: [{ polyline: { encodedPolyline: 'abc' } }] } : { places }) })); };
    const lookAt = (percent) => gasFor({ technicianId: sam, date, percent, now, conn: trx });
    const look = async () => (await lookAt(20)).stations;
    const used = async () => (await trx('gas_lookups').where({ month: '2031-03' }).first())?.lookups || 0;
    const truck = (specs) => insert('equipment', { name: 'Synthetic van', category: 'vehicle', status: 'active', assigned_to: sam, specs: JSON.stringify(specs) });
    beforeEach(async () => { await visit(sam, WEST, '08:00'); await visit(sam, EAST, '11:00'); await truck({ gas_tank_gal: 25 }); });

    test('the tank size is the one on the truck\'s record; with none there is no guess, and Google is not asked', async () => {
      google([station('nearby-one', 'Near', { lat: 27.44, lng: -82.41 }, 3.49)]);
      await trx('equipment').where({ assigned_to: sam }).update({ specs: JSON.stringify({ gas_tank_gal: 31 }) });
      expect((await lookAt(50)).gallons).toBe(16);
      await trx('equipment').where({ assigned_to: sam }).update({ specs: null });
      const before = await used();
      await expect(lookAt(50)).rejects.toThrow('The gas tank size is not on this truck');
      expect(await used()).toBe(before);
    });

    test('regular only, best for the whole trip first: a cheaper station far off the route loses; a stale price counts as none', async () => {
      google([
        station('faraway-one', 'Far', { lat: 27.75, lng: -82.4 }, 2.79), station('nearby-one', 'Near', { lat: 27.44, lng: -82.41 }, 2.89),
        station('nearby-two', 'Dear', { lat: 27.44, lng: -82.41 }, 3.49), station('stale-one', 'Stale', { lat: 27.44, lng: -82.41 }, 1.99, { at: '2031-02-01T00:00:00Z' }),
      ]);
      const stations = await look();
      expect(stations.map((row) => row.name).slice(0, 2)).toEqual(['Near', 'Dear']);
      expect(stations.map((row) => row.name)).not.toContain('Stale');
      expect(stations[0].price).toBeCloseTo(2.89);
      expect(await used()).toBe(1);
    });

    test('the fill is what the tank needs: a small one is not worth a detour that a big one is; no reading asks Google nothing', async () => {
      google([station('detour-one', 'Cheap', { lat: 27.49, lng: -82.41 }, 2.89), station('nearby-one', 'Near', { lat: 27.44, lng: -82.41 }, 3.49)]);
      const [low, high] = [await lookAt(4), await lookAt(92)];
      expect([low.gallons, high.gallons]).toEqual([24, 2]);
      expect([low.stations[0].name, high.stations[0].name]).toEqual(['Cheap', 'Near']);
      await expect(lookAt(undefined)).rejects.toThrow('The gas level did not load.');
      expect(await used()).toBe(2);
    });

    test('a station outside the service area is never offered, since it could not be added', async () => {
      const edge = { lat: 27.67, lng: -82.41 };
      await visit(sam, { lat: 27.65, lng: -82.41 }, '14:00');
      google([station('outside-one', 'Outside', edge, 1.99), station('nearby-one', 'Near', { lat: 27.44, lng: -82.41 }, 2.89)]);
      const stations = await look();
      expect(stations.map((row) => row.name)).toEqual(['Near']);
      await expect(add({ stopKey: 'gas', station: { placeId: 'synthetic-outside-one', ...edge } })).rejects.toThrow('Unknown gas station.');
    });

    test('a chosen station becomes a stop with its point and place id, and no name or price kept', async () => {
      google([station('nearby-one', 'Near', { lat: 27.44, lng: -82.41 }, 2.89)]);
      const [near] = await look();
      const { id } = await add({ stopKey: 'gas', station: near });
      const row = await trx('calendar_reminders').where({ id }).first();
      expect(row).toMatchObject({ title: 'Get gas', stop_key: 'gas', google_place_id: 'synthetic-nearby-one', address: null, notes: null });
      expect(JSON.stringify(row)).not.toMatch(/Near|2\.89/);
      expect(await addedStops({ technicianId: alex, date, conn: trx })).toEqual([]);
      await expect(add({ stopKey: 'gas', station: { ...near, lat: 40, lng: -74 } })).rejects.toThrow('Unknown gas station.');
    });

    test('past the month\'s limit, with the gate off, or with no count, Google is not called', async () => {
      google([]);
      await trx('gas_lookups').insert({ month: '2031-03', lookups: MONTH_LIMIT - 1 });
      expect(await look()).toEqual([]);
      const sent = fetch.mock.calls.length;
      await expect(look()).rejects.toThrow('used up for this month');
      expect(await used()).toBe(MONTH_LIMIT);
      delete process.env.GATE_GAS_STATIONS;
      await expect(look()).rejects.toThrow('Gas prices are off.');
      expect(fetch.mock.calls.length).toBe(sent);
    });
  });
});
