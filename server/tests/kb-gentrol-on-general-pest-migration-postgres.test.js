// CI's DB-gated pass runs this against PostgreSQL. Fixture data lives in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const seeded = require('../models/migrations/20261203052500_tech_field_judgment_kb_articles');
const migration = require('../models/migrations/20261230020000_kb_gentrol_on_general_pest');
const coverage = require('../models/migrations/20261230050000_kb_gentrol_covers_1500');

const ARTICLE = seeded._ARTICLES.find((article) => article.slug === 'pest-cockroach-field-judgment-rules');

test('the place it goes is in the article as it was written, once', () => {
  expect(ARTICLE.content.split(migration._OLD)).toHaveLength(2);
});

(SKIP ? describe.skip : describe)('the technician pest article names Gentrol IGR after Antapex', () => {
  let database;
  const schema = `kb_gentrol_${randomUUID().replaceAll('-', '')}`;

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
  const run = (step, one = migration) => database.transaction((trx) => one[step](trx));
  const content = async () => (await database('knowledge_base').first('content')).content;

  test('only that line is added, once, and the undo takes it out', async () => {
    await seed(ARTICLE.content);
    await run('up');
    await run('up');
    expect(await content()).toBe(ARTICLE.content.replace(migration._OLD, () => migration._NEXT));
    await run('down');
    expect(await content()).toBe(ARTICLE.content);
  });

  test('the Gentrol line then says what a gallon covers, once, and the undo takes it out', async () => {
    await seed(ARTICLE.content);
    await run('up');
    const before = await content();
    await run('up', coverage);
    await run('up', coverage);
    expect(await content()).toBe(before.replace(coverage._OLD, () => coverage._NEXT));
    expect((await content()).match(/at least 1,500 sq ft/g)).toHaveLength(1);
    await run('down', coverage);
    expect(await content()).toBe(before);
  });

  test('an article somebody edited, or none at all, is left alone', async () => {
    await run('up');
    await seed('Edited by the office.');
    await run('up');
    expect(await content()).toBe('Edited by the office.');
  });
});
