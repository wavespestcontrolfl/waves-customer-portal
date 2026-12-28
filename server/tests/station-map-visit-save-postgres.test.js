// The station map saved from a visit's Complete service sheet
// (PUT /api/admin/dispatch/:serviceId/stations) against real PostgreSQL, one rolled-back
// transaction per test: who may save, what each edit writes, and that a save which could
// not be applied whole writes nothing. Sends, charges and texts nothing.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const crypto = require('crypto');
const { etDateString, addETDays } = require('../utils/datetime-et');

const day = (n) => etDateString(addETDays(new Date(), n));
const circle = (cx, cy) => ({ type: 'circle', cx, cy, r: 0.035 });

postgres('station map saved from a visit (live Postgres)', () => {
  let database;
  let trx;
  let handler;
  const tech = { id: crypto.randomUUID() };
  const otherTech = { id: crypto.randomUUID() };
  let customerId;
  let visitId;

  beforeAll(() => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL });
    mockConnection = database;
    const router = require('../routes/admin-dispatch');
    const layer = router.stack.find((l) => l.route?.path === '/:serviceId/stations' && l.route.methods.put);
    expect(layer.route.stack).toHaveLength(1);
    handler = layer.route.stack[0].handle;
  });
  afterAll(async () => { if (database) await database.destroy(); });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    await trx('technicians').insert([{ id: tech.id, name: 'Sample Tech' }, { id: otherTech.id, name: 'Other Tech' }]);
    [{ id: customerId }] = await trx('customers').insert({ first_name: 'Sample', last_name: 'Customer', phone: '+19415550100' }).returning('id');
    visitId = await addVisit(day(0));
  });
  afterEach(async () => { await trx.rollback(); });

  async function addVisit(date, status = 'confirmed') {
    const [{ id }] = await trx('scheduled_services').insert({
      customer_id: customerId, technician_id: tech.id, scheduled_date: date, service_type: 'Rodent Bait Stations', status,
    }).returning('id');
    return id;
  }
  // What a map loaded right now would show.
  async function seenNow() {
    const map = await require('../services/termite-stations').loadStationsForPropertyMap(trx, customerId, {});
    return { ids: map.stations.filter((s) => s.program === 'rodent').map((s) => s.id), nextNumber: map.nextStationNumberByProgram.rodent };
  }
  async function put(stations, { actor = tech, role = 'technician', id = visitId, program = 'rodent', seen } = {}) {
    const showed = seen === undefined ? await seenNow() : seen;
    const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
    let failure = null;
    await handler({ params: { serviceId: id }, body: { program, stations, seen: showed }, techRole: role, technicianId: actor.id }, res, (err) => { failure = err; });
    if (failure) throw failure;
    return res;
  }
  const roster = () => trx('termite_stations').where({ customer_id: customerId }).orderBy('station_number')
    .select('id', 'station_number', 'program', 'is_active', 'owned_by', 'geometry_image');
  const seed = async () => { await put([{ shape: circle(0.1, 0.1) }, { shape: circle(0.2, 0.2) }]); return roster(); };

  test('the save notes which trap each place found in the visit became, whatever it is called now', async () => {
    const found = { note: '', pictures: [], places: [{ name: 'Attic', frame: 1 }, { name: 'Garage', frame: 2 }] };
    const [capture] = await trx('visit_captures').insert({ scheduled_service_id: visitId, work: 'trapping', status: 'ready', result: JSON.stringify(found) }).returning('id');
    const res = await put([{ label: 'Garage door', shape: circle(0.21, 0.21), from: { capture: capture.id, place: 1 } }]);
    expect(res.statusCode).toBe(200);
    const trap = await trx('termite_stations').where({ customer_id: customerId, label: 'Garage door' }).first('id');
    const { result } = await trx('visit_captures').where(capture).first('result');
    expect(result.places).toEqual([{ name: 'Attic', frame: 1 }, { name: 'Garage', frame: 2, station: trap.id }]);
  });

  test('the visit\'s technician adds, moves and retires in one save; a retired number is never used again', async () => {
    const [one, two] = await seed();
    const res = await put([{ id: two.id, retire: true }, { id: one.id, shape: circle(0.5, 0.5) }, { shape: circle(0.8, 0.8) }]);
    expect(res.body).toMatchObject({ ok: true, summary: { created: 1, moved: 1, retired: 1 } });
    const rows = await roster();
    expect(rows.map((row) => [row.station_number, row.is_active, row.program, row.owned_by])).toEqual([
      [1, true, 'rodent', 'waves'], [2, false, 'rodent', 'waves'], [3, true, 'rodent', 'waves'],
    ]);
    expect(rows[0].geometry_image).toMatchObject({ cx: 0.5, cy: 0.5 });
  });

  test('a technician may not save the map of a visit that is not theirs, is cancelled or is long past; an admin may', async () => {
    const pin = [{ shape: circle(0.3, 0.3) }];
    expect((await put(pin, { actor: otherTech })).statusCode).toBe(404);
    expect((await put(pin, { id: await addVisit(day(1), 'cancelled') })).statusCode).toBe(404);
    expect((await put(pin, { id: await addVisit(day(-60)) })).statusCode).toBe(404);
    expect(await roster()).toEqual([]);
    expect((await put(pin, { actor: otherTech, role: 'admin' })).statusCode).toBe(200);
    expect(await roster()).toHaveLength(1);
  });

  test('a station someone else retired since the map loaded: nothing is saved, not even the rest', async () => {
    const [one, two] = await seed();
    const seen = await seenNow();
    await trx('termite_stations').where({ id: two.id }).update({ is_active: false });
    const res = await put([{ id: one.id, retire: true }, { id: two.id, shape: circle(0.6, 0.6) }, { shape: circle(0.8, 0.8) }], { seen });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('station_roster_changed');
    const rows = await roster();
    expect(rows).toHaveLength(2);
    expect(rows[0].is_active).toBe(true);
  });

  test('stations may take each other\'s spots in one save, in any order; two on one spot are refused', async () => {
    const [one, two] = await seed();
    const spots = async () => (await roster()).map((row) => row.geometry_image.cx);
    // One takes the spot two leaves, and is sent first.
    expect((await put([{ id: one.id, shape: circle(0.2, 0.2) }, { id: two.id, shape: circle(0.5, 0.5) }])).statusCode).toBe(200);
    expect(await spots()).toEqual([0.2, 0.5]);
    // A swap.
    expect((await put([{ id: one.id, shape: circle(0.5, 0.5) }, { id: two.id, shape: circle(0.2, 0.2) }])).body.summary.moved).toBe(2);
    expect(await spots()).toEqual([0.5, 0.2]);
    expect((await put([{ id: one.id, shape: circle(0.7, 0.7) }, { id: two.id, shape: circle(0.7, 0.7) }])).statusCode).toBe(409);
    expect((await put([{ id: one.id, shape: circle(0.2, 0.2) }])).statusCode).toBe(409);
    expect(await spots()).toEqual([0.5, 0.2]);
  });

  test('a station someone else added since the map loaded: a new pin is never saved under another number', async () => {
    await seed();
    const seen = await seenNow();
    await put([{ shape: circle(0.4, 0.4) }], { actor: otherTech, role: 'admin' });
    const res = await put([{ shape: circle(0.8, 0.8) }], { seen });
    expect(res.body.code).toBe('station_roster_changed');
    expect(await roster()).toHaveLength(3);
    // A save that does not say what its map showed is refused the same way.
    expect((await put([{ shape: circle(0.8, 0.8) }], { seen: null })).statusCode).toBe(409);
  });

  test('a new pin on the spot someone else just moved a station to is refused, never dropped', async () => {
    const [one] = await seed();
    const seen = await seenNow();
    await put([{ id: one.id, shape: circle(0.8, 0.8) }], { actor: otherTech, role: 'admin' });
    const res = await put([{ shape: circle(0.8, 0.8) }], { seen });
    expect(res.body.code).toBe('station_roster_changed');
    expect(await roster()).toHaveLength(2);
  });

  test('the same new stations sent twice (the first answer was lost) are saved once, and the map loads again', async () => {
    const seen = await seenNow();
    await seed();
    const res = await put([{ shape: circle(0.1, 0.1) }, { shape: circle(0.2, 0.2) }], { seen });
    expect(res.statusCode).toBe(409);
    expect(await roster()).toHaveLength(2);
  });

  test('a status, an unknown program or an empty list is refused', async () => {
    expect((await put([{ shape: circle(0.1, 0.1), status: 'ok' }])).statusCode).toBe(400);
    expect((await put([{ shape: circle(0.1, 0.1) }], { program: 'ants' })).statusCode).toBe(400);
    expect((await put([])).statusCode).toBe(400);
    expect(await roster()).toEqual([]);
  });
});
