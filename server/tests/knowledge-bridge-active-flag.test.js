// codex #5187 follow-up: an admin's active=false on a knowledge_base row hides
// it from search and from the recommendation context. A NULL `active` counts
// as on (IS NOT FALSE), matching the register's planFactSync.
const mockCalls = [];

jest.mock('../models/db', () => {
  const makeQuery = () => {
    const query = {};
    for (const m of ['where', 'whereIn', 'whereNot', 'whereRaw', 'select', 'orderBy', 'limit']) {
      query[m] = jest.fn((...args) => { mockCalls.push([m, ...args]); return query; });
    }
    return query;
  };
  const db = jest.fn(() => makeQuery());
  db.raw = jest.fn((sql) => sql);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { _test: { kbFtsQuery, kbIlikeQuery } } = require('../services/knowledge-bridge');

const filtersActive = () => mockCalls.some(([m, sql]) => m === 'whereRaw' && sql === 'active IS NOT FALSE');

describe('knowledge_base reads skip admin-deactivated rows', () => {
  beforeEach(() => { mockCalls.length = 0; });

  test('full-text search filters active IS NOT FALSE', () => {
    kbFtsQuery('large patch', false, 5);
    expect(filtersActive()).toBe(true);
  });

  test('ILIKE search filters active IS NOT FALSE', () => {
    kbIlikeQuery('%large patch%', false, 5);
    expect(filtersActive()).toBe(true);
  });

  test('the filter is not `active = true` (a NULL row stays visible)', () => {
    kbFtsQuery('large patch', true, 5);
    expect(mockCalls.some(([m, arg]) => m === 'where' && arg && arg.active === true)).toBe(false);
  });

  // Technician visibility audit B3: the trust gate filters review state, never category.
  test('a category limit (a technician search) filters the category on both paths; no limit adds none', () => {
    const categoryCalls = () => mockCalls.filter(([m, col]) => m === 'whereIn' && col === 'category');
    kbFtsQuery('large patch', true, 5, ['protocols', 'chemicals']);
    kbIlikeQuery('%large patch%', true, 5, ['protocols', 'chemicals']);
    expect(categoryCalls()).toEqual([
      ['whereIn', 'category', ['protocols', 'chemicals']],
      ['whereIn', 'category', ['protocols', 'chemicals']],
    ]);
    mockCalls.length = 0;
    kbFtsQuery('large patch', true, 5);
    kbIlikeQuery('%large patch%', true, 5);
    expect(categoryCalls()).toEqual([]);
  });

  test('visibleToTechsOnly filters visible_to_techs=true and excludes literal wiki/_ prefix on both FTS and ILIKE paths', () => {
    kbFtsQuery('rodent', true, 5, { visibleToTechsOnly: true });
    kbIlikeQuery('%rodent%', true, 5, { visibleToTechsOnly: true });
    const techCalls = mockCalls.filter(([m, col, val]) => m === 'where' && col === 'visible_to_techs' && val === true);
    const metaExcludes = mockCalls.filter(([m, sql]) => m === 'whereRaw' && sql === "LEFT(COALESCE(path, ''), 6) <> 'wiki/_'");
    expect(techCalls).toHaveLength(2);
    expect(metaExcludes).toHaveLength(2);
  });

  test('both FTS and ILIKE exclude retired mirror sources (auto-sync, wiki-sync, wiki-import) while allowing NULL source', () => {
    kbFtsQuery('bifenthrin', false, 5);
    kbIlikeQuery('%bifenthrin%', false, 5);
    const mirrorFilters = mockCalls.filter(
      ([m, sql]) => m === 'whereRaw' && sql === "COALESCE(source, '') NOT IN ('auto-sync', 'wiki-sync', 'wiki-import')",
    );
    expect(mirrorFilters).toHaveLength(2);
  });
});
