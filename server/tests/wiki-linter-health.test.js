'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const db = require('../models/db');
const WikiLinter = require('../services/knowledge/wiki-linter');

function makeChain(rows) {
  const chain = {
    where: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    select: jest.fn(() => chain),
    count: jest.fn(() => chain),
    countDistinct: jest.fn(() => chain),
    max: jest.fn(() => chain),
    groupBy: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('WikiLinter deterministic Health & Gaps check', () => {
  beforeEach(() => jest.clearAllMocks());

  test('reports flagged, stale (>120d), and thin (<50 words) written articles, excludes cited research noise, and returns gaps + corpora', async () => {
    const now = new Date('2026-11-30T12:00:00Z');
    const kbRows = [
      {
        id: 'a1',
        path: 'kb/operations/rodent-sop.md',
        title: 'Rodent Guarantee SOP',
        category: 'operations',
        source: 'manual',
        status: 'active',
        word_count: 250,
        visible_to_techs: true,
        last_verified_at: '2026-11-15T12:00:00Z',
      },
      {
        id: 'a2',
        path: 'kb/pricing/old-note.md',
        title: 'Old Pricing Note',
        category: 'pricing',
        source: 'seed',
        status: 'flagged',
        word_count: 20,
        visible_to_techs: false,
        last_verified_at: '2026-05-01T12:00:00Z',
      },
      {
        id: 'a3',
        path: 'kb/turf/lawn-archive-celsius.md',
        title: 'Product: Celsius WG (Archived Lawn Note)',
        category: 'turf',
        source: 'lawn-archive',
        status: 'active',
        word_count: 300,
        visible_to_techs: false,
        last_verified_at: '2026-11-29T12:00:00Z',
      },
      {
        id: 'fact-1',
        path: 'kb/pest-ecology/ifas-fact.md',
        title: 'Short IFAS fact nugget',
        category: 'pest-ecology',
        source: 'email-division-fact-register',
        status: 'active',
        word_count: 15,
        visible_to_techs: false,
        last_verified_at: '2025-01-01T12:00:00Z',
      },
    ];
    const gapRows = [
      { query: 'What is our commercial termite warranty?', asked_by: 'admin_manual', coverage: 'none', created_at: '2026-11-28T10:00:00Z' },
      { query: 'what is our commercial termite warranty', asked_by: 'tech_field', coverage: 'none', created_at: '2026-11-29T10:00:00Z' },
      { query: 'Do we treat iguanas?', asked_by: 'lead_agent', coverage: 'partial', created_at: '2026-11-27T10:00:00Z' },
    ];
    const corporaRows = [
      { source: 'company_facts', chunks: '36', docs: '36', last_synced_at: '2026-11-29T22:00:00Z' },
      { source: 'product_catalog', chunks: '236', docs: '236', last_synced_at: '2026-11-29T22:00:00Z' },
    ];

    db.mockImplementation((table) => {
      if (table === 'knowledge_base') return makeChain(kbRows);
      if (table === 'knowledge_queries') return makeChain(gapRows);
      if (table === 'knowledge_embeddings') return makeChain(corporaRows);
      return makeChain([]);
    });

    const result = await WikiLinter.runHealthCheck(now);

    expect(result.totalArticles).toBe(3);
    expect(result.writtenArticles).toBe(3);
    expect(result.techVisibleCount).toBe(1);
    expect(result.citedResearchCount).toBe(1);
    expect(result.lawnArchiveCount).toBe(1);
    expect(result.issueCounts).toEqual({ flagged: 1, stale: 1, thin: 1 });
    expect(result.healthScore).toBe(100 - 10 - 5 - 2);
    expect(result.issues.map((i) => i.title)).toEqual([
      'Old Pricing Note',
      'Old Pricing Note',
      'Old Pricing Note',
    ]);
    // Each issue names its article by id and collection, so the screen can open it.
    expect(result.issues.map((i) => [i.type, i.id, i.collection])).toEqual([
      ['flagged', 'a2', 'written'],
      ['stale', 'a2', 'written'],
      ['thin', 'a2', 'written'],
    ]);
    expect(result.gaps).toHaveLength(2);
    expect(result.gaps[0]).toMatchObject({
      count: 2,
      coverage: 'none',
    });
    expect(result.corpora).toEqual([
      { source: 'company_facts', chunks: 36, docs: 36, lastSyncedAt: '2026-11-29T22:00:00Z' },
      { source: 'product_catalog', chunks: 236, docs: 236, lastSyncedAt: '2026-11-29T22:00:00Z' },
    ]);
  });

  test('lists the most severe issues first, and keeps the articles in order within one severity', () => {
    const { collectArticleIssues } = WikiLinter._internals;
    const fresh = '2026-11-29T12:00:00Z';
    const articles = [
      { id: 'thin', title: 'Thin', status: 'active', word_count: 5, last_verified_at: fresh },
      { id: 'stale', title: 'Stale', status: 'active', word_count: 300, last_verified_at: '2026-05-01T12:00:00Z' },
      { id: 'flagged-thin', title: 'Flagged and thin', status: 'flagged', word_count: 5, last_verified_at: fresh },
      { id: 'thin-2', title: 'Thin too', status: 'active', word_count: 5, last_verified_at: fresh },
    ];
    const listed = collectArticleIssues(articles, new Date('2026-11-30T12:00:00Z').getTime());
    expect(listed.map((issue) => `${issue.severity}:${issue.id}`)).toEqual([
      'high:flagged-thin', 'medium:stale', 'low:thin', 'low:flagged-thin', 'low:thin-2',
    ]);
  });

  test('an issue on an archived lawn note names the lawn collection, where the screen lists it', () => {
    const { collectArticleIssues } = WikiLinter._internals;
    const note = { id: 'l1', source: 'lawn-archive', status: 'flagged', title: 'Lawn note', word_count: 300, last_verified_at: '2026-11-29T12:00:00Z' };
    expect(collectArticleIssues([note], new Date('2026-11-30T12:00:00Z').getTime())).toEqual([
      { type: 'flagged', id: 'l1', collection: 'lawn-archive', article: 'l1', title: 'Lawn note', detail: 'Flagged for owner review', severity: 'high' },
    ]);
  });
});
