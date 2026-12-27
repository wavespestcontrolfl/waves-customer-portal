// Owner 2026-12-26: a technician who asks in a whole sentence finds what the office finds, and still sees only what is theirs to see.
// Real PostgreSQL and the real hybrid search on its word index (no embedding key here), in a transaction that is rolled back.
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.select = (...args) => db.connection.select(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const before = { gate: process.env.GATE_HYBRID_KNOWLEDGE, key: process.env.OPENAI_API_KEY };
process.env.GATE_HYBRID_KNOWLEDGE = 'true';
delete process.env.OPENAI_API_KEY;

const { createHash } = require('node:crypto');
const db = require('../models/db');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');

const TECH = { techId: '00000000-0000-4000-8000-000000000001', techName: 'Pat', techRole: 'technician' };

(SKIP ? describe.skip : describe)('search_knowledge_base finds by meaning', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => { trx = await knex.transaction(); db.connection = trx; });
  afterEach(async () => { await trx?.rollback(); });
  afterAll(async () => {
    await knex?.destroy();
    process.env.GATE_HYBRID_KNOWLEDGE = before.gate;
    if (before.key) process.env.OPENAI_API_KEY = before.key;
  });

  const index = (source, source_id, title, content) => trx('knowledge_embeddings').insert({
    source, source_id: String(source_id), chunk_index: 0, title, content, content_hash: createHash('sha256').update(content).digest('hex'),
  });
  async function article(slug, extra = {}) {
    const row = { slug, path: `wiki/test/${slug}.md`, title: slug, category: 'turf', content: 'x', status: 'active', active: true, visible_to_techs: true, source: 'manual', ...extra };
    await trx('knowledge_base').insert(row);
  }
  const ask = async (query, context = TECH) => (await executeTechTool('search_knowledge_base', { query }, context)).results;

  test('a protocol and a product the question does not name', async () => {
    const [product] = await trx('products_catalog').insert({ name: 'Zz Meaning Test', active: true, label_verified_at: new Date(), default_rate: '5', default_unit: 'ml/gal' }).returning('id');
    await index('product_label', product.id, 'Zz Meaning Test', 'quibblefrost dries before pets return');
    await index('protocol', 'mosquito', 'Mosquito protocol', 'quibblefrost standing water');
    const results = await ask('quibblefrost');
    expect(results.map(({ title }) => title)).toEqual(expect.arrayContaining(['Zz Meaning Test', expect.stringMatching(/mosquito/i)]));
    expect(JSON.stringify(results)).not.toMatch(/ml\/gal/);
  });

  test('an article not marked for technicians stays hidden from one, and the office reads it', async () => {
    await article('zz-office-only', { visible_to_techs: false, content: 'office words' });
    await article('zz-switched-off', { active: false });
    await article('zz-for-techs', { content: `Best Price: $40 (Vendor)\n${'Filler line.\n'.repeat(200)}## Rate\nquibblefrost goes at 2 oz.` });
    for (const slug of ['zz-office-only', 'zz-switched-off', 'zz-for-techs']) await index('kb', slug, slug, 'quibblefrost');
    const forTech = await ask('quibblefrost');
    expect(forTech.map(({ title }) => title)).toEqual(['zz-for-techs']);
    // The part that answers, far past the first 300 characters, and no vendor price.
    expect(forTech[0].snippet).toContain('quibblefrost goes at 2 oz.');
    expect(forTech[0].snippet).not.toMatch(/\$|Vendor/);
    expect((await ask('quibblefrost', {})).map(({ title }) => title).sort()).toEqual(['zz-for-techs', 'zz-office-only']);
  });

  test('an office-only product is not found for a technician, and other office records never are', async () => {
    const [product] = await trx('products_catalog').insert({ name: 'Zz Office Product', active: true, tech_selectable: false }).returning('id');
    await index('product_label', product.id, 'Zz Office Product', 'quibblefrost');
    for (const source of ['pricing', 'cogs', 'resolution', 'ops_rule', 'company_facts']) await index(source, 'zz', source, 'quibblefrost');
    expect(await ask('quibblefrost')).toEqual([]);
  });

  test('records a technician may not see never crowd out the one they may', async () => {
    for (let i = 0; i < 12; i += 1) {
      await article(`zz-office-${i}`, { visible_to_techs: false, content: 'quibblefrost quibblefrost' });
      await index('kb', `zz-office-${i}`, 'office', 'quibblefrost quibblefrost quibblefrost');
      const [hidden] = await trx('products_catalog').insert({ name: `Zz Hidden ${i}`, active: true, tech_selectable: false }).returning('id');
      await index('product_label', hidden.id, 'hidden', 'quibblefrost quibblefrost quibblefrost');
    }
    await article('zz-for-techs', { content: 'the answer' });
    await index('kb', 'zz-for-techs', 'zz-for-techs', `quibblefrost ${'other words '.repeat(60)}`);
    const [open] = await trx('products_catalog').insert({ name: 'Zz Open', active: true }).returning('id');
    await index('product_label', open.id, 'Zz Open', `quibblefrost ${'other words '.repeat(60)}`);
    expect((await ask('quibblefrost')).map(({ title }) => title).sort()).toEqual(['Zz Open', 'zz-for-techs']);
  });

  test('a product comes with the label words that matched, found by meaning or by name', async () => {
    const [product] = await trx('products_catalog').insert({ name: 'Zz Label Test', active: true, irrigation_notes: 'quibblefrost: hold water for 24 hours', pet_kid_guidance_text: 'Best Price: $40 (Vendor)' }).returning('id');
    await index('product_label', product.id, 'Zz Label Test', 'quibblefrost');
    for (const query of ['quibblefrost', 'Zz Label Test']) {
      const [{ snippet }] = await ask(query);
      expect(snippet).toContain('Irrigation: quibblefrost: hold water for 24 hours');
      expect(snippet).not.toMatch(/\$|Vendor/);
    }
  });

  test('a protocol comes with the safety rule and the second step that matched', async () => {
    const step = 'Inspect declining palms: photo, note, and refer for diagnosis';
    await index('protocol', 'field_nonchemical', 'Field protocol', 'bat maternity blackout');
    await index('protocol', 'tree_shrub', 'Tree protocol', step);
    const [field] = await ask('bat maternity blackout');
    expect(field.snippet).toContain('bat maternity blackout (Apr 15 to Aug 15: never seal occupied bat roosts)');
    const [tree] = await ask('declining palms photo diagnosis');
    expect(tree.snippet).toContain(step);
    expect(tree.snippet.length).toBeLessThanOrEqual(2500);
    expect(tree.snippet).not.toMatch(/\$\d/);
  });

  test('a question in other words gets the passage that matched, not the top of the article', async () => {
    await article('zz-for-techs', { content: `## Intro\n${'Filler line.\n'.repeat(200)}## Drying\nKeep animals inside until surfaces dry.` });
    await index('kb', 'zz-for-techs', 'zz-for-techs', 'quibblefrost. Keep animals inside until surfaces dry.');
    expect((await ask('quibblefrost'))[0].snippet).toContain('Keep animals inside until surfaces dry.');
  });

  test('a stalled embedding call is given up in 5 seconds and the word results still come', async () => {
    process.env.OPENAI_API_KEY = 'test';
    const wait = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort());
    const call = jest.spyOn(global, 'fetch').mockImplementation(async (_url, { signal }) => { signal.throwIfAborted(); });
    try {
      await article('zz-for-techs', { content: 'the answer' });
      await index('kb', 'zz-for-techs', 'zz-for-techs', 'quibblefrost');
      expect((await ask('quibblefrost')).map(({ title }) => title)).toEqual(['zz-for-techs']);
      expect(call).toHaveBeenCalledTimes(1);
      expect(wait).toHaveBeenCalledWith(5000);
    } finally {
      delete process.env.OPENAI_API_KEY;
      wait.mockRestore();
      call.mockRestore();
    }
  });
});
