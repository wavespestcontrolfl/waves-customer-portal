'use strict';
/** Migration 20261230040000 on real Postgres, in a scratch schema that is rolled back. CI's server-db job runs it. */
const SKIP = !process.env.DATABASE_URL;
const mockEvents = [];
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async (event) => { mockEvents.push(event); }) }));
const migration = require('../models/migrations/20261230040000_mix_rules_two_tanks');

(SKIP ? describe.skip : describe)('two-tank rules', () => {
  let knex;
  let trx;
  beforeAll(() => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('DATABASE_URL must point to loopback PostgreSQL');
    knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } });
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  beforeEach(async () => {
    mockEvents.length = 0;
    trx = await knex.transaction();
    const schema = `two_tanks_test_${process.pid}`;
    await trx.raw(`CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}, public;
      CREATE TABLE products_catalog (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, active boolean DEFAULT true);
      CREATE TABLE audit_log (id int);
      CREATE TABLE product_mix_rules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_a_id uuid, product_b_id uuid, group_b text, verdict text, reason varchar(200), source text,
        jar_test_required boolean, active boolean, version int DEFAULT 1, CHECK (product_a_id < product_b_id));
      CREATE UNIQUE INDEX ON product_mix_rules (product_a_id, product_b_id) WHERE product_b_id IS NOT NULL;`);
    await trx('products_catalog').insert(['Taurus SC', 'Navigator SC', 'LESCO Crosscheck Plus', 'Demand CS'].map((name) => ({ name })));
  });
  afterEach(() => trx.rollback());
  afterAll(() => knex?.destroy());

  const rules = () => trx('product_mix_rules').select('verdict', 'reason', 'version');

  test('adds each pair whose products are there, once, and down() takes them back', async () => {
    await migration.up(trx);
    await migration.up(trx);
    expect((await rules()).map(({ verdict }) => verdict)).toEqual(['never', 'never', 'never']);
    expect(mockEvents).toHaveLength(3);
    await migration.down(trx);
    expect(await rules()).toEqual([]);
  });

  test('a rule the office edited stays, both ways', async () => {
    await migration.up(trx);
    await trx('product_mix_rules').where('reason', 'like', 'Taurus%').update({ verdict: 'caution', version: 2 });
    await migration.up(trx);
    await migration.down(trx);
    expect(await rules()).toEqual([expect.objectContaining({ verdict: 'caution', version: 2 })]);
  });
});
