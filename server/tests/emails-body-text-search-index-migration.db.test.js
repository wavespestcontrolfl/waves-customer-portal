// Real PostgreSQL only (DATABASE_URL), in a schema of its own.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('the index behind the Email search', () => {
  const knexFactory = require('knex');
  const migration = require('../models/migrations/20261230000500_emails_body_text_search_index');
  const schema = `email_trgm_${process.pid}`;
  let knex;

  beforeAll(async () => {
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 3 } });
    await knex.raw('CREATE SCHEMA ??', [schema]);
    await knex.raw('CREATE TABLE ??.emails (id serial primary key, body_text text)', [schema]);
    await knex.raw("INSERT INTO emails (body_text) SELECT md5(n::text) FROM generate_series(1, 5000) n");
    await knex.raw("INSERT INTO emails (body_text) VALUES ('The Palmetto gate')");
  });
  afterAll(async () => {
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  const indexes = async () => (await knex.raw("SELECT indexname FROM pg_indexes WHERE schemaname = ? AND indexname = 'emails_body_text_trgm_idx'", [schema])).rows.length;

  test('is built, used for a part of a word in any case, safe to run twice, and removed again', async () => {
    await migration.up(knex);
    await migration.up(knex);
    expect(await indexes()).toBe(1);
    await knex.raw('ANALYZE emails');
    const { rows: plan } = await knex.raw("EXPLAIN SELECT id FROM emails WHERE body_text ILIKE '%almett%'");
    expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain('emails_body_text_trgm_idx');
    expect((await knex.raw("SELECT count(*)::int AS n FROM emails WHERE body_text ILIKE '%ALMETT%'")).rows[0].n).toBe(1);
    // Sees this schema only, so the second run cannot reach the index of the database it runs in.
    const here = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 1 } });
    await migration.down(here);
    await migration.down(here);
    await here.destroy();
    expect(await indexes()).toBe(0);
  });
});
