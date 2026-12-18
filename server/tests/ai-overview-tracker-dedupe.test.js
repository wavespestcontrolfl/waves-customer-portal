const mockUpdates = [];
const mockInserts = [];
const mockMerges = [];
let mockHistoryRow = null;
let mockPersistedCited = null;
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
        orderBy: jest.fn(() => chain),
        first: jest.fn(async () => {
          if (typeof mockHistoryRow === 'function') return mockHistoryRow(chain._where);
          return mockHistoryRow;
        }),
        update: jest.fn(async (payload) => {
          mockUpdates.push(payload);
          return 1;
        }),
        insert: jest.fn((payload) => {
          mockInserts.push(payload);
          return {
            onConflict: jest.fn((cols) => ({
              merge: jest.fn((mergeSpec) => {
                mockMerges.push({ cols, mergeSpec });
                return {
                  returning: jest.fn(async () => [{
                    ai_overview_cited: mockPersistedCited !== null ? mockPersistedCited : payload.ai_overview_cited,
                    organic_position: payload.organic_position,
                  }]),
                };
              }),
            })),
          };
        }),
      };
      return chain;
    }
    throw new Error(`Unexpected table ${table}`);
  });
  fn.raw = jest.fn((sql) => ({ __raw: sql }));
  fn.schema = { hasTable: jest.fn(async () => true) };
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/seo/dataforseo', () => ({ serpOrganic: jest.fn() }));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: jest.fn(async () => {}) }));

const dataforseo = require('../services/seo/dataforseo');
const ownerAlerts = require('../services/owner-alerts');
const AIOverviewTracker = require('../services/seo/ai-overview-tracker');

beforeEach(() => {
  mockUpdates.length = 0;
  mockInserts.length = 0;
  mockMerges.length = 0;
  mockHistoryRow = null;
  mockPersistedCited = null;
  jest.clearAllMocks();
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
    expect(mockInserts).toHaveLength(2);
    expect(mockInserts[0].keyword_id).toBe('kw-1');
    expect(mockInserts[0].organic_position).toBe(3);
    expect(mockInserts[0].ai_overview_cited).toBe(true);
    expect(JSON.parse(mockInserts[0].ai_overview_sources)[0]).toMatchObject({ domain: 'wavespestcontrol.com', cited: true });
  });

  test('upserts today unpopulated shell row via conflict-safe merge that preserves concurrent populated rank snapshots', async () => {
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
    expect(mockInserts).toHaveLength(2);
    expect(mockMerges).toHaveLength(2);
    expect(mockMerges[0].cols).toEqual(['keyword_id', 'check_date']);
    expect(mockMerges[0].mergeSpec.organic_position.__raw).toContain('ELSE seo_rank_history.organic_position END');
    expect(mockMerges[0].mergeSpec.serp_features.__raw).toContain('ELSE seo_rank_history.serp_features END');
    expect(mockMerges[0].mergeSpec.competitor_positions.__raw).toContain('ELSE seo_rank_history.competitor_positions END');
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
    expect(first).toEqual({ checked: 2, cited: 0, reused: 0 });
    expect(mockInserts).toHaveLength(1);
    expect(mockInserts[0].keyword_id).toBe('kw-1');
    expect(mockInserts[0].organic_position).toBe(4);
    expect(mockInserts[0].ai_overview_cited).toBe(false);
    expect(JSON.parse(mockInserts[0].ai_overview_sources)).toEqual([]);
    expect(JSON.parse(mockInserts[0].serp_features)).toMatchObject({ ai_overview: false });

    // Simulate today's persisted row now present in DB: second same-day scan reuses kw-1 at $0,
    // and empty/null items SERP payloads for kw-2 are skipped without persisting or blocking retries.
    storedToday.set('kw-1', mockInserts[0]);
    dataforseo.serpOrganic.mockResolvedValueOnce({ tasks: [{ result: [{ items: [] }] }] });
    const second = await AIOverviewTracker.trackDaily();
    expect(second).toEqual({ checked: 2, cited: 0, reused: 1 });
    expect(mockInserts).toHaveLength(1);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(3); // only kw-2 retried, kw-1 reused

    dataforseo.serpOrganic.mockResolvedValueOnce({ tasks: [{ result: [{ items: null }] }] });
    const third = await AIOverviewTracker.trackDaily();
    expect(third).toEqual({ checked: 2, cited: 0, reused: 1 });
    expect(mockInserts).toHaveLength(1);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(4);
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

  test('reports the persisted ai_overview_cited value when a concurrent populated rank snapshot wins the conflict', async () => {
    mockHistoryRow = () => null;
    mockPersistedCited = false;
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

    expect(res).toEqual({ checked: 2, cited: 0, reused: 0 });
  });

  test('records a shared seo-rank-drops owner alert when a weekday AI Overview scan detects a 3+ position drop', async () => {
    mockHistoryRow = (whereArg) => {
      if (whereArg && whereArg['check_date <']) return { organic_position: 3 };
      return null;
    };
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
        dedupeKey: expect.stringMatching(/^owner-alert:seo-rank-drops:aio:\d{4}-\d{2}-\d{2}$/),
        text: expect.stringContaining('3→8 (↓5)'),
      }),
    );
  });
});
