'use strict';

// Real PostgreSQL: how long a service being booked runs at one home. Made-up homes, all rolled back.
const SKIP = !process.env.DATABASE_URL;
const describePg = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const { homeServiceMinutes } = require('../services/scheduling/home-minutes');

describePg('minutes at the home being booked (PostgreSQL)', () => {
  const check = { name: 'Termite Bait Station Service', service_key: 'termite_bait', default_duration_minutes: 60 };
  const [customerId, main, rental] = [randomUUID(), randomUUID(), randomUUID()];
  let trx;

  beforeAll(async () => {
    trx = await db.transaction();
    const home = { address_line1: '100 Example Ct', city: 'Parrish', state: 'FL', zip: '34219' };
    await trx('customers').insert({ id: customerId, first_name: 'Pat', last_name: 'Sampleton', phone: '9415550100', ...home });
    await trx('customer_properties').where({ customer_id: customerId }).del();
    await trx('customer_properties').insert([
      { id: main, customer_id: customerId, is_primary: true, active: true, ...home },
      { id: rental, customer_id: customerId, is_primary: false, active: true, ...home, address_line1: '200 Example Way', linear_ft_perimeter: 288 },
    ]);
  });
  afterAll(async () => { await trx?.rollback(); await db.destroy(); });

  const stations = (count) => trx('termite_stations').insert(Array.from({ length: count }, (_, i) => ({
    customer_id: customerId, station_number: 100 + i, program: 'termite', geometry_image: '{}', created_at: '2020-01-01',
  })));
  const at = async (home, service = check) => (await homeServiceMinutes(trx, [service], home))[0];

  test('no count for the home keeps the length in Services', async () => {
    expect(await at({ customerId, propertyId: main })).toBe(60);
    expect(await at({})).toBe(60);
  });

  test('288 feet of wall is 15 stations at 20 feet, so 75 minutes', async () => {
    expect(await at({ customerId, propertyId: rental })).toBe(75);
  });

  test('the home map counts first: 16 stations are 80 minutes, and only at the home that has them', async () => {
    await stations(16);
    expect(await at({ customerId, propertyId: main })).toBe(80);
    expect(await at({ customerId })).toBe(80);
    expect(await at({ customerId, propertyId: rental })).toBe(75);
    expect(await at({ customerId: randomUUID(), propertyId: main })).toBe(60);
  });

  test('several services at one home are answered together, and the home is read once', async () => {
    const reads = [];
    const note = ({ sql }) => reads.push(sql);
    trx.on('query', note);
    const pest = { name: 'Quarterly Pest Control Service', default_duration_minutes: 45 };
    const yearly = { ...check, name: 'Annual Termite Active Bait Station Service' };
    expect(await homeServiceMinutes(trx, [check, pest, yearly], { customerId, propertyId: main })).toEqual([80, 45, 80]);
    trx.off('query', note);
    expect(reads.filter((sql) => sql.includes('"termite_stations"'))).toHaveLength(1);
  });

  test('a small home keeps the hour, and no other service changes', async () => {
    await trx('termite_stations').where({ customer_id: customerId }).where('station_number', '>=', 110).del();
    expect(await at({ customerId, propertyId: main })).toBe(60);
    for (const name of ['Quarterly Pest Control Service', 'Termite Bait Station Cartridge Replacement Service', 'Termite Installation Setup Service']) {
      expect(await at({ customerId, propertyId: rental }, { name, default_duration_minutes: 45 })).toBe(45);
    }
  });
});
