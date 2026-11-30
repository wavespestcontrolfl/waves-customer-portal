/**
 * Technician visibility audit (pack 2a): B3 / B19 - every knowledge read for a
 * TECHNICIAN returns field categories only, with vendor price lines and dollar
 * tokens removed. An admin read is unchanged.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const ROWS = [
  { id: 1, path: 'kb/chemicals/product-sample-herbicide.md', title: 'Sample Herbicide', category: 'chemicals', summary: 'Pre-emergent', content: '**Sample Herbicide**\nBest Price: $139.50 (Test Vendor)\nSignal Word: Caution', tags: [], visible_to_techs: true, status: 'active', active: true },
  { id: 2, path: 'kb/pricing/cogs-lawn.md', title: 'Lawn COGS Breakdown', category: 'pricing', summary: 'Unit costs', content: 'cost_per_unit $0.42', tags: [], visible_to_techs: false, status: 'active', active: true },
  { id: 3, path: 'wiki/techs/technician-profiles.md', title: 'Technician Profile', category: 'techs', summary: 'Revenue per route hour', content: 'Upsell rate 31%', tags: [], visible_to_techs: false, status: 'active', active: true },
  { id: 4, path: 'wiki/_summaries.md', title: 'Summaries', category: 'index', summary: 's', content: 'every article', tags: [], visible_to_techs: true, status: 'active', active: true },
  { id: 5, path: 'kb/protocols/protocol-pest.md', title: 'Pest Program', category: 'protocols', summary: 'Quarterly', content: 'Visit 1: Demand CS ($2.18)\nOPTIONAL if requested - $15', tags: [], visible_to_techs: true, status: 'active', active: true },
  { id: 6, path: 'kb/protocols/internal-protocol-note.md', title: 'Internal Protocol Note', category: 'protocols', summary: 'Internal margin note', content: 'Keep hidden from techs even in protocols category', tags: [], visible_to_techs: false, status: 'active', active: true },
];
const mockWhereCalls = [];

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../services/knowledge-index/hybrid-search', () => ({ hybridKnowledgeSearch: jest.fn() }));
jest.mock('../models/db', () => jest.fn((table) => {
  let categoryEq = null;
  let paths = null;
  let techVisibleOnly = false;
  const visible = () => ROWS.filter((r) => (!categoryEq || r.category === categoryEq)
    && (!paths || paths.includes(r.path))
    && (!techVisibleOnly || r.visible_to_techs === true));
  const qb = {
    where(a, b) {
      mockWhereCalls.push({ table, a, b });
      if (a === 'visible_to_techs' && b === true) techVisibleOnly = true;
      if (a && typeof a === 'object' && a.category) categoryEq = a.category;
      return qb;
    },
    whereNot() { return qb; },
    whereIn(col, list) {
      if (col === 'path') paths = list;
      return qb;
    },
    whereRaw() { return qb; },
    orWhere() { return qb; },
    limit() { return qb; },
    select() { return qb; },
    groupBy() { return qb; },
    count() { return Promise.resolve(visible().map((r) => ({ category: r.category, count: '1' }))); },
    first() { return Promise.resolve(visible()[0]); },
    insert: jest.fn(async () => {}),
    orderBy() { return qb; },
    then(resolve, reject) { return Promise.resolve(table === 'knowledge_base' ? visible().map((r) => ({ ...r })) : []).then(resolve, reject); },
  };
  return qb;
}));

const { dispatchWithFallback } = require('../services/llm/call');
const WikiQA = require('../services/knowledge/wiki-qa');
const {
  TECHNICIAN_KNOWLEDGE_CATEGORIES, technicianKnowledgeRow, technicianKnowledgeRows, knowledgeAudience,
} = require('../services/knowledge/technician-categories');

const TECH_CONTEXT = { source: 'tech_field', audience: 'technician' };
const prompts = () => dispatchWithFallback.mock.calls.map((c) => `${c[1].system || ''}\n${c[1].text || ''}`).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  dispatchWithFallback.mockReset();
  mockWhereCalls.length = 0;
  process.env.ANTHROPIC_API_KEY = 'test';
});

describe('the technician visibility guard (fail-closed visible_to_techs)', () => {
  test('legacy category list still excludes internal categories', () => {
    expect(TECHNICIAN_KNOWLEDGE_CATEGORIES).toEqual(expect.arrayContaining(['protocols', 'chemicals']));
    for (const internal of ['pricing', 'business-strategy', 'operations', 'credentials', 'integrations', 'techs', 'customers', 'services', 'competitive']) {
      expect(TECHNICIAN_KNOWLEDGE_CATEGORIES).not.toContain(internal);
    }
  });

  test('only active rows with visible_to_techs=true pass; vendor prices are stripped and wiki/_* is blocked', () => {
    const page = technicianKnowledgeRow(ROWS[0]);
    expect(page.content).toBe('**Sample Herbicide**\nSignal Word: Caution');
    expect(technicianKnowledgeRow(ROWS[1])).toBeNull();
    expect(technicianKnowledgeRow(ROWS[2])).toBeNull();
    expect(technicianKnowledgeRow(ROWS[3])).toBeNull(); // wiki/_summaries.md blocked even if visible_to_techs=true
    expect(technicianKnowledgeRow(ROWS[5])).toBeNull(); // protocols category with visible_to_techs=false is withheld
    expect(technicianKnowledgeRow({ id: 9, content: 'x' })).toBeNull(); // missing flag fails closed
    expect(technicianKnowledgeRow({ ...ROWS[0], status: 'archived' })).toBeNull();
    expect(technicianKnowledgeRow({ ...ROWS[0], active: false })).toBeNull();
    expect(technicianKnowledgeRows(ROWS).map((r) => r.id)).toEqual([1, 5]);
  });

  test('a row\'s search vector never reaches a technician: its lexemes keep prices and vendor names', () => {
    const row = { ...ROWS[0], search_vector: "'139.50':4 'herbicid':2 'sampl':1 'test':5 'vendor':6" };
    const page = technicianKnowledgeRow(row);
    expect(page).not.toHaveProperty('search_vector');
    expect(JSON.stringify(page)).not.toMatch(/139|Test Vendor|vendor/i);
    expect(technicianKnowledgeRows([row])[0]).not.toHaveProperty('search_vector');
  });

  test('priced protocol lines lose their dollar tokens', () => {
    const { content } = technicianKnowledgeRow(ROWS[4]);
    expect(content).not.toMatch(/\$/);
    expect(content).toContain('Demand CS');
  });

  test('only a technician request gets an audience; an admin gets none', () => {
    expect(knowledgeAudience({ techRole: 'technician' })).toEqual(TECH_CONTEXT);
    expect(knowledgeAudience({ techRole: 'admin' })).toBeNull();
  });
});

describe('WikiQA for a technician', () => {
  function routeTo(paths) {
    dispatchWithFallback
      .mockResolvedValueOnce({ ok: true, json: { paths } })
      .mockResolvedValueOnce({ ok: true, text: 'the answer' });
  }

  test('the model sees only visible_to_techs=true articles, with vendor prices removed', async () => {
    routeTo(['kb/chemicals/product-sample-herbicide.md', 'kb/pricing/cogs-lawn.md', 'kb/protocols/internal-protocol-note.md']);
    const result = await WikiQA.query('what herbicide', TECH_CONTEXT);
    const techFilters = mockWhereCalls.filter((c) => c.a === 'visible_to_techs' && c.b === true);
    expect(techFilters.length).toBeGreaterThanOrEqual(2); // index and article read
    expect(prompts()).toContain('Signal Word: Caution');
    expect(prompts()).not.toMatch(/Best Price|Test Vendor|139\.50/);
    expect(prompts()).not.toContain('cost_per_unit');
    expect(prompts()).not.toContain('Internal margin note');
    expect(prompts()).not.toContain('technician-profiles');
    expect(result.articlesUsed).toEqual(['kb/chemicals/product-sample-herbicide.md']);
  });

  test('the routing index the model reads carries no price in a title or summary', async () => {
    const saved = { title: ROWS[0].title, summary: ROWS[0].summary };
    Object.assign(ROWS[0], { title: 'Sample Herbicide ($139.50)', summary: 'Pre-emergent, $4.20 per gal' });
    try {
      routeTo(['kb/chemicals/product-sample-herbicide.md']);
      await WikiQA.query('what herbicide', TECH_CONTEXT);
      const routingPrompt = `${dispatchWithFallback.mock.calls[0][1].text || ''}`;
      expect(routingPrompt).toContain('kb/chemicals/product-sample-herbicide.md');
      expect(routingPrompt).not.toMatch(/\$|139\.50|4\.20/);
    } finally {
      Object.assign(ROWS[0], saved);
    }
  });

  test('an admin question reads every article and keeps the article as stored', async () => {
    routeTo(['kb/chemicals/product-sample-herbicide.md']);
    await WikiQA.query('what herbicide', { source: 'tech_field' });
    expect(mockWhereCalls.filter((c) => c.a === 'visible_to_techs')).toEqual([]);
    expect(prompts()).toContain('Best Price: $139.50 (Test Vendor)');
  });

  test('lookup, search, category and list reads are limited to visible_to_techs=true for a technician', async () => {
    expect(await WikiQA.lookup('herbicide', TECH_CONTEXT)).toBe('**Sample Herbicide**\nSignal Word: Caution');
    const found = await WikiQA.search('herbicide', 20, TECH_CONTEXT);
    expect(found.map((r) => r.id)).toEqual([1, 5]);
    expect(found[0].summary).toBe('Pre-emergent');
    const listed = await WikiQA.listAll(TECH_CONTEXT);
    expect(listed.map((r) => r.id)).toEqual([1, 5]);
    expect(await WikiQA.getCategory('pricing', TECH_CONTEXT)).toEqual([]);
  });

  test('lookup, search and list for an admin return every row', async () => {
    const listed = await WikiQA.listAll(null);
    expect(listed.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await WikiQA.lookup('herbicide')).toContain('Best Price: $139.50');
  });
});
