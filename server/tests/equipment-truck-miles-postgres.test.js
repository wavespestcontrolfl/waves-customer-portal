// A truck's miles on real PostgreSQL: the nightly Bouncie read, a trip logged late, and
// the migration that retires the undecided Maverick. Every row is made here and removed after.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const logger = require('../services/logger');

postgres('truck miles on PostgreSQL', () => {
  let db;
  let mileage;
  let maintenance;
  const ids = [];
  const techIds = [];
  const tag = randomUUID().slice(0, 8).toUpperCase();

  beforeAll(() => {
    db = require('../models/db');
    mileage = require('../services/bouncie-mileage');
    maintenance = require('../services/equipment-maintenance');
  });
  beforeEach(() => jest.clearAllMocks());
  afterEach(async () => {
    await db('equipment').whereIn('id', ids.splice(0)).del();
    await db('technicians').whereIn('id', techIds.splice(0)).del();
  });
  afterAll(() => db.destroy());

  async function truck(patch = {}) {
    const [row] = await db('equipment')
      .insert({ name: `Synthetic truck ${tag}`, category: 'vehicle', status: 'active', current_miles: 47500, ...patch })
      .returning('*');
    ids.push(row.id);
    return row;
  }
  async function tech(imei) {
    const [row] = await db('technicians').insert({ name: `Synthetic tech ${tag}`, bouncie_imei: imei }).returning('id');
    techIds.push(row.id);
    return row.id;
  }
  const milesOf = async ({ id }) => (await db('equipment').where({ id }).first('current_miles')).current_miles;

  test('each tracker saves its odometer on the truck with its VIN, and leaves the edit version alone', async () => {
    const one = await truck({ vin: `VINONE${tag}` });
    const two = await truck({ vin: `VINTWO${tag}`, current_miles: null });
    await mileage.saveTruckMiles([
      { imei: `a-${tag}`, vin: `vinone${tag}`, odometer: 61234.9 },
      { imei: `b-${tag}`, vin: `VINTWO${tag}`, odometer: 812 },
    ]);
    expect(await milesOf(one)).toBe(61234);
    expect(await milesOf(two)).toBe(812);
    const { updated_at: after } = await db('equipment').where({ id: one.id }).first('updated_at');
    expect(after).toEqual(one.updated_at);
  });

  test('a truck with no VIN is found through the technician the tracker is set up for', async () => {
    const row = await truck({ assigned_to: await tech(`c-${tag}`) });
    await mileage.saveTruckMiles([{ imei: `c-${tag}`, vin: `VINANY${tag}`, odometer: 50010 }]);
    expect(await milesOf(row)).toBe(50010);
  });

  test('a sold or lost truck still assigned to the technician never takes the miles of the live one', async () => {
    const assigned_to = await tech(`h-${tag}`);
    const gone = [await truck({ assigned_to, status: 'sold' }), await truck({ assigned_to, status: 'lost' })];
    const live = await truck({ assigned_to });
    await mileage.saveTruckMiles([{ imei: `h-${tag}`, vin: `VINNEW${tag}`, odometer: 50020 }]);
    expect(await Promise.all([...gone, live].map(milesOf))).toEqual([47500, 47500, 50020]);
  });

  test("another car's tracker never writes on a truck with a different VIN", async () => {
    const row = await truck({ vin: `VINREAL${tag}`, assigned_to: await tech(`d-${tag}`) });
    await mileage.saveTruckMiles([{ imei: `d-${tag}`, vin: `VINOTHER${tag}`, odometer: 9 }]);
    expect(await milesOf(row)).toBe(47500);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  test('two trackers that lead to one truck save nothing', async () => {
    const row = await truck({ vin: `e-${tag}`, serial_number: `f-${tag}` });
    await mileage.saveTruckMiles([{ imei: `e-${tag}`, odometer: 100 }, { imei: `f-${tag}`, odometer: 200 }]);
    expect(await milesOf(row)).toBe(47500);
  });

  test('no odometer reading changes nothing', async () => {
    const row = await truck({ vin: `VINNONE${tag}` });
    await mileage.saveTruckMiles([{ imei: `g-${tag}`, vin: `VINNONE${tag}`, odometer: null }]);
    expect(await milesOf(row)).toBe(47500);
  });

  // Every trip end arrives twice, as { odometer, tripNumber } and as { odometer } alone.
  const tripEnd = (imei, vin, end, verified = true) => db('bouncie_webhook_log').insert({
    event_type: 'trip-end', vehicle_imei: imei, webhook_verified: verified, payload: JSON.stringify({ vin, imei, eventType: 'tripEnd', end }),
  });

  test('the newest numbered trip end wins over the low vehicle list; the copy without a number is never used', async () => {
    const [imei, vin] = [`i-${tag}`, `VINDASH${tag}`];
    const row = await truck({ vin });
    try {
      // The older trip is delivered last.
      await tripEnd(imei, vin, { odometer: 48010.6, tripNumber: 2, timestamp: '2026-12-26T12:00:00.000Z' });
      await tripEnd(imei, vin, { odometer: 47900.2, tripNumber: 1, timestamp: '2026-12-26T11:00:00.000Z' });
      await tripEnd(imei, vin, { odometer: 99000, timestamp: '2026-12-26T13:00:00.000Z' });
      await tripEnd(imei, `OTHER${tag}`, { odometer: 98000, tripNumber: 3, timestamp: '2026-12-26T13:00:00.000Z' });
      await tripEnd(imei, vin, { odometer: 97000, tripNumber: 4, timestamp: '2026-12-26T13:00:00.000Z' }, false);
      await mileage.saveTruckMiles([{ imei, vin, odometer: 47650 }]);
      expect(await milesOf(row)).toBe(48010);
      await mileage.saveTruckMiles([{ imei, vin, odometer: null }]);
      expect(await milesOf(row)).toBe(48010);
      await mileage.saveTruckMiles([{ imei, vin, odometer: 48100 }]);
      expect(await milesOf(row)).toBe(48100);
      expect((await db('equipment').where({ id: row.id }).first('updated_at')).updated_at).toEqual(row.updated_at);
    } finally {
      await db('bouncie_webhook_log').where({ vehicle_imei: imei }).del();
    }
  });

  test('a trip logged late never lowers the miles; a newer one raises them', async () => {
    const row = await truck();
    const trip = (logDate, odometerStart, odometerEnd) => maintenance.logMileage({ vehicleId: row.id, logDate, odometerStart, odometerEnd });
    await trip('2031-01-02', 40000, 40050);
    expect(await milesOf(row)).toBe(47500);
    await trip('2031-01-03', 47500, 47620);
    expect(await milesOf(row)).toBe(47620);
  });

  test('the migration retires the Maverick, and only one that no tool rides on', async () => {
    const migration = require('../models/migrations/20261224010000_retire_undecided_maverick');
    const name = 'Ford Maverick XL 2.5L Hybrid FWD';
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const add = async (patch) => (await trx('equipment').insert({ name, category: 'vehicle', status: 'active', ...patch }).returning('id'))[0].id;
      const undecided = await add();
      const loaded = await add();
      const transit = await add({ name: 'Ford Transit 250 AWD' });
      await add({ name: `Synthetic ladder ${tag}`, category: 'tool', assigned_vehicle_id: loaded });
      await migration.up(trx);
      const status = async (id) => (await trx('equipment').where({ id }).first('status')).status;
      expect(await status(undecided)).toBe('retired');
      expect(await status(loaded)).toBe('active');
      expect(await status(transit)).toBe('active');
      expect(await trx('audit_log').where({ resource_id: undecided }).first('action')).toBeTruthy();
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
