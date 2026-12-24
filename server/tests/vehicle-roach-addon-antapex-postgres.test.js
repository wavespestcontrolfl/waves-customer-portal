// 20261224150000 on PostgreSQL: the vehicle add-on's product list gains Antapex once, and an admin's own list is kept.
// Everything runs in one transaction that is rolled back.
const { randomUUID } = require('crypto');
const knex = require('knex');
const migration = require('../models/migrations/20261224150000_vehicle_roach_addon_antapex');
const protocols = require('../config/protocols.json');

const SKIP = !process.env.DATABASE_URL;
const { SERVICE_KEY, BEFORE, AFTER, ARTICLE, RULES } = migration._test;

test('the list is the add-on card\'s products, its optional gel included', () => {
  const card = protocols.cockroach.visits.find((visit) => visit.visit === 5);
  expect([...AFTER].sort()).toEqual([...card.completionDefaultProducts, 'Advion Evolution Cockroach Gel Bait'].sort());
});

(SKIP ? describe.skip : describe)('the vehicle add-on list, on PostgreSQL', () => {
  let database;
  let trx;
  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } });
    trx = await database.transaction();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    if (!(await trx('products_catalog').where({ name: AFTER[0], active: true }).first('id'))) await trx('products_catalog').insert({ id: randomUUID(), name: AFTER[0], active: true, category: 'insecticide' });
  });
  afterAll(async () => { jest.restoreAllMocks(); await trx.rollback(); await database.destroy(); });

  const run = async (list) => {
    await trx('services').where({ service_key: SERVICE_KEY }).update({ default_products: JSON.stringify(list) });
    await migration.up(trx);
    return (await trx('services').where({ service_key: SERVICE_KEY }).first('default_products')).default_products;
  };
  const events = async () => Number((await trx('audit_log').where({ action: `migration:20261224150000_vehicle_roach_addon_antapex` }).count('* as n').first()).n);

  test('gains Antapex with one audit event; a second run and an admin edit are left alone', async () => {
    const had = await events();
    expect(await run(BEFORE)).toEqual(AFTER);
    expect(await events()).toBe(had + 1);
    expect(await run(AFTER)).toEqual(AFTER);
    expect(await run(['Tekko Pro IGR'])).toEqual(['Tekko Pro IGR']);
    expect(await events()).toBe(had + 1);
  });

  test('the technicians\' article drops the old rules and keeps everything else', async () => {
    const read = async () => (await trx('knowledge_base').where({ path: ARTICLE }).first('content')).content;
    const seeded = RULES.reduce((text, [before, after]) => text.replace(after, before), await read());
    for (const [before] of RULES) expect(seeded).toContain(before);
    await trx('knowledge_base').where({ path: ARTICLE }).update({ content: seeded });
    await migration.up(trx);
    expect(await read()).toBe(RULES.reduce((text, [before, after]) => text.replace(before, after), seeded));
  });
});
