// The Posts list search and the editor's Save through PostgreSQL. Search stands
// in for the Topic and City filters, so every row those filters return must
// also come back when the same words are typed. Save writes three jsonb lists.
// Every write runs in a transaction that is rolled back.
// Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
// The route file also loads the writers and the site publisher. A list read runs none of them.
jest.mock('../services/content/blog-writer', () => ({}));
jest.mock('../config/models', () => ({}));
jest.mock('../services/content-astro/spoke-sites', () => ({ invalidSpokeSites: () => [] }));
jest.mock('../services/content/autonomous-review-queue', () => ({}));
jest.mock('../services/content/internal-link-review-queue', () => ({}));
jest.mock('../services/content-astro/astro-publisher', () => ({}));

const knex = require('knex');
const express = require('express');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;
let server;
let baseUrl;
// No real post carries this word, so the rows below are the only matches.
const MARK = 'Zzsearchproof';

const addPost = (title, over = {}) => mockPg('blog_posts').insert({
  title: `${MARK} ${title}`, slug: `${MARK}-${title}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
  status: 'published', source: 'wordpress_import', ...over,
});
const titles = async (query) => {
  const body = await (await fetch(`${baseUrl}?${new URLSearchParams({ status: 'published', limit: '500', ...query })}`)).json();
  return body.posts.map((post) => post.title.replace(`${MARK} `, ''));
};

describeDb('blog list search and Save (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockPg = database;
    const app = express();
    app.use(express.json());
    app.use('/api/admin/content', require('../routes/admin-content-v2'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/content/blog`;
  });
  beforeEach(async () => {
    mockPg = await database.transaction();
    await addPost('ant trails', { tag: 'Ants', city: 'Venice', keyword: 'sugar ants', publish_date: '2025-03-01' });
    await addPost('swarm season', { tag: 'Termites', city: 'Venice', keyword: 'swarmers', publish_date: '2025-06-01' });
    await addPost('bait stations', { tag: 'Termites', city: 'Lakewood Ranch', keyword: 'sentricon', publish_date: '2025-01-01' });
    await addPost('brown patch', { tag: 'Lawn Care', city: 'Lakewood Ranch', keyword: 'fungus', publish_date: null });
    await addPost('unpublished termites', { tag: 'Termites', city: 'Venice', status: 'draft' });
  });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  test('a typed topic or city finds every post that carries it, inside the same status', async () => {
    // What the Topic and City boxes returned for these rows before search replaced them.
    for (const [words, expected] of [
      ['termites', ['bait stations', 'swarm season']],
      ['venice', ['ant trails', 'swarm season']],
      ['termites venice', ['swarm season']],
      ['lawn care lakewood ranch', ['brown patch']],
    ]) {
      expect((await titles({ search: `${MARK} ${words}` })).sort()).toEqual(expected);
    }
  });

  test('the retired topic and city parameters no longer narrow the list', async () => {
    expect((await titles({ tag: 'Ants', city: 'Venice', search: MARK })).sort())
      .toEqual(['ant trails', 'bait stations', 'brown patch', 'swarm season']);
  });

  test('title and keyword still match, and a word found nowhere returns nothing', async () => {
    // A typed % or _ is a plain character, not "anything".
    expect(await titles({ search: `${MARK} %` })).toEqual([]);
    expect(await titles({ search: `${MARK} s_arm` })).toEqual([]);
    expect(await titles({ search: `${MARK} trails` })).toEqual(['ant trails']);
    expect(await titles({ search: `${MARK} sentricon` })).toEqual(['bait stations']);
    expect(await titles({ search: `${MARK} termites nowhereville` })).toEqual([]);
  });

  // The editor's own Save payload through the real driver. The three list
  // fields are jsonb columns, which a mocked database cannot check.
  const save = async (id, fields) => {
    const response = await fetch(`${baseUrl}/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `${MARK} saved title`, content: 'one two three four', meta_description: 'm', keyword: 'k', tag: 'Ants',
        status: 'draft', author_slug: null, reviewer_slug: null, technically_reviewed_at: null, fact_checked_at: null,
        category: null, post_type: null, service_areas_tag: [], related_services: [],
        target_sites: ['wavespestcontrol.com'], hero_image_alt: null, ...fields,
      }),
    });
    return { status: response.status, ...(await response.json()) };
  };

  test('Save stores the lists the editor sends and reads them back as lists', async () => {
    const [{ id }] = await addPost('save round trip', { status: 'draft', content: 'one two three' }).returning('id');

    // Nothing picked on a post that never had areas: those fields stay unset.
    expect(await save(id)).toMatchObject({
      status: 200,
      post: { title: `${MARK} saved title`, word_count: 4, service_areas_tag: null, related_services: null, target_sites: ['wavespestcontrol.com'] },
    });
    expect(await save(id, { service_areas_tag: ['Venice', 'Parrish'], related_services: ['pest-control'] })).toMatchObject({
      status: 200, post: { service_areas_tag: ['Venice', 'Parrish'], related_services: ['pest-control'] },
    });
    // Clearing a list that was set stores an empty list, and a cleared body counts no words.
    expect(await save(id, { service_areas_tag: [], content: '' })).toMatchObject({
      status: 200, post: { service_areas_tag: [], related_services: [], word_count: 0 },
    });
    const { post } = await (await fetch(`${baseUrl}/${id}`)).json();
    expect(post).toMatchObject({ service_areas_tag: [], related_services: [], target_sites: ['wavespestcontrol.com'] });

    expect(await save(id, { related_services: 'pest-control' })).toMatchObject({ status: 400, error: 'related_services must be a list' });
  });

  test('newest first puts a post without a date last', async () => {
    expect(await titles({ search: MARK, sort: 'publish_date', order: 'desc' }))
      .toEqual(['swarm season', 'ant trails', 'bait stations', 'brown patch']);
  });
});
