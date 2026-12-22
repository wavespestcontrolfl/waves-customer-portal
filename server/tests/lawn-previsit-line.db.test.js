// The lawn line of the 24-hour reminder read through the real queries on the migrated database. The fake knex of
// lawn-previsit-line.test.js hands back whatever it is told, so a column that does not exist passed there while every real
// home with a house number got no lawn line at all. Made-up customers, removed afterwards; self-skips without DATABASE_URL.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('crypto');

const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;

const NORMAL = 'Please keep sprinklers off tonight and tomorrow morning, unlock the gate, and keep Biscuit inside while we treat.';
const BEFORE = 'Please keep sprinklers off tomorrow morning, unlock the gate, and keep Biscuit inside while we treat.';
const DAY = 'Please unlock the gate and keep Biscuit inside while we treat.';
// One day a week in Manatee only: a home judged in any other county (or in none) reads the normal sentence.
const MANATEE_ONE_DAY = JSON.stringify({
  maxDaysPerWeek: 1, effectiveFrom: '2026-01-01', expiresOn: '2030-01-01', label: 'Test order', hoursNote: 'in allowed hours',
  coverage: { counties: ['Manatee'], partial: ['Charlotte'] },
});
// 2026-11-17 9:00 AM ET is a Tuesday: a house number ending 2 or 3 waters that day, 0 or 1 the day before.
const TUESDAY = new Date('2026-11-17T14:00:00.000Z');

suite('lawnPrevisitLineForVisit on the real schema', () => {
  const saved = { gate: process.env.GATE_LAWN_PREVISIT_LINE, policy: process.env.IRRIGATION_RESTRICTION_POLICY };
  const customers = [];
  let db;
  let logger;
  let lawnPrevisitLineForVisit;

  beforeAll(() => {
    db = require('../models/db');
    logger = require('../services/logger');
    ({ lawnPrevisitLineForVisit } = require('../services/lawn-previsit-line'));
  });
  beforeEach(() => {
    process.env.GATE_LAWN_PREVISIT_LINE = 'true';
    process.env.IRRIGATION_RESTRICTION_POLICY = MANATEE_ONE_DAY;
    logger.warn.mockClear();
  });
  afterAll(async () => {
    for (const table of ['scheduled_services', 'property_preferences', 'customer_turf_profiles', 'customer_properties']) {
      await db(table).whereIn('customer_id', customers).del();
    }
    await db('customers').whereIn('id', customers).del();
    for (const [key, value] of [['GATE_LAWN_PREVISIT_LINE', saved.gate], ['IRRIGATION_RESTRICTION_POLICY', saved.policy]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await db.destroy();
  });

  async function lineFor({ line1, city = 'Bradenton', zip = '34205', turfCounty = null, movedAt = null, confirmed = [] }) {
    const customerId = randomUUID();
    customers.push(customerId);
    await db('customers').insert({
      id: customerId, first_name: 'Lawn', last_name: 'Fixture', address_line1: line1, city, zip,
      phone: `+1555${String(parseInt(customerId.slice(0, 6), 16) % 10000000).padStart(7, '0')}`,
    });
    await db('property_preferences').insert({
      customer_id: customerId, pets_structured: JSON.stringify([{ name: 'Biscuit', type: 'dog' }]),
      irrigation_home_changed_at: movedAt, irrigation_confirmed_fields: JSON.stringify(confirmed),
    });
    await db('customer_turf_profiles').insert({ customer_id: customerId, active: true, county: turfCounty });
    const [visit] = await db('scheduled_services').insert({
      customer_id: customerId, scheduled_date: '2026-11-17', service_type: 'Every 6 Weeks Lawn Care Service',
    }).returning('id');
    const line = await lawnPrevisitLineForVisit({ scheduledServiceId: visit.id, customerId, apptTime: TUESDAY });
    // A swallowed query error also returns a string; no home here may reach the text through one.
    expect(logger.warn).not.toHaveBeenCalled();
    return line;
  }

  test.each([
    ['another weekday: the normal sentence', { line1: '1204 Example Loop' }, NORMAL],
    ['the visit day is the watering day', { line1: '1203 Example Loop' }, DAY],
    ['the day before is the watering day', { line1: '1201 Example Loop' }, BEFORE],
    ['the county comes from the lawn profile when the ZIP straddles two', { line1: '1203 Example Loop', city: 'Sarasota', zip: '34243', turfCounty: 'Manatee' }, DAY],
    ['a ZIP that straddles two counties and no profile county', { line1: '1203 Example Loop', city: 'Sarasota', zip: '34243' }, NORMAL],
  ])('%s', async (_label, home, expected) => {
    expect(await lineFor(home)).toBe(expected);
  });

  test('no order in force: the normal sentence, whatever the house number', async () => {
    process.env.IRRIGATION_RESTRICTION_POLICY = 'none';
    expect(await lineFor({ line1: '1203 Example Loop' })).toBe(NORMAL);
    expect(await lineFor({ line1: '1201 Example Loop' })).toBe(NORMAL);
  });

  describe('a customer who moved, with the former home\'s county still on the lawn profile', () => {
    const movedAt = new Date('2026-10-20T12:00:00.000Z');

    test('out of the covered county: the old county is never used', async () => {
      expect(await lineFor({ line1: '1203 Example Loop', city: 'Venice', zip: '34285', turfCounty: 'Manatee', movedAt })).toBe(NORMAL);
      expect(await lineFor({ line1: '1203 Example Loop', city: 'Venice', zip: '34285', turfCounty: 'Manatee', movedAt, confirmed: ['turf_county'] })).toBe(NORMAL);
    });

    test('to a ZIP that straddles two counties: the profile county counts only once re-confirmed', async () => {
      const home = { line1: '1203 Example Loop', city: 'Sarasota', zip: '34243', turfCounty: 'Manatee', movedAt };
      expect(await lineFor(home)).toBe(NORMAL);
      expect(await lineFor({ ...home, confirmed: ['turf_county'] })).toBe(DAY);
    });

    test('into the covered county: the current address decides', async () => {
      expect(await lineFor({ line1: '1203 Example Loop', turfCounty: 'Sarasota', movedAt })).toBe(DAY);
    });
  });
});
