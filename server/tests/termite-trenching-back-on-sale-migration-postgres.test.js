// CI's DB-gated pass runs this against PostgreSQL. Fixture data lives in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const seeded = require('../models/migrations/20261203052500_tech_field_judgment_kb_articles');
const engineLink = require('../models/migrations/20261228100000_trenching_books_as_liquid_treatment');
const article = require('../models/migrations/20261228180000_kb_liquid_termite_no_longer_sold');
const migration = require('../models/migrations/20261228235000_termite_trenching_back_on_sale');

const ARTICLE = seeded._ARTICLES.find((row) => row.slug === 'termite-wdo-field-judgment-rules');

(SKIP ? describe.skip : describe)('Termite Trenching is sold again', () => {
  let database;
  const schema = `trenching_back_${randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of ['services', 'system_settings', 'knowledge_base']) await database.raw('CREATE TABLE ??.?? AS SELECT * FROM public.?? WITH NO DATA', [schema, table, table]);
  });
  beforeEach(async () => {
    for (const table of ['services', 'system_settings', 'knowledge_base']) await database(table).del();
    await database('services').insert([
      { id: randomUUID(), service_key: 'termite_trenching', name: 'Termite Trenching Service', is_active: true, engine_keys: JSON.stringify(['trenching']) },
      { id: randomUUID(), service_key: 'termite_liquid', name: 'Termite Liquid Treatment Service', is_active: true, engine_keys: null },
    ]);
    await database('knowledge_base').insert({ id: randomUUID(), slug: ARTICLE.slug, title: ARTICLE.title, content: ARTICLE.content });
  });
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  const run = (step) => database.transaction(step);
  const removeFromSale = () => run(async (trx) => {
    await engineLink.up(trx);
    await article.up(trx);
  });
  const links = async () => Object.fromEntries((await database('services').select('service_key', 'engine_keys')).map((row) => [row.service_key, row.engine_keys]));
  const content = async () => (await database('knowledge_base').first('content')).content;
  const SOLD = { termite_trenching: ['trenching'], termite_liquid: null };

  test('a trenching quote books as Termite Trenching and the article names it again, once; the undo takes both off', async () => {
    await removeFromSale();
    expect(await links()).toEqual({ termite_trenching: null, termite_liquid: ['trenching'] });
    await run(migration.up);
    await run(migration.up);
    expect(await links()).toEqual(SOLD);
    expect(await content()).toBe(ARTICLE.content);
    await run(migration.down);
    expect(await links()).toEqual({ termite_trenching: null, termite_liquid: ['trenching'] });
    expect(await content()).toContain(article._NEXT);
  });

  test('a database where trenching never left the list, or an article the office edited, is left alone', async () => {
    await database('knowledge_base').update({ content: 'Edited by the office.' });
    await run(migration.up);
    expect(await links()).toEqual(SOLD);
    expect(await content()).toBe('Edited by the office.');
  });
});
