'use strict';

/**
 * Visit times against real migrated PostgreSQL: the spreader months are the live lawn program's own, and a visit finds its home's
 * ground floor, the distance around it, its bait stations and a pest visit on the same stop. Synthetic records, rolled back.
 */
const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { SPREADER_MONTHS } = require('../services/scheduling/lawn-visit-method');
const { plannedWorkMinutes } = require('../services/scheduling/planning-minutes');
const { attachPropertySizing, attachAddOnVisits } = require('../services/property-sizing-sync');
const { addressKey } = require('../services/property-lookup/lookup-cache');

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('visit times against migrated PostgreSQL', () => {
  let database;
  let trx;
  const DATE = '2040-04-10';
  const HOME = { address_line1: '100 Sample Pine Way', city: 'Bradenton', state: 'FL', zip: '34205' };

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => database.destroy());
  const savedGate = process.env.GATE_LAWN_V13;
  beforeEach(async () => { process.env.GATE_LAWN_V13 = 'true'; trx = await database.transaction(); });
  afterEach(() => {
    if (savedGate === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = savedGate;
    return trx.rollback();
  });

  async function home({ property = {}, lookup = null } = {}) {
    const customerId = randomUUID();
    const propertyId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Home', phone: testPhone() });
    await trx('customer_properties').insert({ id: propertyId, customer_id: customerId, is_primary: true, ...HOME, ...property });
    if (lookup) {
      const { hash, normalizedAddress } = addressKey(`${HOME.address_line1}, ${HOME.city}, ${HOME.state}, ${HOME.zip}`);
      await trx('property_lookups').insert({ address_hash: hash, normalized_address: normalizedAddress,
        enriched_snapshot: JSON.stringify(lookup.snapshot), property_record: JSON.stringify(lookup.record) });
    }
    const visit = (service_type) => ({ id: randomUUID(), customer_id: customerId, property_id: propertyId, scheduled_date: DATE, service_type, status: 'pending', is_recurring: true });
    return { customerId, visit };
  }
  const sized = async (row) => { await attachPropertySizing(trx, [row]); return row.property_sizing; };
  const LOOKUP = {
    snapshot: { footprintSqFt: 2150, propertyType: 'Single Family' },
    record: { _source: 'county', propertyType: 'Single Family', _parcel: { paoParcelId: 'P-1', polygon: [[1, 2]] }, _countyWalls: { ok: true, parcelId: 'P-1', wallsFt: 231 } },
  };

  test('every grass spreads in the same months, the ones the visit times use', async () => {
    const { V13_VERSION } = require('../models/migrations/20261005120000_lawn_protocol_v13_staged');
    const rows = await trx('lawn_protocol_windows as w').join('lawn_protocols as p', 'p.id', 'w.lawn_protocol_id')
      .where('p.version', V13_VERSION).where('w.production_mode', 'spreader_plus_spot_backpack').select('p.protocol_key', 'w.month');
    const months = {};
    for (const { protocol_key: key, month } of rows) (months[key] ??= new Set()).add(Number(month));
    expect(Object.keys(months).length).toBeGreaterThanOrEqual(3);
    for (const [key, found] of Object.entries(months)) expect([key, [...found].sort((a, b) => a - b)]).toEqual([key, SPREADER_MONTHS]);
  });

  test('a pest visit takes the ground floor and county wall length the property lookup kept', async () => {
    const { visit } = await home({ lookup: LOOKUP });
    expect(await sized(visit('Quarterly Pest Control Service'))).toMatchObject({ groundSqFt: 2150, perimeterFt: 231 });
  });

  const TERMITE = 'Termite Bait Station Service';
  const station = (customerId, number, extra = {}) => trx('termite_stations').insert({ customer_id: customerId, program: 'termite', station_number: number, geometry_image: '{}',
    created_at: '2039-01-01T12:00:00Z', ...extra });

  test('a termite check counts the stations on the home map, never the rodent or retired ones', async () => {
    const { customerId, visit } = await home({ lookup: LOOKUP });
    for (const number of [1, 2, 3]) await station(customerId, number);
    await station(customerId, 4, { is_active: false, retired_at: '2039-06-01T12:00:00Z' });
    await station(customerId, 5, { program: 'rodent' });
    const row = visit(TERMITE);
    expect((await sized(row)).termiteStations).toBe(3);
    expect(plannedWorkMinutes({ ...row, preserveCapacity: true })).toBe(15);
  });

  test('with no map, a termite check counts one station every 20 feet of wall', async () => {
    const { visit } = await home({ lookup: LOOKUP });
    const row = visit(TERMITE);
    expect((await sized(row)).termiteStations).toBe(13); // (231 + 12) / 20
    expect(plannedWorkMinutes({ ...row, preserveCapacity: true })).toBe(65);
  });

  test('with no wall measured, a termite check works the wall out from the ground floor, as the quote does', async () => {
    const { visit } = await home({ lookup: { ...LOOKUP, record: { ...LOOKUP.record, _countyWalls: undefined } } });
    expect((await sized(visit(TERMITE))).termiteStations).toBe(13); // 232 ft
  });

  test('another property of the customer never takes the main home map, and a home with no size stays at 1 hour', async () => {
    const { customerId, visit } = await home({ property: { is_primary: false } });
    await station(customerId, 1);
    const row = visit(TERMITE);
    expect((await sized(row))?.termiteStations).toBeUndefined();
    expect(plannedWorkMinutes({ ...row, preserveCapacity: true })).toBe(60);
  });

  test('the service limits are 15 minutes to 1.5 hours, and a row staff changed is left alone', async () => {
    const migration = require('../models/migrations/20270101080000_termite_bait_check_limits');
    const row = () => trx('services').where({ service_key: 'termite_bait' }).first('min_duration_minutes', 'default_duration_minutes', 'max_duration_minutes');
    expect(await row()).toMatchObject({ min_duration_minutes: 15, max_duration_minutes: 90 });
    await migration.down(trx);
    expect(await row()).toMatchObject({ min_duration_minutes: 120, max_duration_minutes: 300 });
    await migration.up(trx);
    expect(await row()).toMatchObject({ min_duration_minutes: 15, max_duration_minutes: 90 });
    await trx('services').where({ service_key: 'termite_bait' }).update({ min_duration_minutes: 20 });
    await migration.down(trx);
    expect((await row()).min_duration_minutes).toBe(20);
  });

  test('wall lengths kept for another parcel are not used', async () => {
    const { visit } = await home({ lookup: { ...LOOKUP, record: { ...LOOKUP.record, _countyWalls: { ok: true, parcelId: 'P-2', wallsFt: 999 } } } });
    const sizing = await sized(visit('Quarterly Pest Control Service'));
    expect(sizing.groundSqFt).toBe(2150);
    expect(sizing.perimeterFt).toBeUndefined();
  });

  test('a measured distance on the property beats the county one', async () => {
    const { visit } = await home({ property: { linear_ft_perimeter: 260 }, lookup: LOOKUP });
    expect(await sized(visit('Quarterly Pest Control Service'))).toMatchObject({ perimeterFt: 260 });
  });

  test('a condo keeps the flat time: its building is not one the technician walks around', async () => {
    const { visit } = await home({ property: { property_type: 'condo_ground', linear_ft_perimeter: 600 }, lookup: LOOKUP });
    const sizing = await sized(visit('Quarterly Pest Control Service'));
    expect([sizing?.perimeterFt, sizing?.groundSqFt]).toEqual([undefined, undefined]);
  });

  test('a bait visit counts the home\'s active rodent stations and sees a pest visit on the same stop', async () => {
    const { customerId, visit } = await home();
    const station = (n, extra = {}) => ({ customer_id: customerId, station_number: n, program: 'rodent', geometry_image: JSON.stringify({ x: 1, y: 1 }), ...extra });
    await trx('termite_stations').insert([station(1), station(2), station(3), station(4, { is_active: false }), station(5, { program: 'termite' })]);
    const bait = visit('Quarterly Rodent Bait Station Service');
    expect(await sized({ ...bait })).toMatchObject({ baitStations: 3, baitWithPest: false });
    const pest = visit('Quarterly Pest Control Service');
    await trx('scheduled_services').insert(pest);
    expect(await sized({ ...bait })).toMatchObject({ baitStations: 3, baitWithPest: true });
    await trx('scheduled_services').where({ id: pest.id }).update({ status: 'cancelled' });
    expect(await sized({ ...bait })).toMatchObject({ baitWithPest: false });
  });

  test('a second property goes by its own quote and visits, not the main home\'s station map', async () => {
    const { customerId, visit } = await home();
    const second = randomUUID();
    await trx('customer_properties').insert({ id: second, customer_id: customerId, is_primary: false, ...HOME, address_line1: '900 Other Oak Way' });
    await trx('termite_stations').insert([1, 2, 3].map((n) => ({ customer_id: customerId, station_number: n, program: 'rodent', geometry_image: JSON.stringify({ x: 1, y: 1 }), created_at: '2020-01-05T15:00:00Z' })));
    const bait = visit('Quarterly Rodent Bait Station Service');
    expect(await sized({ ...bait })).not.toHaveProperty('baitInstall');
    const there = await sized({ ...bait, property_id: second });
    expect(there).toMatchObject({ baitInstall: true });
    expect(there.baitStations).toBeUndefined();
  });

  test('a pest visit by another technician that day is not the same stop', async () => {
    const { visit } = await home();
    const [first, second] = [randomUUID(), randomUUID()];
    await trx('technicians').insert([{ id: first, name: 'Synthetic One' }, { id: second, name: 'Synthetic Two' }]);
    const bait = { ...visit('Quarterly Rodent Bait Station Service'), technician_id: first };
    const pest = { ...visit('Quarterly Pest Control Service'), technician_id: second };
    await trx('scheduled_services').insert([bait, pest]);
    expect(await sized({ ...bait })).toMatchObject({ baitWithPest: false });
    await trx('scheduled_services').where({ id: pest.id }).update({ technician_id: first });
    // A technician being tried for the bait visit is the one that counts.
    expect(await sized({ ...bait, technician_id: second })).toMatchObject({ baitWithPest: false });
    // A locked route read carries no date.
    const { scheduled_date: _date, ...undated } = bait;
    expect(await sized(undated)).toMatchObject({ baitWithPest: true });
    // The stored visit says who has it, even when the row at hand does not.
    const { technician_id: _technician, ...unnamed } = bait;
    expect(await sized(unnamed)).toMatchObject({ baitWithPest: true });
  });

  test('a past bait visit counts the stations that were there that day', async () => {
    const { customerId, visit } = await home();
    const station = (n, extra) => ({ customer_id: customerId, station_number: n, program: 'rodent', geometry_image: JSON.stringify({ x: 1, y: 1 }), ...extra });
    await trx('termite_stations').insert([
      station(1, { created_at: '2020-01-05T15:00:00Z' }),
      station(2, { created_at: '2020-01-05T15:00:00Z', is_active: false, retired_at: '2022-01-05T15:00:00Z' }),
      station(3, { created_at: '2023-01-05T15:00:00Z' }),
      station(4, { created_at: '2023-01-05T15:00:00Z' }),
    ]);
    const bait = visit('Quarterly Rodent Bait Station Service');
    expect(await sized({ ...bait, scheduled_date: '2021-06-10' })).toMatchObject({ baitStations: 2 });
    expect(await sized({ ...bait })).toMatchObject({ baitStations: 3 });
  });

  test('a lawn visit takes spreader or sprayer from its stored pattern, whatever its name says', async () => {
    const { visit } = await home({ property: { property_sqft: 5000 } });
    const lawn = { ...visit('Lawn Care Service'), scheduled_date: '2040-03-20' };
    await trx('scheduled_services').insert({ ...lawn, recurring_pattern: 'lawn_rounds_9' });
    expect(await sized({ ...lawn })).toMatchObject({ lawnPattern: 'lawn_rounds_9', lawnDate: '2040-03-20' });
    await trx('scheduled_services').where({ id: lawn.id }).update({ recurring_pattern: 'monthly' });
    expect(await sized({ ...lawn })).toMatchObject({ lawnPattern: 'monthly' });
  });

  test('a shared-hour check sizes the day and the visit being tried, on the day it is tried', async () => {
    const { loadTechDayForSharedCheck } = require('../services/scheduling/shared-arrival-windows');
    const { visit } = await home({ property: { property_sqft: 5000 } });
    const techId = randomUUID();
    await trx('technicians').insert({ id: techId, name: 'Synthetic One' });
    const lawn = { ...visit('Monthly Lawn Care Service'), technician_id: techId, window_start: '09:00', window_end: '11:00' };
    await trx('scheduled_services').insert(lawn);
    const { id: _id, ...tried } = { ...lawn, scheduled_date: '2040-06-12' };
    const day = await loadTechDayForSharedCheck(trx, { dateStr: DATE, techId, candidateStop: { ...tried, id: '__candidate__' } });
    expect(day.stops.map((stop) => stop.property_sizing)).toEqual([expect.objectContaining({ turfSqFt: 5000, lawnDate: DATE })]);
    expect(day.candidate).toMatchObject({ scheduled_date: DATE, property_sizing: { turfSqFt: 5000, lawnDate: DATE } });
  });

  test('two units at one street address are two stops', async () => {
    const { visit } = await home();
    const unit = (service_type, line2) => ({ ...visit(service_type), property_id: null, service_address_line1: HOME.address_line1, service_address_line2: line2,
      service_address_city: HOME.city, service_address_zip: HOME.zip });
    const bait = unit('Quarterly Rodent Bait Station Service', 'Unit 1');
    const pest = unit('Quarterly Pest Control Service', 'Unit 2');
    await trx('scheduled_services').insert([bait, pest]);
    expect(await sized({ ...bait })).toMatchObject({ baitWithPest: false });
    await trx('scheduled_services').where({ id: pest.id }).update({ service_address_line2: 'Unit 1' });
    expect(await sized({ ...bait })).toMatchObject({ baitWithPest: true });
  });

  test('a footprint over a guessed single floor is not a ground floor; a counted one is', async () => {
    const snapshot = { ...LOOKUP.snapshot, footprintSqFt: 6000, homeSqFt: 6000, storiesSource: 'default' };
    const guessed = await home({ lookup: { ...LOOKUP, snapshot, record: { ...LOOKUP.record, _countyWalls: null } } });
    expect((await sized(guessed.visit('Quarterly Pest Control Service')))?.groundSqFt).toBeUndefined();
    await trx('property_lookups').where({ address_hash: addressKey(`${HOME.address_line1}, ${HOME.city}, ${HOME.state}, ${HOME.zip}`).hash })
      .update({ enriched_snapshot: JSON.stringify({ ...snapshot, storiesSource: 'verified' }) });
    expect(await sized(guessed.visit('Quarterly Pest Control Service'))).toMatchObject({ groundSqFt: 6000 });
  });

  test('the first bait visit at a home with no station on its map installs them, quoted or not', async () => {
    const { customerId, visit } = await home();
    const first = visit('Quarterly Rodent Bait Station Service');
    const next = { ...visit('Quarterly Rodent Bait Station Service'), scheduled_date: '2040-06-15' };
    await trx('scheduled_services').insert([first, next]);
    expect(await sized({ ...first })).toMatchObject({ baitInstall: true });
    expect((await sized({ ...next })).baitInstall).toBeUndefined();
    // Tried after its own booked day, it is still the first one.
    expect(await sized({ ...first, scheduled_date: '2040-05-01' })).toMatchObject({ baitInstall: true });
    const station = { customer_id: customerId, station_number: 1, program: 'rodent', geometry_image: JSON.stringify({ x: 1, y: 1 }) };
    // Stations put on the map the day of the visit are the ones it installed.
    await trx('termite_stations').insert({ ...station, created_at: '2040-04-10T15:00:00Z' });
    expect(await sized({ ...first })).toMatchObject({ baitInstall: true });
    await trx('termite_stations').where({ customer_id: customerId }).update({ created_at: '2039-01-10T15:00:00Z' });
    expect((await sized({ ...first })).baitInstall).toBeUndefined();
  });

  test('a service booked inside a visit is sized for the home and adds its own minutes, on every copy of the visit', async () => {
    const { visit } = await home({ lookup: LOOKUP });
    const [pest, next, plain] = ['2040-04-10', '2040-07-10', '2040-07-11'].map((scheduled_date) => ({ ...visit('Quarterly Pest Control Service'), scheduled_date }));
    await trx('scheduled_services').insert([pest, next, plain]);
    const line = (row, service_name) => ({ scheduled_service_id: row.id, service_name });
    await trx('scheduled_service_addons').insert([line(pest, 'Quarterly Rodent Bait Station Service'), line(next, 'Quarterly Rodent Bait Station Service'),
      line(next, 'Quarterly Mosquito Control Service'), line(next, 'Termite Bond Service (1-Year Term)')]);
    const rows = [{ ...pest }, { ...next }, { ...next, window_start: '13:00' }, { ...plain }];
    await attachPropertySizing(trx, rows);
    const saved = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    try {
      const alone = plannedWorkMinutes(rows[3]);
      // The first bait service installs the stations (30); the next one is a check beside its pest visit (12). Mosquito 30, the bond nothing.
      expect(rows.map((row) => plannedWorkMinutes(row) - alone)).toEqual([30, 42, 42, 0]);
      const flat = [{ ...pest }, { ...next }, { ...plain }];
      await attachAddOnVisits(trx, flat);
      expect(flat.map(plannedWorkMinutes)).toEqual([42, 72, 30]);
    } finally {
      if (saved === undefined) delete process.env.GATE_SCHEDULING_CAPACITY; else process.env.GATE_SCHEDULING_CAPACITY = saved;
    }
  });
});
