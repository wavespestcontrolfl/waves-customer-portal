/**
 * query_seo_rankings answers from the rank tracker's dashboard, so the bar and
 * the SEO Dashboard never disagree. It used its own query, where a keyword
 * that left page one, entered it, or was never checked all read "stable".
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn(() => { throw new Error('query_seo_rankings must not query on its own'); }));
jest.mock('../services/seo/rank-tracker', () => ({ getDashboard: jest.fn() }));

const rankTracker = require('../services/seo/rank-tracker');
const { executeSeoTool } = require('../services/intelligence-bar/seo-tools');

const row = (keyword, movement, extra = {}) => ({
  keyword, primary_city: 'Bradenton', service_category: 'pest_control', monthly_volume: 100, target_url: 'https://www.wavespestcontrol.com/',
  currentPosition: null, previousPosition: null, delta: null, movement, mapPackPosition: null, aiOverviewCited: false, checkedOn: '2026-12-20', ...extra,
});

const RANKINGS = [
  row('pest control bradenton', 'improving', { currentPosition: 3, previousPosition: 7, delta: 4 }),
  row('termite control venice', 'lost', { previousPosition: 9, primary_city: 'Venice', service_category: 'termite' }),
  row('lawn care sarasota', 'declining', { currentPosition: 9, previousPosition: 5, delta: -4, primary_city: 'Sarasota', service_category: 'lawn_care' }),
  row('mosquito control parrish', 'new', { currentPosition: 8, primary_city: 'Parrish' }),
  row('rodent control bradenton', 'unranked', { mapPackPosition: 2 }),
  row('ant control bradenton', 'unchecked', { checkedOn: null, currentPosition: undefined, mapPackPosition: undefined, aiOverviewCited: undefined }),
];

beforeEach(() => {
  rankTracker.getDashboard.mockReset().mockResolvedValue({ rankings: RANKINGS });
});

describe('query_seo_rankings', () => {
  test('reports the tracker\'s movement for every keyword and counts leaving or entering page one', async () => {
    const out = await executeSeoTool('query_seo_rankings', { days_back: 14 });

    expect(rankTracker.getDashboard).toHaveBeenCalledWith(14);
    expect(out).toMatchObject({ compare_days: 14, total: 6, drops: 2, gains: 2 });
    expect(out.keywords[1]).toEqual({
      keyword: 'termite control venice', city: 'Venice', category: 'termite',
      current_position: null, previous_position: 9, change: null, direction: 'lost', checked_on: '2026-12-20',
      map_pack: null, ai_overview: false, volume: 100, target_url: 'https://www.wavespestcontrol.com/',
    });
    expect(out.keywords.map((k) => k.direction)).toEqual(['improving', 'lost', 'declining', 'new', 'unranked', 'unchecked']);
    // A keyword with no check says so instead of reading as a position or a "stable" row.
    expect(out.keywords[5]).toMatchObject({ current_position: null, change: null, direction: 'unchecked', checked_on: null, map_pack: null, ai_overview: null });
  });

  test('only_drops includes a keyword that left page one; only_gains one that entered it', async () => {
    const drops = await executeSeoTool('query_seo_rankings', { only_drops: true });
    expect(drops.keywords.map((k) => k.keyword)).toEqual(['termite control venice', 'lawn care sarasota']);

    const gains = await executeSeoTool('query_seo_rankings', { only_gains: true });
    expect(gains.keywords.map((k) => k.keyword)).toEqual(['pest control bradenton', 'mosquito control parrish']);
    expect(rankTracker.getDashboard).toHaveBeenLastCalledWith(7);
  });

  test('filters by keyword, city and category before the limit is applied', async () => {
    const byCity = await executeSeoTool('query_seo_rankings', { city: 'braden', limit: 2 });
    expect(byCity.keywords.map((k) => k.keyword)).toEqual(['pest control bradenton', 'rodent control bradenton']);

    const byWord = await executeSeoTool('query_seo_rankings', { keyword: 'CONTROL', service_category: 'termite' });
    expect(byWord.keywords.map((k) => k.keyword)).toEqual(['termite control venice']);

    // The drop sits third in the list: a limit of one must not cut it off before the filter runs.
    const lastDrop = await executeSeoTool('query_seo_rankings', { keyword: 'lawn', only_drops: true, limit: 1 });
    expect(lastDrop.keywords.map((k) => k.keyword)).toEqual(['lawn care sarasota']);
  });
});
