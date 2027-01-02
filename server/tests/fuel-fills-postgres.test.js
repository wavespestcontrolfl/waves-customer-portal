// Fill-ups beside the bank charges that paid for them (services/fuel-fills.js). Real migrated PostgreSQL, synthetic rows, rolled back after every test.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The real admin check behind a stand-in sign-in: the test says who is asking.
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.techRole = mockRole; req.technician = { role: mockRole }; next(); },
}));
const express = require('express');
const { fuelFills } = require('../services/fuel-fills');

const STATION = { lat: 27.45, lng: -82.45 };
const SHOP = { lat: 27.5, lng: -82.5 };
const NO_SIGNAL = { lat: 0, lng: 0 };

describeDb('fill-ups and their charges', () => {
  let database;
  let trx;
  let count = 0;
  let level; // the last gauge of each truck
  let trucks; // the equipment row of each
  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    mockRole = 'admin';
    level = {};
    trucks = {};
    trx = await database.transaction();
    require('../models/db').connection = trx;
    await trx('vehicle_fuel_readings').del(); // rolled back: the first and last reading of all set what is known
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  /** The truck's own record, with its tank size. */
  const truck = async (imei, specs = { gas_tank_gal: 25 }) => {
    trucks[imei] ??= (await trx('equipment').insert({ name: `Sample truck ${imei}`, category: 'vehicle', status: 'active', specs: JSON.stringify(specs) }).returning('id'))[0].id;
    return trucks[imei];
  };
  /** One trip, ended at noon Eastern unless told, and the gauge at its end. It burned what the gauge fell, unless told. */
  const trip = async (day, percent, { hour = 12, from = SHOP, to = SHOP, imei = 'fx-fill-1', miles = 5, burned = Math.max(0, (level[imei] ?? percent) - percent) / 4 } = {}) => {
    count += 1;
    level[imei] = percent;
    const id = `fx-fill-trip-${count}`;
    await trx('mileage_log').insert({
      vehicle_id: imei, vehicle_name: 'Sample truck', equipment_id: await truck(imei), bouncie_trip_id: id, trip_date: day, distance_miles: miles, fuel_consumed_gal: burned,
      start_lat: from.lat, start_lng: from.lng, end_lat: to.lat, end_lng: to.lng, end_address: 'Sample Rd',
    });
    const at = new Date(`${day}T${String(hour + 4).padStart(2, '0')}:00:00Z`);
    await trx('vehicle_fuel_readings').insert({ vehicle_imei: imei, bouncie_trip_id: id, trip_ended_at: at, fuel_percent: percent, gauge_read_at: at });
  };
  /** A fill at the station: 20% on the way in, `after` at the end of the trip out, which burned half a gallon. */
  const fill = async (day, after = 90, fields = {}) => {
    await trip(day, 20, { to: STATION, ...fields });
    await trip(day, after, { hour: 13, burned: 0.5, from: STATION, ...fields });
  };
  /** A trip in the log whose gauge was not kept. */
  const noGauge = async (day, fields = {}) => trx('mileage_log').insert({ vehicle_id: 'fx-fill-1', equipment_id: await truck(fields.vehicle_id || 'fx-fill-1'), bouncie_trip_id: `fx-fill-no-gauge-${count += 1}`, trip_date: day, distance_miles: 3, ...fields });
  const charge = async (day, amount, fields = {}) => {
    count += 1;
    const [row] = await trx('bank_transactions').insert({ account_label: 'sample-card', account_type: 'card', txn_date: day, description: 'SHELL OIL 0001', amount, direction: 'debit', row_hash: `fx-fill-${count}`, ...fields }).returning('id');
    return row.id;
  };
  const read = (over = {}) => fuelFills({ from: '2031-07-01', to: '2031-07-31', now: new Date('2031-08-20T16:00:00Z'), ...over }, trx);
  const begin = () => trip('2031-06-20', 50); // the gauge has been kept since well before July
  const end = () => trip('2031-08-10', 50);
  const states = ({ charges }) => Object.fromEntries(charges.map(({ cost, status }) => [cost, status]));

  test('the gallons are the truck\'s own tank; with no size on its record its charges are unknown, never guessed', async () => {
    await truck('fx-fill-1', { gas_tank_gal: 31 });
    await begin();
    await fill('2031-07-08');
    await end();
    await charge('2031-07-10', 75);
    const [{ gallons, tankGallons, status }] = (await read()).fills;
    expect({ gallons, tankGallons, status }).toEqual({ gallons: 22.2, tankGallons: 31, status: 'matched' });
    for (const specs of [null, JSON.stringify({ gas_tank_gal: '25 gal' })]) {
      await trx('equipment').where({ id: trucks['fx-fill-1'] }).update({ specs });
      const unsized = await read();
      expect(unsized.fills).toEqual([]);
      expect(states(unsized)).toEqual({ 75: 'unknown' });
    }
  });

  test('a tracker moved to a truck with no size does not keep the old truck\'s', async () => {
    await begin();
    await fill('2031-07-08');
    await end();
    await charge('2031-07-10', 60);
    expect((await read()).fills).toHaveLength(1);
    const [{ id }] = await trx('equipment').insert({ name: 'Sample new truck', category: 'vehicle', status: 'active' }).returning('id');
    await trx('mileage_log').where({ vehicle_id: 'fx-fill-1', trip_date: '2031-08-10' }).update({ equipment_id: id });
    const moved = await read();
    expect(moved.fills).toEqual([]);
    expect(states(moved)).toEqual({ 60: 'unknown' });
  });

  test('the rise plus what the trip burned is the fill, at the place the truck stood, with its charge and price a gallon', async () => {
    await begin();
    await fill('2031-07-08');
    await end();
    const id = await charge('2031-07-10', 60);
    const { fills, charges, since } = await read();
    expect(since).toBe('2031-06-20');
    expect(fills).toEqual([expect.objectContaining({
      day: '2031-07-08', vehicle: 'Sample truck', gallons: 18, atLeast: false, place: { ...STATION, address: 'Sample Rd' },
      status: 'matched', charge: expect.objectContaining({ id, cost: 60 }), pricePerGallon: 3.33,
    })]);
    expect(charges).toEqual([expect.objectContaining({ id, station: 'SHELL OIL 0001', status: 'matched', fillId: fills[0].id })]);
  });

  test('a small move of the gauge is no fill, and one truck is never read against another', async () => {
    await trip('2031-07-08', 50);
    await trip('2031-07-08', 60, { hour: 13 });
    await trip('2031-07-08', 95, { hour: 14, imei: 'fx-fill-2' });
    expect((await read()).fills).toEqual([]);
  });

  test('a store purchase, a $1 hold and a refund never pay for a fill', async () => {
    await begin();
    await fill('2031-07-08');
    await end();
    await charge('2031-07-08', 1);
    await charge('2031-07-09', 6);
    await charge('2031-07-09', 61, { direction: 'credit' });
    await charge('2031-07-09', 60);
    await charge('2031-07-20', 24);
    const found = await read();
    expect(found.fills[0].charge.cost).toBe(60);
    expect(states(found)).toEqual({ 60: 'matched', 6: 'no_fill', 24: 'no_fill' });
  });

  test('a fill known only as "at least" is not given the store purchase when a whole tank could be the other charge', async () => {
    await begin();
    await trip('2031-07-08', 50);
    await trip('2031-07-08', 70, { hour: 15, from: STATION }); // a trip between was missed: 5 gallons or more
    await end();
    await charge('2031-07-09', 20);
    await charge('2031-07-09', 80);
    const found = await read();
    expect(found.fills[0]).toMatchObject({ gallons: 5, atLeast: true, status: 'unknown', charge: null });
  });

  test('a charge still waiting for its fill keeps an earlier one from being certain', async () => {
    await begin();
    await fill('2031-07-08');
    await trip('2031-07-09', 80); // the last reading: a charge of this day waits
    await charge('2031-07-08', 40);
    await charge('2031-07-09', 60);
    const found = await read();
    expect(found.fills[0]).toMatchObject({ status: 'unknown', charge: null });
    expect(states(found)).toEqual({ 40: 'unknown', 60: 'waiting' });
  });

  test('a logged trip with no gauge reading makes the gallons of that day "at least", though the truck came back to the same place', async () => {
    await begin();
    await fill('2031-07-08');
    await trip('2031-07-11', 80);
    await fill('2031-07-18');
    await end();
    await noGauge('2031-07-08');
    await charge('2031-07-09', 60);
    await charge('2031-07-19', 60);
    expect((await read()).fills.map(({ day, atLeast, place, pricePerGallon }) => [day, atLeast, place === null, pricePerGallon])).toEqual([['2031-07-18', false, false, 3.33], ['2031-07-08', true, true, null]]);
  });

  test('the days asked for never change what is certain', async () => {
    await begin();
    const day = (n) => new Date(Date.UTC(2031, 6, n)).toISOString().slice(0, 10);
    for (let n = 1; n <= 31; n += 3) await fill(day(n));
    for (let n = 2; n <= 35; n += 3) await charge(day(n), 60); // one more charge than fills, each fill within reach of two
    await end();
    const whole = (await read()).fills.find((one) => one.day === '2031-07-16');
    const [alone] = (await read({ from: '2031-07-16', to: '2031-07-16' })).fills;
    expect(whole.status).toBe('unknown');
    expect(alone).toEqual(whole);
  });

  test('two charges that could each be the one leave the fill unknown', async () => {
    await begin();
    await fill('2031-07-08');
    await end();
    await charge('2031-07-09', 60);
    await charge('2031-07-10', 62);
    const found = await read();
    expect(found.fills[0]).toMatchObject({ status: 'unknown', charge: null, pricePerGallon: null });
    expect(states(found)).toEqual({ 60: 'unknown', 62: 'unknown' });
  });

  test('a price no station charges leaves the fill unknown', async () => {
    await begin();
    await fill('2031-07-08');
    await end();
    await charge('2031-07-09', 140);
    const found = await read();
    expect(found.fills[0]).toMatchObject({ status: 'unknown', charge: null });
    expect(states(found)).toEqual({ 140: 'unknown' });
  });

  test('two fills a few days apart each get their own charge, because only one way fits both', async () => {
    await begin();
    await fill('2031-07-08');
    await fill('2031-07-11');
    await end();
    await charge('2031-07-09', 60);
    await charge('2031-07-12', 62);
    const { fills } = await read();
    expect(fills.map((one) => [one.day, one.charge?.cost])).toEqual([['2031-07-11', 62], ['2031-07-08', 60]]);
  });

  test('one charge that could be either of two fills is given to neither', async () => {
    await begin();
    await fill('2031-07-08');
    await fill('2031-07-09');
    await end();
    await charge('2031-07-10', 60);
    const found = await read();
    expect(found.fills.map(({ status }) => status)).toEqual(['unknown', 'unknown']);
    expect(states(found)).toEqual({ 60: 'unknown' });
  });

  test.each([
    ['its second trip began somewhere else, so a trip was missed', { from: SHOP }],
    ['the tracker had no signal', { from: NO_SIGNAL }],
  ])('no place and no price a gallon when %s', async (_why, over) => {
    await begin();
    await trip('2031-07-08', 20, { to: STATION });
    await trip('2031-07-08', 90, { hour: 13, burned: 0.5, ...over });
    await end();
    await charge('2031-07-09', 60);
    expect((await read()).fills[0]).toMatchObject({ status: 'matched', place: null, atLeast: true, pricePerGallon: null });
  });

  test('gallons not on file yet: the fill is at least the rise, with no price a gallon', async () => {
    await begin();
    await trip('2031-07-08', 20, { to: STATION });
    await trip('2031-07-08', 90, { hour: 13, burned: null, from: STATION });
    expect((await read()).fills[0]).toMatchObject({ gallons: 17.5, atLeast: true, pricePerGallon: null });
  });

  test('a fill whose bank days are not over waits; after them it has no charge', async () => {
    await begin();
    await fill('2031-07-08');
    expect((await read({ now: new Date('2031-07-10T16:00:00Z') })).fills[0].status).toBe('waiting');
    expect((await read()).fills[0].status).toBe('no_charge');
  });

  test('a charge the gauge has not reached waits, one that may be for a fill before the gauge was kept is unknown, and one from before it is not shown', async () => {
    await trip('2031-07-05', 50);
    await trip('2031-07-20', 45);
    await charge('2031-07-02', 41);
    await charge('2031-07-07', 42);
    await charge('2031-07-15', 43);
    await charge('2031-07-20', 44);
    expect(states(await read())).toEqual({ 42: 'unknown', 43: 'no_fill', 44: 'waiting' });
  });

  test('a charge soon after the gauge began may be for a fill it never saw, so it is not given to the first one seen', async () => {
    await trip('2031-07-01', 50);
    await fill('2031-07-02');
    await end();
    await charge('2031-07-03', 60);
    const found = await read();
    expect(found.fills[0]).toMatchObject({ status: 'unknown', charge: null });
    expect(states(found)).toEqual({ 60: 'unknown' });
  });

  test('an unseen fill that may have taken one charge keeps the next one from being certain too', async () => {
    await trip('2031-07-01', 50);
    await fill('2031-07-04'); // $60 or, if the $60 was for a fill before July 1, the $62
    await fill('2031-07-10', 90); // the $62 only
    await end();
    await charge('2031-07-05', 60);
    await charge('2031-07-10', 62);
    const found = await read({ now: new Date('2031-08-20T16:00:00Z') });
    await trx('vehicle_fuel_readings').where({ fuel_percent: 50 }).andWhere('trip_ended_at', '<', '2031-07-02').update({ trip_ended_at: '2031-06-20T16:00:00Z' });
    expect(found.fills.map(({ status }) => status)).toEqual(['matched', 'unknown']);
    expect((await read()).fills.map(({ status }) => status)).toEqual(['matched', 'matched']);
  });

  describe('two trucks', () => {
    const second = { imei: 'fx-fill-2' };
    test('a newer reading of one does not settle a charge the other can still show a fill for, however long it stands', async () => {
      await begin();
      await trip('2031-07-08', 50);
      await trip('2031-06-20', 50, second);
      await trip('2031-07-30', 50, second);
      await charge('2031-07-09', 60);
      await charge('2031-07-20', 61); // the first truck may have been filled where it is parked: its next trip will show it
      expect(states(await read())).toEqual({ 60: 'waiting', 61: 'waiting' });
      await trip('2031-07-29', 45);
      expect(states(await read())).toEqual({ 60: 'no_fill', 61: 'no_fill' });
    });

    test('a charge near one truck\'s fill is not certain while the other may have filled', async () => {
      await begin();
      await trip('2031-07-08', 50);
      await trip('2031-06-20', 50, second);
      await fill('2031-07-08', 90, second);
      await trip('2031-07-30', 50, second);
      await charge('2031-07-09', 60);
      expect((await read()).fills[0]).toMatchObject({ status: 'unknown', charge: null });
      await trip('2031-07-29', 45);
      expect((await read()).fills[0]).toMatchObject({ status: 'matched' });
    });

    test('one marked as sold keeps no charge waiting after its last trip', async () => {
      const [{ id }] = await trx('equipment').insert({ name: 'Sample old truck', category: 'vehicle', status: 'active', specs: JSON.stringify({ gas_tank_gal: 25 }) }).returning('id');
      await begin();
      await trip('2031-06-20', 50, second);
      await trip('2031-07-04', 45, second);
      await trx('mileage_log').where({ vehicle_id: second.imei }).update({ equipment_id: id });
      await fill('2031-07-18');
      await end();
      await charge('2031-07-08', 60);
      await charge('2031-07-19', 61);
      expect(states(await read())).toEqual({ 60: 'waiting', 61: 'waiting' });
      await trx('equipment').where({ id }).update({ status: 'sold' });
      expect(states(await read())).toEqual({ 60: 'unknown', 61: 'matched' });
    });
  });

  // One truck fills on July 8 and a $60 charge posts on the 9th. It is that fill's for certain only when no other truck can have been filled unseen.
  describe('a charge is not given to one truck for certain while another can have been filled unseen', () => {
    const other = { imei: 'fx-fill-2' };
    const logged = (day) => noGauge(day, { vehicle_id: other.imei });
    beforeEach(async () => {
      await begin();
      await fill('2031-07-08');
      await end();
      await charge('2031-07-09', 60);
    });
    const verdict = async () => { const found = await read(); return [found.fills.find(({ day }) => day === '2031-07-08').status, found.charges[0].status]; };

    test('the other is read all along: certain', async () => {
      await trip('2031-06-20', 50, other);
      await trip('2031-07-30', 45, other);
      expect(await verdict()).toEqual(['matched', 'matched']);
    });

    test.each([
      ['before its first reading, though it has no trip yet', () => trip('2031-07-10', 50, other), 'unknown'],
      ['before its first reading, with a later one', async () => { await trip('2031-07-10', 50, other); await trip('2031-08-10', 45, other); }, 'unknown'],
      ['after its last reading, on the same day', () => trip('2031-07-09', 50, other), 'waiting'],
      ['after its last reading, parked for weeks', () => trip('2031-06-20', 50, other), 'waiting'],
      ['on a logged trip between two readings', async () => { await trip('2031-07-01', 50, other); await logged('2031-07-08'); await trip('2031-07-10', 40, other); await trip('2031-08-10', 35, other); }, 'unknown'],
      ['on a trip that is not in the log: it stands somewhere else', async () => { await trip('2031-07-01', 50, other); await trip('2031-07-10', 40, { ...other, from: STATION }); await trip('2031-08-10', 35, other); }, 'unknown'],
      ['while the tracker had no signal', async () => { await trip('2031-07-01', 50, other); await trip('2031-07-10', 40, { ...other, from: NO_SIGNAL }); await trip('2031-08-10', 35, other); }, 'unknown'],
      ['on trips that are not in the log: it is back in its place with much less gas', async () => { await trip('2031-07-01', 90, other); await trip('2031-07-10', 40, { ...other, burned: 0.5 }); await trip('2031-08-10', 35, other); }, 'unknown'],
      ['under a long trip whose gallons are not on file', async () => { await trip('2031-07-01', 50, other); await trip('2031-07-10', 50, { ...other, burned: null, miles: 60 }); await trip('2031-08-10', 45, other); }, 'unknown'],
      ['in a gap where a fill of its own shows', async () => { await trip('2031-07-01', 50, other); await trip('2031-07-10', 90, { ...other, from: STATION }); await trip('2031-08-10', 45, other); }, 'unknown'],
      ['at any time: it has trips and never a reading', () => logged('2031-07-25'), 'unknown'],
      ['at any time, with a third truck that is read all along', async () => { await trip('2031-06-20', 50, { imei: 'fx-fill-3' }); await trip('2031-08-10', 45, { imei: 'fx-fill-3' }); await logged('2031-06-25'); }, 'unknown'],
    ])('%s', async (_when, rest, status) => {
      await rest();
      expect(await verdict()).toEqual(['unknown', status]);
    });

    test('a hop across the yard with no gallons on file hides no fill', async () => {
      await trip('2031-06-20', 50, other);
      await trip('2031-07-08', 50, { ...other, burned: null, miles: 0.1 });
      await trip('2031-08-10', 45, other);
      expect(await verdict()).toEqual(['matched', 'matched']);
    });
  });

  test('nothing kept yet: no fills, and no charge is called a store purchase', async () => {
    await charge('2031-07-09', 60);
    expect(await read()).toEqual({ since: null, fills: [], charges: [] });
  });

  test('reading changes no charge', async () => {
    await begin();
    await fill('2031-07-08');
    await end();
    await charge('2031-07-09', 60);
    await charge('2031-07-20', 24);
    const before = await trx('bank_transactions').orderBy('id');
    await read();
    expect(await trx('bank_transactions').orderBy('id')).toEqual(before);
  });

  describe('GET /admin/mileage/fill-ups', () => {
    let server;
    const get = async (query) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/fill-ups${query}`);
      return { status: res.status, body: await res.json() };
    };
    beforeAll((done) => { server = express().use(require('../routes/admin-mileage')).listen(0, '127.0.0.1', done); });
    afterAll((done) => { server.close(done); });
    beforeEach(async () => {
      await begin();
      await fill('2031-07-08');
      await end();
      await charge('2031-07-09', 60);
    });

    test('the office gets the fills and their charges', async () => {
      const { status, body } = await get('?from=2031-07-01&to=2031-07-31');
      expect(status).toBe(200);
      expect(body.fills[0].charge.cost).toBe(60);
    });

    test('a technician gets no charge at all', async () => {
      mockRole = 'technician';
      const { status, body } = await get('?from=2031-07-01&to=2031-07-31');
      expect(status).toBe(403);
      expect(JSON.stringify(body)).not.toMatch(/SHELL|60|charge/);
    });

    test.each(['?from=2031-07-40&to=2031-07-31', '?from=2031-08-01&to=2031-07-01', '?to=soon'])('%s is refused', async (query) => {
      expect((await get(query)).status).toBe(400);
    });

    test('no days asked: the last 90', async () => {
      expect(await get('')).toMatchObject({ status: 200, body: { fills: [] } });
    });
  });
});
