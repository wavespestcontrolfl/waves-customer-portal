// The feet a technician taps on the close-out are saved on the visit's own home, once, with the size before (real Postgres, rolled back).
// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('saving the feet around a home (real PG)', () => {
  let db; let saveHomeFeet;
  beforeAll(() => { db = require('../models/db'); ({ saveHomeFeet } = require('../services/pest-home-feet')); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const [customer] = await trx('customers').insert({ first_name: 'Test', last_name: 'Feet', phone: '+15555550123', address_line1: '1 Test Way', city: 'Bradenton', state: 'FL', zip: '34201' }).returning('id');
      const home = async (line) => (await trx('customer_properties').insert({ customer_id: customer.id, address_line1: line, city: 'Bradenton', state: 'FL', zip: '34201', active: true }).returning('id'))[0].id;
      const [first, second] = [await home('10 Test Way'), await home('20 Test Way')];
      const [visit] = await trx('scheduled_services').insert({ customer_id: customer.id, property_id: second, scheduled_date: '2026-12-28', service_type: 'Quarterly Pest Control', status: 'confirmed' }).returning('id');
      await work({ trx, first, second, visit: visit.id });
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const feetOf = async (trx, id) => (await trx('customer_properties').where({ id }).first('linear_ft_perimeter')).linear_ft_perimeter;

  test('saves on this visit\'s home only, and a second tap of the same size writes nothing', () => rolledBack(async ({ trx, first, second, visit }) => {
    const audits = () => trx('audit_log').where({ action: 'property.home_feet_saved', resource_id: String(second) });
    expect(await saveHomeFeet(visit, 200, { knex: trx })).toEqual({ ok: true, feet: 200 });
    expect(await saveHomeFeet(visit, 200, { knex: trx })).toMatchObject({ ok: true });
    expect([await feetOf(trx, first), await feetOf(trx, second)]).toEqual([null, 200]);
    expect((await audits()).map((row) => row.metadata)).toEqual([expect.objectContaining({ before: null, after: 200 })]);
  }));

  test.each([[0], [39], [2001], [200.5], ['200'], [null], [undefined]])('refuses %p and changes nothing', (feet) => rolledBack(async ({ trx, second, visit }) => {
    expect(await saveHomeFeet(visit, feet, { knex: trx })).toMatchObject({ ok: false, status: 400 });
    expect(await feetOf(trx, second)).toBeNull();
  }));

  test('a visit whose home is not certain saves nothing', () => rolledBack(async ({ trx, first, second, visit }) => {
    await trx('scheduled_services').where({ id: visit }).update({ property_id: null });
    expect(await saveHomeFeet(visit, 200, { knex: trx })).toMatchObject({ ok: false, status: 409 });
    expect([await feetOf(trx, first), await feetOf(trx, second)]).toEqual([null, null]);
  }));
});
