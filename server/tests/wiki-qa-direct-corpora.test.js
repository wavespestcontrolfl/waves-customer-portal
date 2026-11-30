'use strict';

/**
 * Guards WikiQA migration off retired mirror rows onto live direct corpora
 * (owner 2026-11-29 unification / PR #8996 Codex r3):
 *  - Every knowledge_base read excludes retired mirror sources (auto-sync,
 *    wiki-sync, wiki-import) while tolerating NULL source.
 *  - Admin, technician, and customer-facing callers each query only their
 *    audience-safe direct corpora via knowledge_embeddings FTS.
 *  - Technician direct-corpus snippets strip vendor prices and mL label rates.
 *  - Answers that draw on direct:* entries are never filed back into knowledge_base.
 */

const mockKbCalls = [];
const mockChunkFtsCalls = [];
let mockChunkFtsRows = [];
let mockKbRows = [];

jest.mock('../models/db', () => {
  const makeQb = (table) => {
    const ops = [];
    const rec = { table, ops };
    if (table === 'knowledge_base') mockKbCalls.push(rec);
    const qb = {};
    for (const m of ['where', 'whereIn', 'whereNot', 'whereNotIn', 'whereRaw', 'orWhere', 'orWhereRaw', 'orderBy', 'limit', 'select']) {
      qb[m] = jest.fn((...args) => {
        ops.push([m, args]);
        if (typeof args[0] === 'function') args[0].call(qb);
        return qb;
      });
    }
    qb.first = jest.fn(async () => mockKbRows[0] || null);
    qb.insert = jest.fn(async () => [1]);
    qb.then = (resolve, reject) => Promise.resolve(table === 'knowledge_base' ? mockKbRows : []).then(resolve, reject);
    return qb;
  };
  return jest.fn((table) => makeQb(table));
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/knowledge-index/hybrid-search', () => ({
  chunkFtsRows: jest.fn(async (q, sources) => {
    mockChunkFtsCalls.push({ q, sources });
    return mockChunkFtsRows;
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
  mockChunkFtsRows = [];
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

  test('admin query falls through to direct product/pricing/protocol corpora even with empty KB index', async () => {
    mockChunkFtsRows = [
      { source: 'pricing', source_id: 'pricing-engine-current', title: 'Pest & Lawn Pricing Engine', content: 'Base tier $49' },
      { source: 'product_catalog', source_id: '12', title: 'Celsius WG', content: 'Active Ingredient: Thiencarbazone' },
    ];

    const result = await WikiQA.query('What is our base pricing and Celsius WG rate?', { source: 'admin_manual' });

    expect(mockChunkFtsCalls).toHaveLength(1);
    expect(mockChunkFtsCalls[0].sources).toEqual(expect.arrayContaining(['product_catalog', 'protocol', 'pricing', 'cogs', 'company_facts']));
    expect(result.articlesUsed).toEqual(['direct:pricing:pricing-engine-current', 'direct:product_catalog:12']);
    expect(result.answer).toBe('Direct corpus answer.');
    expect(WikiQA.drewOnCatalog(result.articlesUsed)).toBe(true);
  });

  test('technician query queries only tech-safe direct corpora (never pricing or cogs) and strips prices + mL rates', async () => {
    mockChunkFtsRows = [
      {
        source: 'product_catalog',
        source_id: '42',
        title: 'Sample Product ($85)',
        content: '**Sample Product**\nDefault Rate: 25 mL\nBest Price: $85.00 (Vendor)\nSignal Word: Caution',
      },
    ];

    await WikiQA.query('Sample Product label rate', { source: 'tech_field', audience: 'technician' });

    expect(mockChunkFtsCalls).toHaveLength(1);
    expect(mockChunkFtsCalls[0].sources).toEqual(expect.arrayContaining(['product_catalog', 'protocol']));
    expect(mockChunkFtsCalls[0].sources).not.toContain('pricing');
    expect(mockChunkFtsCalls[0].sources).not.toContain('cogs');
    expect(mockChunkFtsCalls[0].sources).not.toContain('ops_rule');

    const answerPrompt = mockDispatch.mock.calls[0][1].text;
    expect(answerPrompt).toContain('Signal Word: Caution');
    expect(answerPrompt).not.toContain('25 mL');
    expect(answerPrompt).not.toContain('$85');
  });

  test('customer-facing query reads only customer-safe direct corpora (company_facts, service, prep_guide)', async () => {
    mockChunkFtsRows = [
      { source: 'service', source_id: 'general_pest', title: 'General Pest Control', content: 'Quarterly perimeter service.' },
    ];

    await WikiQA.query('How often do you spray?', { source: 'ai_assistant' });

    expect(mockChunkFtsCalls).toHaveLength(1);
    expect(mockChunkFtsCalls[0].sources).toEqual(['company_facts', 'service', 'prep_guide']);
  });

  test('lookup falls back to direct corpora when no written KB article matches and sanitizes for technicians', async () => {
    mockChunkFtsRows = [
      {
        source: 'product_catalog',
        source_id: '9',
        title: 'Talstar P',
        content: 'Default Rate: 30 mL\nBest Price: $65.00\nSignal Word: Caution',
      },
    ];

    const found = await WikiQA.lookup('Talstar P', { source: 'tech_field', audience: 'technician' });
    expect(found).toContain('Signal Word: Caution');
    expect(found).not.toContain('30 mL');
    expect(found).not.toContain('$65');
  });
});
