'use strict';
// Stops added from the Truck page against a real database (rolled back). Every name, address, point and price is synthetic; Google is never called.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const knex = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/calendar-reminders-geo', () => ({ ...jest.requireActual('../services/calendar-reminders-geo'), resolveReminderPin: jest.fn() }));
const { resolveReminderPin } = require('../services/calendar-reminders-geo');
const { addStop, addedStops, stopAhead, gasFor, siteOneStop } = require('../services/truck-stops');
const { loadRouteDay, bestSlot } = require('../services/truck-stop-plan');
const { MONTH_LIMIT } = require('../services/gas-stations');
const { loadDayBlocks } = require('../services/scheduling/day-blocks');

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

  test('it never makes a visit late: a full day until closing time has no room', async () => {
    for (let hour = 8; hour < 17; hour += 1) await visit(sam, hour % 2 ? EAST : WEST, `${String(hour).padStart(2, '0')}:00`, { estimated_duration_minutes: 120 });
    await expect(add()).rejects.toThrow('It does not fit without making a visit late.');
  });

  test('the store is still open when the stop ends, in the route as it will be saved', () => {
    const home = { lat: 27.4402, lng: -82.361 };
    const day = { stops: [{ id: 'v', ...home, window_start: '15:00:00', window_end: null, estimated_duration_minutes: 10 }], origin: home, home, startMin: 15 * 60 + 5, blocks: [] };
    // Past the visit first, the van would reach it eight minutes after its time: inside a reminder's ten minutes, and leave at 4:03.
    const store = (close) => ({ lat: home.lat - 11.5 / 69, lng: home.lng, hours: [7 * 60, close] });
    expect(bestSlot(day, store(16 * 60))).toBeNull();
    expect(bestSlot(day, store(16 * 60 + 3))).toMatchObject({ startMin: 15 * 60 + 40 });
  });

  test('a stop is never saved across time that is blocked off', () => {
    const home = { lat: 27.4402, lng: -82.361 };
    const day = { stops: [{ id: 'v', ...home, window_start: '08:00:00', window_end: null, estimated_duration_minutes: 10 }], origin: home, home, startMin: 8 * 60,
      blocks: [{ id: 'b', startMin: 8 * 60 + 25, endMin: 9 * 60 + 25 }] };
    // Planned at 8:10 it would look clear of the block, but the van reaches it after the visit, at 8:19, and is there until 8:34.
    const slot = bestSlot(day, { lat: home.lat - 0.5 / 69, lng: home.lng, hours: [7 * 60, 16 * 60] });
    expect(slot.startMin).toBeGreaterThanOrEqual(9 * 60 + 25);
  });

  test('a technician\'s login reaches every call the cards make, and an admin-only one is still refused', () => {
    const { technicianMayReach } = require('../middleware/technician-scope');
    const reaches = (method, path) => Boolean(technicianMayReach(method, path));
    expect([['GET', '/api/tech/truck-day'], ['POST', '/api/tech/truck-day/gas'], ['POST', '/api/tech/truck-day/stops'], ['PATCH', `/api/admin/schedule/reminders/${randomUUID()}`]]
      .map(([method, path]) => reaches(method, path))).toEqual([true, true, true, true]);
    expect(reaches('POST', '/api/tech/truck-day')).toBe(false);
  });

  test('closed days, an unknown branch, a visit with no pin and an empty day all say so and add nothing', async () => {
    await expect(add()).rejects.toThrow('No visits left that day.');
    await visit(sam, null, '09:00');
    await expect(add()).rejects.toThrow('A visit that day has no map location.');
    await expect(add({ stopKey: 'siteone:999' })).rejects.toThrow('Unknown store.');
    // Saturday hours are seasonal: closed at both for now.
    for (const stopKey of ['siteone:9', 'siteone:238']) await expect(add({ stopKey, date: '2031-03-08' })).rejects.toThrow('closed that day');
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
    const { id } = await add();
    // The store's lock comes first, so two technicians asking at once are taken one after the other.
    expect(locks).toEqual([['truck-stop', `siteone:238:${date}`], ['slot-reserve', `${sam}:${date}`]]);
    await expect(theirs()).rejects.toMatchObject({ message: 'Sam has it.', status: 409 });
    await theirs({ stopKey: 'siteone:9' });
    const near = { placeId: 'synthetic-nearby-one', ...EAST };
    await add({ stopKey: 'gas', station: near });
    await theirs({ stopKey: 'gas', station: near });
    await trx('calendar_reminders').where({ id }).update({ status: 'dismissed' });
    expect((await theirs()).time).toBeTruthy();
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
    const look = () => gasFor({ technicianId: sam, date, now, conn: trx });
    const used = async () => (await trx('gas_lookups').where({ month: '2031-03' }).first())?.lookups || 0;
    beforeEach(async () => { await visit(sam, WEST, '08:00'); await visit(sam, EAST, '11:00'); });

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
