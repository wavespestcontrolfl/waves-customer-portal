const mockUpdates = [];
let mockHistoryRow = null;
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
        where: jest.fn((arg, val) => {
          chain._where = val !== undefined ? { [arg]: val } : arg;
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
      };
      return chain;
    }
    throw new Error(`Unexpected table ${table}`);
  });
  fn.schema = { hasTable: jest.fn(async () => true) };
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/seo/dataforseo', () => ({ serpOrganic: jest.fn() }));

const dataforseo = require('../services/seo/dataforseo');
const AIOverviewTracker = require('../services/seo/ai-overview-tracker');

beforeEach(() => {
  mockUpdates.length = 0;
  mockHistoryRow = null;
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

  test('falls back to DataForSEO only when today row is missing and counts answer-element citations', async () => {
    let calls = 0;
    mockHistoryRow = (whereArg) => {
      if (whereArg && whereArg.check_date) return null; // no row for today
      calls++;
      return { id: `latest-${calls}` };
    };
    dataforseo.serpOrganic.mockResolvedValue({
      tasks: [{
        result: [{
          items: [{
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
          }],
        }],
      }],
    });

    const res = await AIOverviewTracker.trackDaily();

    expect(res).toEqual({ checked: 2, cited: 2, reused: 0 });
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(2);
    expect(mockUpdates).toHaveLength(2);
    expect(mockUpdates[0].ai_overview_cited).toBe(true);
    expect(JSON.parse(mockUpdates[0].ai_overview_sources)[0]).toMatchObject({ domain: 'wavespestcontrol.com', cited: true });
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
});
