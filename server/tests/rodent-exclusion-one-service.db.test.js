/**
 * Rodent Exclusion is sold on its own; the old "Exclusion & Trapping" is not (owner 2026-12-27). Its name reads like the old
 * one's key, so the booking check must refuse one and allow the other. Real service-library queries on PostgreSQL.
 */
const { randomUUID } = require('crypto');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('booking rodent exclusion', () => {
  const db = require('../models/db');
  const { getServices, retiredServicesNotHeldBy } = require('../services/service-library');
  const customerId = randomUUID();
  const refused = async (what) => (await retiredServicesNotHeldBy({ customerId, ...what })).map((row) => row.service_key);
  afterAll(() => db.destroy());

  test.each(['Rodent Exclusion', 'rodent exclusion', 'Rodent Exclusion Service', 'Rodent Trapping'])('"%s" can be booked by name', async (name) => {
    expect(await refused({ serviceTypes: [name] })).toEqual([]);
  });
  test.each(['Rodent Exclusion & Trapping Service', 'rodent exclusion and trapping', 'rodent_exclusion'])('"%s" cannot', async (name) => {
    expect(await refused({ serviceTypes: [name] })).toEqual(['rodent_exclusion']);
  });
  test('the list offers the exclusion and the trapping, not the two in one', async () => {
    const old = await db('services').where({ service_key: 'rodent_exclusion' }).first('id');
    expect(await refused({ serviceIds: [old.id] })).toEqual(['rodent_exclusion']);
    const offered = (await getServices({ sellable: true, sellableCustomerId: customerId, limit: 500 })).services.map((row) => row.service_key);
    expect(offered).toEqual(expect.arrayContaining(['rodent_exclusion_only', 'rodent_trapping']));
    expect(offered).not.toContain('rodent_exclusion');
  });
});
