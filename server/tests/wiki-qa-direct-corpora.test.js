'use strict';

/**
 * Guards WikiQA migration off retired mirror rows onto live direct corpora
 * (owner 2026-11-29 unification / PR #8996 Codex r3 + r4):
 *  - Every knowledge_base read excludes retired mirror sources (auto-sync,
 *    wiki-sync, wiki-import) while tolerating NULL source.
 *  - Conversational / multi-topic questions fall back to OR-term FTS so separate
 *    pricing and product documents both retrieve without needing every question word.
 *  - Selected direct documents hydrate ALL chunks in chunk_index order so multi-chunk
 *    protocols never drop safety rules in later chunks.
 *  - Technician direct-corpus reads live-check products_catalog: a product hidden from
 *    technicians is never named (none is on a DB error), and unverified non-mL rates,
 *    mL rates and vendor prices are withheld.
 *  - Customer-facing queries read only customer-safe direct corpora.
 *  - Answers that draw on direct:* entries are never filed back into knowledge_base.
 */

const mockKbCalls = [];
const mockChunkFtsCalls = [];
let mockEmbeddingChunks = [];
let mockProductsCatalog = [];
let mockProductsError = null;
let mockKbRows = [];

// Simulate real websearch_to_tsquery semantics:
//  - "a OR b OR c" matches chunks containing ANY term
//  - plain "a b c" matches chunks containing ALL non-stopword terms
function mockMatchesWebsearch(text, query) {
  const hay = String(text || '').toLowerCase();
  if (query.includes(' OR ')) {
    return query.split(/\s+OR\s+/).some((term) => hay.includes(term.trim().toLowerCase()));
  }
  const stop = new Set(['what', 'is', 'our', 'and', 'the', 'for', 'how', 'do', 'you', 'of', 'a', 'to', 'in']);
  const words = String(query || '').toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => !stop.has(w)) || [];
  return words.length > 0 && words.every((w) => hay.includes(w));
}

jest.mock('../models/db', () => {
  const makeQb = (table) => {
    const ops = [];
    const rec = { table, ops };
    if (table === 'knowledge_base') mockKbCalls.push(rec);
    const pairFilters = [];
    let idFilter = null;
    const qb = {};
    for (const m of ['where', 'whereIn', 'whereNot', 'whereNotIn', 'whereRaw', 'orWhere', 'orWhereRaw', 'orderBy', 'limit', 'select']) {
      qb[m] = jest.fn((...args) => {
        ops.push([m, args]);
        if (m === 'whereIn' && args[0] === 'id') idFilter = args[1].map(String);
        if (m === 'orWhere' && args[0] && typeof args[0] === 'object' && args[0].source) pairFilters.push(args[0]);
        if (typeof args[0] === 'function') args[0].call(qb);
        return qb;
      });
    }
    qb.first = jest.fn(async () => mockKbRows[0] || null);
    qb.insert = jest.fn(async () => [1]);
    qb.then = (resolve, reject) => {
      if (table === 'products_catalog') {
        if (mockProductsError) return Promise.reject(mockProductsError).then(resolve, reject);
        const rows = idFilter
          ? mockProductsCatalog.filter((p) => idFilter.includes(String(p.id)))
          : mockProductsCatalog;
        return Promise.resolve(rows).then(resolve, reject);
      }
      if (table === 'knowledge_embeddings') {
        const rows = mockEmbeddingChunks
          .filter((c) => !pairFilters.length || pairFilters.some((f) => f.source === c.source && f.source_id === c.source_id))
          .sort((a, b) => (a.chunk_index || 0) - (b.chunk_index || 0));
        return Promise.resolve(rows).then(resolve, reject);
      }
      return Promise.resolve(table === 'knowledge_base' ? mockKbRows : []).then(resolve, reject);
    };
    return qb;
  };
  return jest.fn((table) => makeQb(table));
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/knowledge-index/hybrid-search', () => ({
  chunkFtsRows: jest.fn(async (q, sources) => {
    mockChunkFtsCalls.push({ q, sources });
    return mockEmbeddingChunks.filter((row) => (
      (!sources || sources.includes(row.source))
      && mockMatchesWebsearch(`${row.title} ${row.content}`, q)
    ));
  }),
}));
jest.mock('../services/company-facts-bank', () => ({
  readVerifiedFacts: jest.fn(async () => ({ facts: [], consideredIds: [] })),
}));
const mockDispatch = jest.fn(async () => ({
  ok: true,
  text: 'Direct corpus answer.\nCOVERAGE: full',
  json: { paths: [] },
}));
jest.mock('../services/llm/call', () => ({
  dispatchWithFallback: (...args) => mockDispatch(...args),
}));

const WikiQA = require('../services/knowledge/wiki-qa');

const MIRROR_FILTER = "COALESCE(source, '') NOT IN ('auto-sync', 'wiki-sync', 'wiki-import')";

beforeEach(() => {
  mockKbCalls.length = 0;
  mockChunkFtsCalls.length = 0;
  mockEmbeddingChunks = [];
  mockProductsCatalog = [];
  mockProductsError = null;
  mockKbRows = [];
  mockDispatch.mockClear();
  process.env.ANTHROPIC_API_KEY = 'test-key';
});

describe('WikiQA mirror exclusion and direct-corpora retrieval', () => {
  test('search, lookup, getCategory, and listAll all exclude retired mirror sources', async () => {
    await WikiQA.search('bifenthrin rate', 10);
    await WikiQA.lookup('bifenthrin');
    await WikiQA.getCategory('chemicals');
    await WikiQA.listAll();

    expect(mockKbCalls.length).toBeGreaterThanOrEqual(4);
    for (const rec of mockKbCalls) {
      expect(rec.ops).toContainEqual(['whereRaw', [MIRROR_FILTER]]);
    }
  });

  test('multi-topic admin question retrieves separate pricing and product docs via OR-term fallback', async () => {
    mockEmbeddingChunks = [
      { source: 'pricing', source_id: 'pricing-engine-current', chunk_index: 0, title: 'Pest & Lawn Pricing Engine', content: 'Base tier $49' },
      { source: 'product_catalog', source_id: '12', chunk_index: 0, title: 'Celsius WG', content: 'Active Ingredient: Thiencarbazone' },
    ];

    const result = await WikiQA.query('What is our base pricing and Celsius WG rate?', { source: 'admin_manual' });

    // First call used exact AND query (0 matches across separate docs); second call used OR-joined terms.
    expect(mockChunkFtsCalls).toHaveLength(2);
    expect(mockChunkFtsCalls[1].q).toContain(' OR ');
    expect(mockChunkFtsCalls[0].sources).toEqual(expect.arrayContaining(['product_catalog', 'protocol', 'pricing', 'cogs', 'company_facts']));
    expect(result.articlesUsed).toEqual(['direct:pricing:pricing-engine-current', 'direct:product_catalog:12']);
    expect(result.answer).toBe('Direct corpus answer.');
    expect(WikiQA.drewOnCatalog(result.articlesUsed)).toBe(true);
  });

  test('hydrates every chunk of a multi-chunk direct protocol in chunk_index order', async () => {
    mockEmbeddingChunks = [
      { source: 'protocol', source_id: 'mosquito', chunk_index: 1, title: 'Mosquito Protocol', content: 'SAFETY RULE: Keep away from koi ponds and pollinators.' },
      { source: 'protocol', source_id: 'mosquito', chunk_index: 0, title: 'Mosquito Protocol', content: 'Mosquito misting overview and monthly treatment schedule.' },
    ];

    await WikiQA.query('mosquito schedule', { source: 'admin_manual' });

    const answerPrompt = mockDispatch.mock.calls[0][1].text;
    const overviewIdx = answerPrompt.indexOf('Mosquito misting overview');
    const safetyIdx = answerPrompt.indexOf('SAFETY RULE: Keep away from koi ponds');
    expect(overviewIdx).toBeGreaterThan(-1);
    expect(safetyIdx).toBeGreaterThan(overviewIdx);
  });

  test('technician query keeps verified non-mL rate, strips mL rate & vendor prices, and withholds unverified ounce rate', async () => {
    mockProductsCatalog = [
      { id: 42, active: true, tech_selectable: true, label_verified_at: '2026-10-01T00:00:00Z' },
      { id: 43, active: true, tech_selectable: true, label_verified_at: null },
      { id: 44, active: true, tech_selectable: true, label_verified_at: '2026-10-01T00:00:00Z' },
    ];
    mockEmbeddingChunks = [
      {
        source: 'product_catalog',
        source_id: '42',
        chunk_index: 0,
        title: 'Verified Oz Product ($85)',
        content: '**Verified Oz Product**\nDefault Rate: 2 oz\nBest Price: $85.00 (Vendor)\nSignal Word: Caution',
      },
      {
        source: 'product_catalog',
        source_id: '43',
        chunk_index: 0,
        title: 'Unverified Oz Product',
        content: '**Unverified Oz Product**\nDefault Rate: 4 oz\nSignal Word: Warning',
      },
      {
        source: 'product_catalog',
        source_id: '44',
        chunk_index: 0,
        title: 'Verified Ml Product',
        content: '**Verified Ml Product**\nDefault Rate: 25 mL\nSignal Word: Caution',
      },
    ];

    await WikiQA.query('Product rate', { source: 'tech_field', audience: 'technician' });

    expect(mockChunkFtsCalls[0].sources).toEqual(expect.arrayContaining(['product_catalog', 'protocol']));
    expect(mockChunkFtsCalls[0].sources).not.toContain('pricing');
    expect(mockChunkFtsCalls[0].sources).not.toContain('cogs');
    expect(mockChunkFtsCalls[0].sources).not.toContain('ops_rule');

    const answerPrompt = mockDispatch.mock.calls[0][1].text;
    // Verified oz rate stays; vendor price stripped
    expect(answerPrompt).toContain('Default Rate: 2 oz');
    expect(answerPrompt).not.toContain('$85');
    // Unverified oz rate withheld with label check guidance
    expect(answerPrompt).not.toContain('Default Rate: 4 oz');
    expect(answerPrompt).toContain('rate not label-verified');
    // Verified mL rate stripped
    expect(answerPrompt).not.toContain('25 mL');
  });

  test('technician lookup names no product if it cannot check which ones are hidden', async () => {
    mockProductsError = new Error('catalog db unavailable');
    mockEmbeddingChunks = [
      {
        source: 'product_catalog',
        source_id: '9',
        chunk_index: 0,
        title: 'Talstar P',
        content: 'Default Rate: 1 oz\nSignal Word: Caution',
      },
    ];

    const found = await WikiQA.lookup('Talstar P', { source: 'tech_field', audience: 'technician' });
    expect(found).toBeNull();
  });

  test.each([[{ tech_selectable: false }], [{ tech_selectable: null }], [{ active: false }], [{ active: null }]])('a product hidden from technicians or retired never reaches their answer, and still reaches the office: %o', async (state) => {
    mockProductsCatalog = [{ id: 9, active: true, tech_selectable: true, label_verified_at: '2026-10-01T00:00:00Z', ...state }];
    mockEmbeddingChunks = [{ source: 'product_catalog', source_id: '9', chunk_index: 0, title: 'Hidden Bait', content: 'Signal Word: Caution' }];
    expect(await WikiQA.lookup('Hidden Bait', { source: 'tech_field', audience: 'technician' })).toBeNull();
    expect(await WikiQA.lookup('Hidden Bait', { source: 'admin_manual', audience: 'admin' })).toContain('Signal Word: Caution');
  });

  test('asking for a hidden product never answers with another one and its rate', async () => {
    mockProductsCatalog = [
      { id: 9, active: true, tech_selectable: false, label_verified_at: null },
      { id: 10, active: true, tech_selectable: true, label_verified_at: '2026-10-01T00:00:00Z' },
      { id: 11, active: true, tech_selectable: true, label_verified_at: '2026-10-01T00:00:00Z' },
    ];
    mockEmbeddingChunks = [
      { source: 'product_catalog', source_id: '9', chunk_index: 0, title: 'PT Alpine Fly Bait', content: 'Signal Word: Caution' },
      { source: 'product_catalog', source_id: '10', chunk_index: 0, title: 'Advion Fire Ant Bait', content: 'Default Rate: 1.5 lb' },
      { source: 'product_catalog', source_id: '11', chunk_index: 0, title: 'Alpine WSG', content: 'Default Rate: 10 g' },
    ];
    const tech = { source: 'tech_field', audience: 'technician' };
    expect(await WikiQA.lookup('PT Alpine Fly Bait', tech)).toBeNull();
    for (const asked of ['PT Alpine Fly Bait', 'Alpine Fly Bait', 'PT  Alpine Fly Bait']) expect(await WikiQA.lookup(`What is the rate for ${asked}?`, tech)).toBeNull();
    expect(await WikiQA.lookup('What is the rate for Advion Fire Ant Bait?', tech)).toContain('1.5 lb');
    expect(await WikiQA.lookup('Advion Fire Ant Bait', tech)).toContain('1.5 lb');
    mockProductsCatalog.push({ id: 12, active: true, tech_selectable: false }, { id: 13, active: true, tech_selectable: true, label_verified_at: '2026-10-01T00:00:00Z' });
    mockEmbeddingChunks.push(
      { source: 'product_catalog', source_id: '12', chunk_index: 0, title: 'Kieserite', content: 'Category: fertilizer' },
      { source: 'product_catalog', source_id: '13', chunk_index: 0, title: 'LESCO 8-2-12 Kieserite Palm Fertilizer', content: 'Default Rate: 1.5 lb' },
    );
    expect(await WikiQA.lookup('Kieserite', tech)).toBeNull();
    // Its brand alone, or a general question, is not asking for it.
    expect(await WikiQA.lookup('Alpine', tech)).toContain('10 g');
    expect(await WikiQA.lookup('Which bait kills fire ants?', tech)).toContain('1.5 lb');
    expect(await WikiQA.lookup('Alpine WSG', tech)).toContain('10 g');
  });

  test('customer-facing query reads only customer-safe direct corpora (company_facts, service, prep_guide)', async () => {
    mockEmbeddingChunks = [
      { source: 'service', source_id: 'general_pest', chunk_index: 0, title: 'General Pest Control', content: 'Quarterly perimeter spray service.' },
    ];

    await WikiQA.query('How often do you spray?', { source: 'ai_assistant' });

    expect(mockChunkFtsCalls[0].sources).toEqual(['company_facts', 'service', 'prep_guide']);
  });
});
