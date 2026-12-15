jest.mock('../models/db');
jest.mock('../services/seo/dataforseo', () => {
  const actual = jest.requireActual('../services/seo/dataforseo');
  return {
    ...actual,
    checkIndexedDetailed: jest.fn(),
  };
});
jest.mock('../services/seo/search-console-v2');

const db = require('../models/db');
const dataforseo = require('../services/seo/dataforseo');
const SearchConsole = require('../services/seo/search-console-v2');
const { run, runOne, DAILY_BUDGET_USD } = require('../services/seo/link-prospect-indexer');

let updates;
function wireDb(rows = []) {
  updates = new Map();
  db.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  db.mockImplementation(() => {
    let whereId = null;
    const query = {
      where: jest.fn((cond) => {
        if (cond && cond.id) whereId = cond.id;
        return query;
      }),
      whereIn: jest.fn(() => query),
      whereNotNull: jest.fn(() => query),
      orderByRaw: jest.fn(() => query),
      first: jest.fn(() => Promise.resolve(rows.find((r) => r.id === whereId) || null)),
      update: jest.fn((patch) => {
        updates.set(whereId, patch);
        return Promise.resolve(1);
      }),
      then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
    };
    return query;
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  SearchConsole.inspectUrl.mockResolvedValue({ ok: false });
});

describe('link indexer — concurrency-safe quality_signals write', () => {
  test('patches ONLY target_indexed via jsonb_set, never a wholesale snapshot', async () => {
    const p1 = {
      id: 'p1', status: 'live', live_url: 'https://dir.example.com/x',
      target_page: 'https://wavespestcontrol.com/', target_domain: 'dir.example.com',
      quality_signals: { omega_submitted: '2026-06-12T08:00:00Z' },
    };
    wireDb([p1]);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'not_indexed', cost: 0.01 });
    SearchConsole.inspectUrl.mockResolvedValue({ ok: true, indexed: true });

    await runOne(p1);

    const updatePatch = updates.get('p1');
    expect(typeof updatePatch.quality_signals).toBe('object');
    expect(updatePatch.quality_signals.__raw).toMatch(/jsonb_set/);
    expect(updatePatch.quality_signals.__raw).toMatch(/'\{target_indexed\}'/);
    expect(updatePatch.quality_signals.bindings).toEqual([true]);
    expect(updatePatch.indexing_status).toBe('not_indexed');
  });

  test('omits the quality_signals write entirely when target indexation is unknown and streak unchanged', async () => {
    const p2 = {
      id: 'p2', status: 'live', live_url: 'https://dir.example.com/y',
      target_page: 'https://wavespestcontrol.com/wdo-inspection/', target_domain: 'dir.example.com',
      quality_signals: { omega_submitted: 'x' },
    };
    wireDb([p2]);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'indexed', cost: 0.01 });
    SearchConsole.inspectUrl.mockResolvedValue({ ok: false });

    await runOne(p2);

    const updatePatch = updates.get('p2');
    expect(updatePatch.quality_signals).toBeUndefined();
    expect(updatePatch.status).toBe('indexed');
  });
});

describe('link indexer — page deduplication and ordering', () => {
  test('groups rows sharing one page (www, case, trailing slash) into 1 lookup and writes all rows', async () => {
    const rows = [
      {
        id: 'r1', status: 'live', live_url: 'https://www.dir.example.com/Listing/',
        target_page: 'https://wavespestcontrol.com/pest-control/', target_domain: 'dir.example.com',
        last_index_check: null,
      },
      {
        id: 'r2', status: 'live', live_url: 'http://dir.example.com/listing',
        target_page: 'https://wavespestcontrol.com/termite-control/', target_domain: 'dir.example.com',
        last_index_check: '2026-12-01T00:00:00Z',
      },
    ];
    wireDb(rows);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'indexed', cost: 0.01 });
    SearchConsole.inspectUrl
      .mockResolvedValueOnce({ ok: true, indexed: true })
      .mockResolvedValueOnce({ ok: true, indexed: false });

    const res = await run();

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ pages: 1, answered: 1, indexed: 1, notIndexed: 0, unknown: 0, checked: 2 });
    expect(updates.get('r1').status).toBe('indexed');
    expect(updates.get('r1').quality_signals.bindings).toEqual([true]);
    expect(updates.get('r2').status).toBe('indexed');
    expect(updates.get('r2').quality_signals.bindings).toEqual([false]);
  });

  test('orders pages by oldest last_index_check, nulls first', async () => {
    const rows = [
      { id: 'newer', status: 'live', live_url: 'https://a.example.com/1', last_index_check: '2026-12-03T00:00:00Z' },
      { id: 'older', status: 'live', live_url: 'https://b.example.com/2', last_index_check: '2026-11-20T00:00:00Z' },
      { id: 'never', status: 'live', live_url: 'https://c.example.com/3', last_index_check: null },
    ];
    wireDb(rows);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'not_indexed', cost: 0.01 });

    await run({ budgetUsd: 0.03 });

    expect(dataforseo.checkIndexedDetailed.mock.calls.map((c) => c[0])).toEqual([
      'https://c.example.com/3',
      'https://b.example.com/2',
      'https://a.example.com/1',
    ]);
  });

  test('runOne updates every row sharing the same page with one lookup', async () => {
    const r1 = { id: 's1', status: 'live', live_url: 'https://dir.example.com/shared/', target_domain: 'dir.example.com' };
    const r2 = { id: 's2', status: 'live', live_url: 'https://www.dir.example.com/shared', target_domain: 'dir.example.com' };
    const other = { id: 's3', status: 'live', live_url: 'https://other.example.com/page', target_domain: 'other.example.com' };
    wireDb([r1, r2, other]);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'indexed', cost: 0.01 });

    const res = await runOne(r1);

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(1);
    expect(res.checked).toBe(2);
    expect(updates.has('s1')).toBe(true);
    expect(updates.has('s2')).toBe(true);
    expect(updates.has('s3')).toBe(false);
  });
});

describe('link indexer — spend budget, attempt cap, and free-failure retry', () => {
  test('stops starting lookups once spent reaches DAILY_BUDGET_USD ($0.10)', async () => {
    expect(DAILY_BUDGET_USD).toBe(0.10);
    const rows = Array.from({ length: 15 }, (_, i) => ({
      id: `p${i}`, status: 'live', live_url: `https://site${i}.example.com/page`, last_index_check: null,
    }));
    wireDb(rows);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'indexed', cost: 0.01 });

    const res = await run();

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(10);
    expect(res.pages).toBe(10);
    expect(Math.round(res.spentUsd * 100)).toBe(10);
  });

  test('enforces the 30-attempt hard stop even when every lookup fails free', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: `f${i}`, status: 'live', live_url: `https://fail${i}.example.com/page`, last_index_check: null,
    }));
    wireDb(rows);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'unknown', cost: 0 });

    const res = await run();

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(30);
    expect(res.attempts).toBe(30);
    expect(res.pages).toBe(15); // 15 pages * (1 try + 1 retry) = 30 attempts
    expect(res.spentUsd).toBe(0);
  });

  test('retries once immediately after a free failure (cost 0, unknown) and succeeds', async () => {
    const rows = [
      { id: 'r1', status: 'live', live_url: 'https://retry.example.com/page', last_index_check: null },
    ];
    wireDb(rows);
    dataforseo.checkIndexedDetailed
      .mockResolvedValueOnce({ verdict: 'unknown', cost: 0 })
      .mockResolvedValueOnce({ verdict: 'indexed', cost: 0.01 });

    const res = await run();

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({ pages: 1, answered: 1, indexed: 1, unknown: 0, attempts: 2 });
    expect(updates.get('r1').status).toBe('indexed');
  });

  test('does not retry a paid unknown result', async () => {
    const rows = [
      { id: 'r1', status: 'live', live_url: 'https://poison.example.com/page', last_index_check: null },
    ];
    wireDb(rows);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'unknown', cost: 0.01 });

    const res = await run();

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ pages: 1, answered: 0, unknown: 1, attempts: 1 });
  });
});

describe('link indexer — two-clean-no demotion and streak handling', () => {
  test('first not_indexed on an indexed row keeps indexed, sets streak=1, and clears last_index_check', async () => {
    const row = {
      id: 'idx1', status: 'indexed', indexing_status: 'indexed',
      live_url: 'https://dir.example.com/kept',
      quality_signals: { omega_submitted: '2026-11-01T00:00:00Z' },
    };
    wireDb([row]);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'not_indexed', cost: 0.01 });

    await run();

    const patch = updates.get('idx1');
    expect(patch.status).toBeUndefined();
    expect(patch.indexing_status).toBeUndefined();
    expect(patch.last_index_check).toBeNull();
    expect(patch.quality_signals.__raw).toMatch(/jsonb_set/);
    expect(patch.quality_signals.__raw).toMatch(/'\{index_no_streak\}'/);
    expect(patch.quality_signals.bindings).toEqual([1]);
  });

  test('second consecutive not_indexed demotes indexed row to live/not_indexed and resets streak=0', async () => {
    const row = {
      id: 'idx2', status: 'indexed', indexing_status: 'indexed',
      live_url: 'https://dir.example.com/demote',
      quality_signals: { index_no_streak: 1 },
    };
    wireDb([row]);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'not_indexed', cost: 0.01 });

    await run();

    const patch = updates.get('idx2');
    expect(patch.status).toBe('live');
    expect(patch.indexing_status).toBe('not_indexed');
    expect(patch.last_index_check).toBeInstanceOf(Date);
    expect(patch.quality_signals.__raw).toMatch(/'\{index_no_streak\}'/);
    expect(patch.quality_signals.bindings).toEqual([0]);
  });

  test('indexed verdict resets an existing index_no_streak to 0', async () => {
    const row = {
      id: 'idx3', status: 'indexed', indexing_status: 'indexed',
      live_url: 'https://dir.example.com/recovered',
      quality_signals: { index_no_streak: 1 },
    };
    wireDb([row]);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'indexed', cost: 0.01 });

    await run();

    const patch = updates.get('idx3');
    expect(patch.status).toBe('indexed');
    expect(patch.indexing_status).toBe('indexed');
    expect(patch.quality_signals.__raw).toMatch(/'\{index_no_streak\}'/);
    expect(patch.quality_signals.bindings).toEqual([0]);
  });

  test('unknown verdict leaves status, indexing_status, and streak unchanged and stamps last_index_check', async () => {
    const row = {
      id: 'idx4', status: 'indexed', indexing_status: 'indexed',
      live_url: 'https://dir.example.com/flaky',
      quality_signals: { index_no_streak: 1 },
    };
    wireDb([row]);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'unknown', cost: 0.01 });

    await run();

    const patch = updates.get('idx4');
    expect(patch.status).toBeUndefined();
    expect(patch.indexing_status).toBeUndefined();
    expect(patch.quality_signals).toBeUndefined();
    expect(patch.last_index_check).toBeInstanceOf(Date);
  });
});

describe('link indexer — DataForSEO 402 Payment Required early stop', () => {
  test('stops immediately on first paymentRequired without retrying or stamping last_index_check', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      id: `pay${i}`, status: 'live', live_url: `https://site${i}.example.com/page`, last_index_check: null,
    }));
    wireDb(rows);
    dataforseo.checkIndexedDetailed.mockResolvedValue({ verdict: 'unknown', cost: 0, paymentRequired: true });

    const res = await run();

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ pages: 0, answered: 0, indexed: 0, notIndexed: 0, unknown: 0, checked: 0, attempts: 1, spentUsd: 0 });
    expect(updates.size).toBe(0);
  });

  test('stops immediately when the immediate free-failure retry returns paymentRequired', async () => {
    const rows = [
      { id: 'r1', status: 'live', live_url: 'https://a.example.com/page', last_index_check: null },
      { id: 'r2', status: 'live', live_url: 'https://b.example.com/page', last_index_check: null },
    ];
    wireDb(rows);
    dataforseo.checkIndexedDetailed
      .mockResolvedValueOnce({ verdict: 'unknown', cost: 0 })
      .mockResolvedValueOnce({ verdict: 'unknown', cost: 0, paymentRequired: true });

    const res = await run();

    expect(dataforseo.checkIndexedDetailed).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({ pages: 0, checked: 0, attempts: 2, spentUsd: 0 });
    expect(updates.size).toBe(0);
  });
});
