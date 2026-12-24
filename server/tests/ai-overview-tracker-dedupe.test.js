const mockUpdates = [];
const mockUpserts = [];
let mockHistoryRow = null;
let mockUpsertWinner = null;
let mockPersistedDrops = [];
const mockKeywords = [
  { id: 'kw-1', keyword: 'pest control bradenton', primary_city: 'Bradenton', priority: 1 },
  { id: 'kw-2', keyword: 'termite treatment sarasota', primary_city: 'Sarasota', priority: 1 },
];

jest.mock('../models/db', () => {
  const fn = jest.fn((table) => {
    if (table === 'seo_target_keywords') {
      const chain = {
        where: jest.fn(() => Object.assign(Promise.resolve(mockKeywords), chain)),
        limit: jest.fn(async () => mockKeywords),
      };
      return chain;
    }
    if (table === 'seo_rank_history') {
      const chain = {
        where: jest.fn((arg, opOrVal, val) => {
          if (val !== undefined) {
            chain._where = { ...(chain._where || {}), [`${arg} ${opOrVal}`]: val };
          } else if (opOrVal !== undefined) {
            chain._where = { ...(chain._where || {}), [arg]: opOrVal };
          } else {
            chain._where = { ...(chain._where || {}), ...arg };
          }
          return chain;
        }),
        whereRaw: jest.fn((sql, bindings) => {
          chain._whereRaw = { sql, bindings };
          return chain;
        }),
        orderBy: jest.fn(() => chain),
        first: jest.fn(async () => {
          if (typeof mockHistoryRow === 'function') return mockHistoryRow(chain._where, chain._whereRaw);
          return mockHistoryRow;
        }),
        update: jest.fn(async (payload) => {
          mockUpdates.push(payload);
          return 1;
        }),
      };
      return chain;
    }
    throw new Error(`Unexpected table ${table}`);
  });
  fn.raw = jest.fn(async (sql, bindings) => {
    if (String(sql).includes('SELECT k.keyword')) {
      return { rows: mockPersistedDrops };
    }
    const [keyword_id, check_date, organic_position, map_pack_position, serp_features, ai_overview_cited, ai_overview_sources, competitor_positions] = bindings;
    const row = {
      sql,
      keyword_id,
      check_date,
      organic_position,
      map_pack_position,
      serp_features,
      ai_overview_cited,
      ai_overview_sources,
      competitor_positions,
    };
    mockUpserts.push(row);
    if (mockUpsertWinner) return { rows: [] };
    return { rows: [{ ai_overview_cited, organic_position, map_pack_position }] };
  });
  fn.schema = { hasTable: jest.fn(async () => true) };
  return fn;
});
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (_key, task) => task()),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/seo/dataforseo', () => ({ configured: true, serpOrganic: jest.fn(), isPaymentRequired: jest.fn(() => false) }));
jest.mock('../services/owner-alerts', () => ({
  recordOwnerAlert: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'notif-1' })),
}));
jest.mock('../services/ops-digest', () => ({
  resolveOpsDigest: jest.fn(async () => 0),
}));

const dataforseo = require('../services/seo/dataforseo');
const ownerAlerts = require('../services/owner-alerts');
const AIOverviewTracker = require('../services/seo/ai-overview-tracker');

beforeEach(() => {
  mockUpdates.length = 0;
  mockUpserts.length = 0;
  mockHistoryRow = null;
  mockUpsertWinner = null;
  mockPersistedDrops = [];
  jest.clearAllMocks();
  dataforseo.configured = true;
  dataforseo.isPaymentRequired.mockReturnValue(false);
  ownerAlerts.recordOwnerAlert.mockResolvedValue({ ok: true, channel: 'in_app', id: 'notif-1' });
});

describe('AIOverviewTracker.trackDaily deduplication', () => {
  test('reuses today rank-tracker SERP rows without making duplicate DataForSEO calls', async () => {
    mockHistoryRow = (whereArg) => {
      if (whereArg && whereArg.keyword_id === 'kw-1') {
        return { id: 'h-1', ai_overview_cited: true, serp_features: JSON.stringify({ ai_overview: true }) };
      }
      if (whereArg && whereArg.keyword_id === 'kw-2') {
        return { id: 'h-2', ai_overview_cited: false, serp_features: JSON.stringify({ ai_overview: false }) };
      }
      return null;
    };

    const res = await AIOverviewTracker.trackDaily();

    expect(res).toEqual({ checked: 2, cited: 1, reused: 2 });
    expect(dataforseo.serpOrganic).not.toHaveBeenCalled();
    expect(mockUpdates).toHaveLength(0);
    expect(mockUpserts).toHaveLength(0);
  });

  test('inserts a separate same-day row instead of overwriting Sunday history when today row is missing', async () => {
    mockHistoryRow = (whereArg) => {
      if (whereArg && whereArg.check_date) return null; // no row for today
      return { id: 'sunday-historical-row' };
    };
    dataforseo.serpOrganic.mockResolvedValue({
      tasks: [{
        result: [{
          items: [
            { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 3 },
            {
              type: 'ai_overview',
              references: [
                { domain: 'www.orkin.com', url: 'https://www.orkin.com/fl', title: 'Orkin' },
              ],
              items: [{
                type: 'ai_overview_element',
                text: 'Waves Pest Control handles Sarasota termites.',
                references: [
                  { domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/termite-control-sarasota-fl/', title: 'Termite Control Sarasota' },
                ],
              }],
            },
          ],
        }],
      }],
    });

    const res = await AIOverviewTracker.trackDaily();

    expect(res).toEqual({ checked: 2, cited: 2, reused: 0 });
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(2);
    expect(mockUpdates).toHaveLength(0);
    expect(mockUpserts).toHaveLength(2);
    expect(mockUpserts[0].keyword_id).toBe('kw-1');
    expect(mockUpserts[0].organic_position).toBe(3);
    expect(mockUpserts[0].ai_overview_cited).toBe(true);
    expect(JSON.parse(mockUpserts[0].ai_overview_sources)[0]).toMatchObject({ domain: 'wavespestcontrol.com', cited: true });
  });

  test('upserts today unpopulated shell row via conditional ON CONFLICT WHERE that preserves concurrent populated rank snapshots', async () => {
    mockHistoryRow = (whereArg) => {
      if (whereArg && whereArg.check_date) return { id: `today-${whereArg.keyword_id}`, serp_features: '{}' };
      return null;
    };
    dataforseo.serpOrganic.mockResolvedValue({
      tasks: [{
        result: [{
          items: [{
            type: 'ai_overview',
            items: [{
              type: 'ai_overview_element',
              text: 'Waves Pest Control handles Bradenton pests.',
              references: [{ domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/', title: 'Waves' }],
            }],
          }],
        }],
      }],
    });

    const res = await AIOverviewTracker.trackDaily();

    expect(res).toEqual({ checked: 2, cited: 2, reused: 0 });
    expect(mockUpdates).toHaveLength(0);
    expect(mockUpserts).toHaveLength(2);
    expect(mockUpserts[0].sql).toContain('ON CONFLICT (keyword_id, check_date) DO UPDATE SET');
    expect(mockUpserts[0].sql).toContain("WHERE (seo_rank_history.serp_features IS NULL OR (seo_rank_history.serp_features - 'query_key' - 'fallback') = '{}'::jsonb OR COALESCE(seo_rank_history.serp_features->>'fallback', '') = 'gsc')");
    expect(mockUpserts[0].sql).toContain('RETURNING ai_overview_cited, organic_position');
  });

  test('persists valid searches returning no AI Overview so dashboard clears stale citations and same-day reruns reuse the row, while skipping failed API responses', async () => {
    const storedToday = new Map();
    mockHistoryRow = (whereArg) => {
      if (whereArg && whereArg.check_date) return storedToday.get(whereArg.keyword_id) || null;
      return { id: 'sunday-cited', ai_overview_cited: true };
    };
    // Valid SERP with no AI Overview for kw-1; failed/null API response for kw-2.
    dataforseo.serpOrganic
      .mockResolvedValueOnce({
        tasks: [{
          result: [{
            items: [{ type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 4 }],
          }],
        }],
      })
      .mockResolvedValueOnce(null);

    const first = await AIOverviewTracker.trackDaily();
    expect(first).toEqual({ checked: 1, cited: 0, reused: 0 });
    expect(mockUpserts).toHaveLength(1);
    expect(mockUpserts[0].keyword_id).toBe('kw-1');
    expect(mockUpserts[0].organic_position).toBe(4);
    expect(mockUpserts[0].ai_overview_cited).toBe(false);
    expect(JSON.parse(mockUpserts[0].ai_overview_sources)).toEqual([]);
    expect(JSON.parse(mockUpserts[0].serp_features)).toMatchObject({ ai_overview: false });

    // Simulate today's persisted row now present in DB: second same-day scan reuses kw-1 at $0,
    // and empty/null items SERP payloads for kw-2 are skipped without persisting or counting as checked.
    storedToday.set('kw-1', mockUpserts[0]);
    dataforseo.serpOrganic.mockResolvedValueOnce({ tasks: [{ result: [{ items: [] }] }] });
    const second = await AIOverviewTracker.trackDaily();
    expect(second).toEqual({ checked: 1, cited: 0, reused: 1 });
    expect(mockUpserts).toHaveLength(1);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(3);

    dataforseo.serpOrganic.mockResolvedValueOnce({ tasks: [{ result: [{ items: null }] }] });
    const third = await AIOverviewTracker.trackDaily();
    expect(third).toEqual({ checked: 1, cited: 0, reused: 1 });
    expect(mockUpserts).toHaveLength(1);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(4);
  });

  test('does not count unconfigured or 402 payment-required AI Overview checks as completed', async () => {
    mockHistoryRow = () => null;
    dataforseo.configured = false;

    const unconfigured = await AIOverviewTracker.trackDaily();
    expect(unconfigured).toEqual({ checked: 0, cited: 0, reused: 0 });
    expect(dataforseo.serpOrganic).not.toHaveBeenCalled();

    dataforseo.configured = true;
    dataforseo.isPaymentRequired
      .mockReturnValueOnce(false) // before serpOrganic
      .mockReturnValueOnce(true); // after serpOrganic returns null on 402
    dataforseo.serpOrganic.mockResolvedValueOnce(null);

    const paused = await AIOverviewTracker.trackDaily();
    expect(paused).toEqual({ checked: 0, cited: 0, reused: 0 });
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(1);
  });

  test('getDashboard excludes explicitly uncited potential sources from citationCounts while keeping metadata', async () => {
    mockHistoryRow = (whereArg) => {
      if (whereArg?.keyword_id === 'kw-1') {
        return {
          ai_overview_cited: false,
          ai_overview_sources: JSON.stringify([
            { domain: 'orkin.com', url: 'https://www.orkin.com/fl', cited: true },
            { domain: 'turnerpest.com', url: 'https://www.turnerpest.com/fl', cited: false },
          ]),
        };
      }
      return {
        ai_overview_cited: false,
        ai_overview_sources: JSON.stringify([
          { domain: 'legacy-rival.com', snippet: 'Legacy row without cited flag' },
        ]),
      };
    };

    const dash = await AIOverviewTracker.getDashboard();

    expect(dash.citationCounts).toEqual({ 'orkin.com': 1, 'legacy-rival.com': 1 });
    expect(dash.results[0].sources).toHaveLength(2);
    expect(dash.results[0].aioPresent).toBe(true);
  });

  test('getDashboard filters by query_key before selecting latest row and ignores stale citations', async () => {
    const seenBindings = [];
    mockHistoryRow = (whereArg, whereRawArg) => {
      if (whereRawArg) seenBindings.push(whereRawArg.bindings);
      if (whereArg?.keyword_id === 'kw-1') {
        return {
          ai_overview_cited: true,
          serp_features: JSON.stringify({ ai_overview: true, query_key: 'pest control sarasota|sarasota' }),
          ai_overview_sources: JSON.stringify([{ domain: 'wavespestcontrol.com', cited: true }]),
        };
      }
      return {
        ai_overview_cited: true,
        serp_features: JSON.stringify({ ai_overview: true, query_key: 'termite treatment sarasota|sarasota' }),
        ai_overview_sources: JSON.stringify([{ domain: 'wavespestcontrol.com', cited: true }]),
      };
    };

    const dash = await AIOverviewTracker.getDashboard();

    expect(seenBindings).toEqual([['pest control bradenton|bradenton'], ['termite treatment sarasota|sarasota']]);
    expect(dash.results[0]).toMatchObject({ keyword: 'pest control bradenton', aioPresent: false, wavesCited: false, sources: [] });
    expect(dash.results[1]).toMatchObject({ keyword: 'termite treatment sarasota', aioPresent: true, wavesCited: true });
    expect(dash.wavesCited).toBe(1);
  });

  test('getDashboard counts an AI Overview the page showed even when its sources were not read, and calls nothing a gap it cannot see', async () => {
    const seenSql = [];
    mockHistoryRow = (whereArg, whereRawArg) => {
      seenSql.push(whereRawArg.sql);
      const shown = whereArg?.keyword_id === 'kw-1';
      return {
        check_date: '2026-12-20',
        ai_overview_cited: false,
        serp_features: JSON.stringify({ ai_overview: shown, faq: false }),
        ai_overview_sources: '[]',
      };
    };

    const dash = await AIOverviewTracker.getDashboard();

    expect(dash.results[0]).toMatchObject({ aioPresent: true, sourcesRead: false, wavesCited: false });
    expect(dash.results[1]).toMatchObject({ aioPresent: false, sourcesRead: false });
    // Both were checked: the second is a page read that showed no AI Overview.
    expect(dash).toMatchObject({ total: 2, checked: 2, withAIO: 1, withSources: 0, wavesCited: 0, quickWins: [] });
    // The latest row must be one that says something about an AI Overview: the empty row a failed check leaves is skipped.
    expect(seenSql[0]).toContain("jsonb_exists(serp_features, 'ai_overview')");
  });

  test('getDashboard lists a keyword as missing Waves only when its sources were read, and a keyword never checked shows nothing', async () => {
    mockHistoryRow = (whereArg) => (whereArg?.keyword_id === 'kw-1' ? {
      check_date: '2026-12-20',
      ai_overview_cited: false,
      serp_features: JSON.stringify({ ai_overview: true }),
      ai_overview_sources: JSON.stringify([{ domain: 'orkin.com', cited: true }]),
    } : null);

    const dash = await AIOverviewTracker.getDashboard();

    // Never checked is not "no AI Overview": the row and the count say it was not looked for.
    expect(dash.results[1]).toMatchObject({ checked: false, aioPresent: false, sourcesRead: false, wavesCited: false, sources: [] });
    expect(dash).toMatchObject({ total: 2, checked: 1, withAIO: 1, withSources: 1, wavesCited: 0, citationCounts: { 'orkin.com': 1 } });
    expect(dash.quickWins.map((r) => r.keyword)).toEqual(['pest control bradenton']);
  });

  test('getDashboard does not call an answer read when the only stored sources are uncited reference metadata', async () => {
    mockHistoryRow = (whereArg) => ({
      check_date: '2026-12-20',
      ai_overview_cited: false,
      // The first page stored no "ai_overview" flag: its references alone show that an answer was there.
      serp_features: JSON.stringify(whereArg?.keyword_id === 'kw-1' ? { faq: false } : { ai_overview: true }),
      // kw-1: top-level references only. kw-2: a source from before the flag existed, which counts as cited.
      ai_overview_sources: JSON.stringify(whereArg?.keyword_id === 'kw-1' ? [{ domain: 'orkin.com', cited: false }] : [{ domain: 'terminix.com' }]),
    });

    const dash = await AIOverviewTracker.getDashboard();

    expect(dash.results[0]).toMatchObject({ checked: true, aioPresent: true, sourcesRead: false, wavesCited: false });
    expect(dash.results[1]).toMatchObject({ checked: true, aioPresent: true, sourcesRead: true, wavesCited: false });
    // Only the answer whose citations were read can be one that leaves Waves out.
    expect(dash).toMatchObject({ total: 2, checked: 2, withAIO: 2, withSources: 1, wavesCited: 0, citationCounts: { 'terminix.com': 1 } });
    expect(dash.quickWins.map((r) => r.keyword)).toEqual(['termite treatment sarasota']);
  });

  test('when a concurrent populated RankTracker row wins the conflict, returns the winner citation flag and reconciles the single shared daily alert', async () => {
    let todayReadCount = 0;
    mockUpsertWinner = { ai_overview_cited: false, organic_position: 9, serp_features: JSON.stringify({ ai_overview: false }) };
    mockPersistedDrops = [{ keyword: 'pest control bradenton', city: 'Bradenton', prev: 2, curr: 9 }];
    mockHistoryRow = (whereArg) => {
      if (whereArg && whereArg.check_date) {
        todayReadCount++;
        // Calls 1 & 2 (pre-claim + inside-claim recheck) see no row; call 3 (post-conflict winner read) sees RankTracker winner.
        return todayReadCount % 3 === 0 ? mockUpsertWinner : null;
      }
      return null;
    };
    dataforseo.serpOrganic.mockResolvedValue({
      tasks: [{
        result: [{
          items: [
            { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 9 },
            {
              type: 'ai_overview',
              items: [{
                type: 'ai_overview_element',
                text: 'Waves Pest Control handles Bradenton pests.',
                references: [{ domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/', title: 'Waves' }],
              }],
            },
          ],
        }],
      }],
    });

    const res = await AIOverviewTracker.trackDaily();

    expect(res).toEqual({ checked: 2, cited: 0, reused: 0 });
    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledTimes(1);
    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledWith(
      'seo-rank-drops',
      expect.objectContaining({
        dedupeKey: expect.stringMatching(/^owner-alert:seo-rank-drops:\d{4}-\d{2}-\d{2}$/),
      }),
    );
  });

  test('rebuilds the shared daily seo-rank-drops owner alert from persisted snapshots when a weekday AI Overview scan writes a drop', async () => {
    mockHistoryRow = () => null;
    mockPersistedDrops = [
      { keyword: 'pest control bradenton', city: 'Bradenton', prev: 3, curr: 8 },
    ];
    dataforseo.serpOrganic.mockResolvedValue({
      tasks: [{
        result: [{
          items: [
            { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 8 },
          ],
        }],
      }],
    });

    await AIOverviewTracker.trackDaily();

    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledTimes(1);
    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledWith(
      'seo-rank-drops',
      expect.objectContaining({
        dedupeKey: expect.stringMatching(/^owner-alert:seo-rank-drops:\d{4}-\d{2}-\d{2}$/),
        text: expect.stringContaining('3→8 (↓5)'),
      }),
    );
  });

  test('skips incrementing checked when guarded snapshot insert is rejected and no matching populated winner exists', async () => {
    mockUpsertWinner = { rejected: true };
    mockHistoryRow = () => null;
    dataforseo.serpOrganic.mockResolvedValue({
      tasks: [{
        result: [{
          items: [
            { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 4 },
          ],
        }],
      }],
    });

    const res = await AIOverviewTracker.trackDaily();

    expect(res).toEqual({ checked: 0, cited: 0, reused: 0 });
  });
});
