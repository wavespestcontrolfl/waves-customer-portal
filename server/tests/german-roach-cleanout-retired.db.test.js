/**
 * The German roach cleanout is sold as Cockroach Treatment (owner 2026-12-27): nobody new may book the old row, and whoever
 * has one on the books or lately done still gets the rest of its visits. Real service-library queries on PostgreSQL, synthetic data.
 */
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');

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
    await db('customers').insert({ id: customerId, first_name: 'Test', last_name: 'Roach', phone: testPhone() });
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
  test('one booked by typing its name, alone or added to another visit, lets the rest of its visits be booked', async () => {
    const typed = { service_id: null, service_key_snapshot: null };
    await visit(typed);
    expect(await refused()).toEqual([]);
    await db('scheduled_services').where({ customer_id: customerId }).update({ service_type: 'General Pest Control' });
    expect(await refused()).toEqual(['german_roach']);
    const { id } = await db('scheduled_services').where({ customer_id: customerId }).first('id');
    await db('scheduled_service_addons').insert({ scheduled_service_id: id, service_name: 'German Roach Cleanout Service' });
    expect(await refused()).toEqual([]);
  });
  test.each([['cancelled', { status: 'cancelled' }], ['done a year ago', { scheduled_date: etDateString(addETDays(new Date(), -365)) }]])('one %s does not', async (_name, over) => {
    await visit(over);
    expect(await refused()).toEqual(['german_roach']);
  });
});
