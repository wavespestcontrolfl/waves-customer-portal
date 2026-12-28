/**
 * The German roach cleanout is sold as Cockroach Treatment (owner 2026-12-27): nobody new may book the old row, and whoever
 * has one on the books or lately done still gets the rest of its visits. Real service-library queries on PostgreSQL, synthetic data.
 */
const { randomUUID } = require('crypto');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('booking a German roach cleanout', () => {
  const db = require('../models/db');
  const { getServices, retiredServicesNotHeldBy } = require('../services/service-library');
  const { addETDays, etDateString } = require('../utils/datetime-et');
  let customerId; let cleanout; let treatment;

  const refused = async (serviceId = cleanout.id) => (await retiredServicesNotHeldBy({ customerId, serviceIds: [serviceId] })).map((row) => row.service_key);
  const visit = (over = {}) => db('scheduled_services').insert({
    id: randomUUID(), customer_id: customerId, service_id: cleanout.id, service_type: cleanout.name, status: 'completed',
    scheduled_date: etDateString(addETDays(new Date(), -14)), ...over,
  });

  beforeEach(async () => {
    customerId = randomUUID();
    await db('customers').insert({ id: customerId, first_name: 'Test', last_name: 'Roach', phone: `+1941${String(Date.now()).slice(-7)}` });
    [cleanout, treatment] = await Promise.all(['german_roach', 'cockroach_control'].map((key) => db('services').where({ service_key: key }).first()));
  });
  afterEach(async () => {
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });
  afterAll(() => db.destroy());

  test('a new customer cannot be booked for one, by row or by name, and can for the Cockroach Treatment', async () => {
    expect(await refused()).toEqual(['german_roach']);
    expect((await retiredServicesNotHeldBy({ customerId, serviceTypes: ['German Roach Cleanout Service'] })).map((row) => row.service_key)).toEqual(['german_roach']);
    expect(await refused(treatment.id)).toEqual([]);
    const offered = (await getServices({ sellable: true, sellableCustomerId: customerId, limit: 500 })).services.map((row) => row.service_key);
    expect(offered).toContain('cockroach_control');
    expect(offered).not.toContain('german_roach');
  });
  test.each([['done two weeks ago', {}], ['booked ahead', { status: 'confirmed', scheduled_date: etDateString(addETDays(new Date(), 5)) }]])('one %s lets the rest of its visits be booked', async (_name, over) => {
    await visit(over);
    expect(await refused()).toEqual([]);
  });
  test.each([['cancelled', { status: 'cancelled' }], ['done a year ago', { scheduled_date: etDateString(addETDays(new Date(), -365)) }]])('one %s does not', async (_name, over) => {
    await visit(over);
    expect(await refused()).toEqual(['german_roach']);
  });
});
