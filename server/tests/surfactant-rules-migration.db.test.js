// Migration 20261226000000 through PostgreSQL: label facts fill only empty fields, Dismiss NXT's seeded "required" is
// corrected, SpeedZone loses "+ NIS" in the older plans, and a second up writes nothing. Self-skips without DATABASE_URL.
const { surfactantRule } = require('../../shared/surfactant-rules.cjs');
const migration = require('../models/migrations/20261226000000_surfactant_rules');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

test('the catalog facts and the shared rules say the same thing', () => {
  for (const [name, facts] of migration.FACTS) {
    const fusilade = name.startsWith('Fusilade'); // mixed only with Recognition, which carries the line
    expect([name, surfactantRule(name)?.use ?? null]).toEqual([name, fusilade ? null : facts.requires_surfactant ? 'needs' : 'avoid']);
  }
  expect(surfactantRule(migration.DISMISS_NXT).use).toBe('avoid');
});

describeDb('surfactant facts through PostgreSQL', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  beforeEach(async () => { trx = await knex.transaction(); });
  afterEach(() => trx.rollback());
  afterAll(() => knex.destroy());

  const set = (name, values) => trx('products_catalog').where({ name }).update(values);
  const read = (name) => trx('products_catalog').where({ name }).first('requires_surfactant', 'allows_surfactant');
  const audits = async () => Number((await trx('audit_log').where('action', 'migration:20261226000000:surfactant').count('* as n').first()).n);

  test('fills empty fields, keeps an office value, corrects Dismiss NXT, and runs once', async () => {
    await set('Blindside Herbicide', { requires_surfactant: null, allows_surfactant: null });
    await set('Certainty Turf Herbicide', { requires_surfactant: true, allows_surfactant: false });
    await set('Dismiss NXT', { requires_surfactant: true, allows_surfactant: true });
    const before = await audits();
    await migration.up(trx);
    expect(await read('Blindside Herbicide')).toEqual({ requires_surfactant: false, allows_surfactant: false });
    expect(await read('Certainty Turf Herbicide')).toEqual({ requires_surfactant: true, allows_surfactant: false });
    expect(await read('Dismiss NXT')).toEqual({ requires_surfactant: false, allows_surfactant: false });
    expect(await audits()).toBe(before + 2);
    await migration.up(trx);
    expect(await audits()).toBe(before + 2);
  });

  test('renames the older plan rows and leaves the rest of the row', async () => {
    const row = await trx('lawn_protocol_products').where({ product_name: migration.NEW_LINE }).first();
    await trx('lawn_protocol_products').where({ id: row.id }).update({ product_name: migration.OLD_LINE });
    await migration.up(trx);
    const after = await trx('lawn_protocol_products').where({ id: row.id }).first();
    expect({ ...after, updated_at: null }).toEqual({ ...row, updated_at: null });
  });
});
