// CI's DB-gated pass runs this against PostgreSQL. Fixture data lives in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const seeded = require('../models/migrations/20261203052500_tech_field_judgment_kb_articles');
const migration = require('../models/migrations/20261228180000_kb_liquid_termite_no_longer_sold');

const ARTICLE = seeded._ARTICLES.find((article) => article.slug === 'termite-wdo-field-judgment-rules');

test('the line it replaces is the one the article was written with', () => {
  expect(ARTICLE.content.split(migration._OLD)).toHaveLength(2);
});

(SKIP ? describe.skip : describe)('the technician termite article stops naming liquid treatment as the main fix', () => {
  let database;
  const schema = `kb_liquid_${randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    await database.raw('CREATE TABLE ??.knowledge_base AS SELECT * FROM public.knowledge_base WITH NO DATA', [schema]);
  });
  beforeEach(() => database('knowledge_base').del());
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  const seed = (content) => database('knowledge_base').insert({ id: randomUUID(), slug: ARTICLE.slug, title: ARTICLE.title, content });
  const run = (step) => database.transaction((trx) => migration[step](trx));
  const content = async () => (await database('knowledge_base').first('content')).content;

  test('only that line changes, once, and the undo puts it back', async () => {
    await seed(ARTICLE.content);
    await run('up');
    await run('up');
    expect(await content()).toBe(ARTICLE.content.replace(migration._OLD, () => migration._NEXT));
    await run('down');
    expect(await content()).toBe(ARTICLE.content);
  });

  test('an article somebody edited, or none at all, is left alone', async () => {
    await run('up');
    await seed('Edited by the office.');
    await run('up');
    expect(await content()).toBe('Edited by the office.');
  });
});
