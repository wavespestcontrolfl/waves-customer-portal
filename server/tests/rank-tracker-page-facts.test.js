// The rank tracker stores what each result page held (serp_features.page): counts and public result
// domains. From 2026-11-06 no check found Waves or a tracked rival and the stored row could not say why.

const mockInserted = [];
const mockChain = {
  where: jest.fn(() => mockChain),
  orderBy: jest.fn(() => mockChain),
  first: jest.fn(async () => null),
  insert: jest.fn((row) => { mockInserted.push(row); return mockChain; }),
  onConflict: jest.fn(() => mockChain),
  merge: jest.fn(async () => 1),
  ignore: jest.fn(async () => 0),
};
jest.mock('../models/db', () => jest.fn(() => mockChain));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/seo/dataforseo', () => ({ configured: true, serpOrganic: jest.fn(), isPaymentRequired: jest.fn(() => false) }));

const dataforseo = require('../services/seo/dataforseo');
const tracker = require('../services/seo/rank-tracker');

const { pageFacts } = tracker._private;
const page = (items) => ({ tasks: [{ result: [{ items }] }] });
const keyword = { id: 'kw-1', keyword: 'pest control example town', primary_city: 'Bradenton' };

beforeEach(() => {
  mockInserted.length = 0;
  jest.clearAllMocks();
  mockChain.first.mockResolvedValue(null);
  dataforseo.isPaymentRequired.mockReturnValue(false);
});

describe('pageFacts', () => {
  test('counts item types, organic results and repaired results, and keeps the first five domains', () => {
    const items = [
      { type: 'people_also_ask' },
      { type: 'organic', domain: 'WWW.Example-One.com', url: 'https://WWW.Example-One.com/pest', rank_absolute: 2, checks: ['from_web'] },
      { type: 'organic', domain: 'google.com', url: 'https://www.google.com/url?q=https://example-two.com/a&sa=U', rank_absolute: 3 },
      { type: 'local_pack' },
      { type: 'local_pack' },
      { type: 'organic', domain: 'example-three.com', rank_absolute: 6, checks: { from_web: true } },
      { type: 'organic', domain: 'example-four.com', rank_absolute: 7, checks: { from_web: false } },
      { type: 'organic', domain: 'example-five.com', rank_absolute: 8, checks: ['other_check'] },
      { type: 'organic', domain: 'example-six.com', rank_absolute: 9, checks: 'from_web' },
    ];
    expect(pageFacts(items)).toEqual({
      items: 9,
      types: { people_also_ask: 1, organic: 6, local_pack: 2 },
      organic: 6,
      repaired: 2,
      top_domains: ['www.example-one.com', 'google.com', 'example-three.com', 'example-four.com', 'example-five.com'],
      top_hosts: ['www.example-one.com', 'www.google.com>example-two.com', '', '', ''],
    });
  });

  test('the result host reads the URL, follows a Google redirect link to its target, and never throws', () => {
    const { resultHost } = tracker._private;
    expect(resultHost('https://Example-Rival.com/pests')).toBe('example-rival.com');
    expect(resultHost('https://www.google.com/url?url=https://www.example-site.com/x')).toBe('www.google.com>www.example-site.com');
    expect(resultHost('https://www.google.com/search?q=pest+control')).toBe('www.google.com');
    expect(resultHost('https://www.google.com/search?q=https://example-site.com')).toBe('www.google.com');
    expect(resultHost('https://google.example-site.com/url?q=https://other-site.com')).toBe('google.example-site.com');
    expect(resultHost('https://www.google.co.uk/url?q=https://example-site.com')).toBe('www.google.co.uk>example-site.com');
    expect(resultHost('not a url')).toBe('');
    expect(resultHost(undefined)).toBe('');
  });

  test('a page with no organic result, a missing list and a broken item all give counts, never a throw', () => {
    expect(pageFacts([{ type: 'ai_overview' }, { type: 'people_also_ask' }])).toEqual({
      items: 2, types: { ai_overview: 1, people_also_ask: 1 }, organic: 0, repaired: 0, top_domains: [], top_hosts: [],
    });
    expect(pageFacts(undefined)).toEqual({ items: 0, types: {}, organic: 0, repaired: 0, top_domains: [], top_hosts: [] });
    expect(pageFacts([null, {}, { type: 'organic' }])).toEqual({
      items: 2, types: { unknown: 1, organic: 1 }, organic: 1, repaired: 0, top_domains: [''], top_hosts: [''],
    });
  });
});

describe('checkKeyword', () => {
  test('stores the page facts beside the features, and still finds Waves and a tracked rival', async () => {
    dataforseo.serpOrganic.mockResolvedValue(page([
      { type: 'people_also_ask' },
      { type: 'organic', domain: 'www.orkin.com', rank_absolute: 2 },
      { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 4, checks: ['from_web'] },
    ]));

    const result = await tracker.checkKeyword(keyword, '2026-11-22');

    expect(result.organicPosition).toBe(4);
    expect(mockInserted).toHaveLength(1);
    expect(mockInserted[0].organic_position).toBe(4);
    expect(JSON.parse(mockInserted[0].competitor_positions)).toEqual([{ domain: 'orkin.com', position: 2 }]);
    const features = JSON.parse(mockInserted[0].serp_features);
    expect(features.paa).toBe(true);
    expect(features.page).toEqual({
      items: 3,
      types: { people_also_ask: 1, organic: 2 },
      organic: 2,
      repaired: 1,
      top_domains: ['www.orkin.com', 'www.wavespestcontrol.com'],
      top_hosts: ['', ''],
    });
  });

  test('a page of unrelated results stores no position and names what it held', async () => {
    dataforseo.serpOrganic.mockResolvedValue(page([
      { type: 'organic', domain: 'unrelated-example.net', rank_absolute: 1 },
      { type: 'organic', domain: 'another-example.org', rank_absolute: 2 },
    ]));

    await tracker.checkKeyword(keyword, '2026-11-22');

    expect(mockInserted[0].organic_position).toBeNull();
    expect(JSON.parse(mockInserted[0].competitor_positions)).toEqual([]);
    expect(JSON.parse(mockInserted[0].serp_features).page).toEqual({
      items: 2, types: { organic: 2 }, organic: 2, repaired: 0, top_domains: ['unrelated-example.net', 'another-example.org'], top_hosts: ['', ''],
    });
  });

  test('no result or empty items from DataForSEO uses ignore() so it never overwrites a valid same-day snapshot', async () => {
    for (const payload of [null, { tasks: [{ result: [{ items: null }] }] }, { tasks: [{ result: [{ items: [] }] }] }]) {
      mockInserted.length = 0;
      mockChain.ignore.mockClear();
      mockChain.merge.mockClear();
      dataforseo.serpOrganic.mockResolvedValueOnce(payload);

      await tracker.checkKeyword(keyword, '2026-11-22');

      expect(mockInserted[0].organic_position).toBeNull();
      expect(JSON.parse(mockInserted[0].serp_features)).toEqual({});
      expect(mockChain.ignore).toHaveBeenCalledTimes(1);
      expect(mockChain.merge).not.toHaveBeenCalled();
    }
  });

  test('finds Waves and rivals through repaired google.com/url?q= wrappers, captures map pack rank, and distinguishes AIO citations from top-level references', async () => {
    dataforseo.serpOrganic.mockResolvedValue(page([
      {
        type: 'ai_overview',
        references: [
          { domain: 'www.orkin.com', url: 'https://www.orkin.com/locations/florida-pest-control', title: 'Orkin FL' },
        ],
        items: [
          {
            type: 'ai_overview_element',
            text: 'Local pest control providers in Bradenton include Waves Pest Control.',
            references: [
              { domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/pest-control-bradenton-fl/', title: 'Pest Control in Bradenton, FL' },
            ],
          },
        ],
      },
      {
        type: 'local_pack',
        items: [
          { title: 'Rival Pest Co', domain: 'rivalpest.example', rank_group: 1 },
          { title: 'Waves Pest Control Lakewood Ranch', domain: 'www.wavespestcontrol.com', rank_group: 2 },
        ],
      },
      {
        type: 'organic',
        domain: 'google.com',
        url: 'https://www.google.com/url?q=https://www.turnerpest.com/pest-control/bradenton/&sa=U',
        rank_absolute: 3,
        checks: ['from_web'],
      },
      {
        type: 'organic',
        domain: 'google.com',
        url: 'https://www.google.com/url?q=https://www.wavespestcontrol.com/pest-control-bradenton-fl/&sa=U',
        rank_absolute: 6,
        checks: ['from_web'],
      },
    ]));

    const result = await tracker.checkKeyword(keyword, '2026-11-29');

    expect(result.organicPosition).toBe(6);
    expect(result.mapPackPosition).toBe(2);
    expect(mockInserted[0].organic_position).toBe(6);
    expect(mockInserted[0].map_pack_position).toBe(2);
    expect(mockInserted[0].ai_overview_cited).toBe(true);
    const savedSources = JSON.parse(mockInserted[0].ai_overview_sources);
    expect(savedSources).toHaveLength(2);
    expect(savedSources[0]).toMatchObject({ domain: 'wavespestcontrol.com', cited: true });
    expect(savedSources[1]).toMatchObject({ domain: 'orkin.com', cited: false });
    expect(JSON.parse(mockInserted[0].competitor_positions)).toEqual([{ domain: 'turnerpest.com', position: 3 }]);
  });

  test('top-level aio.references without an answer-element citation keeps source metadata without marking wavesCited true', () => {
    const { extractAiOverviewSources } = tracker._private;
    const res = extractAiOverviewSources({
      type: 'ai_overview',
      references: [
        { domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/pest-control-bradenton-fl/', title: 'Waves Bradenton' },
      ],
      items: [
        {
          type: 'ai_overview_element',
          text: 'General pest control answer.',
          references: [{ domain: 'www.orkin.com', url: 'https://www.orkin.com/fl', title: 'Orkin' }],
        },
      ],
    });
    expect(res.wavesCited).toBe(false);
    expect(res.sources).toEqual([
      expect.objectContaining({ domain: 'orkin.com', cited: true }),
      expect.objectContaining({ domain: 'wavespestcontrol.com', cited: false }),
    ]);
  });

  test('findMapPackPosition supports flat local_pack entries, skips paid ads, and resolves target URLs cleanly', () => {
    const { findMapPackPosition, resolveTargetUrlForKeyword } = tracker._private;
    expect(findMapPackPosition([
      { type: 'local_pack', title: 'Sponsored Rival', is_paid: true, rank_group: 1 },
      { type: 'local_pack', title: 'Other Pest Co', rank_group: 1 },
      { type: 'local_pack', title: 'Waves Pest Control Sarasota', rank_group: 2 },
    ])).toBe(2);
    expect(resolveTargetUrlForKeyword({ keyword: 'exterminator sarasota', primary_city: 'Sarasota' })).toBe('/pest-control-sarasota-fl/');
    expect(resolveTargetUrlForKeyword({ keyword: 'termite inspection venice fl', primary_city: 'Venice' })).toBe('/termite-control-venice-fl/');
    expect(resolveTargetUrlForKeyword({ keyword: 'lawn care lakewood ranch', primary_city: 'Lakewood Ranch' })).toBe('/lawn-care-lakewood-ranch-fl/');
    expect(resolveTargetUrlForKeyword({ keyword: 'pest control near me', primary_city: null })).toBe('/pest-control-services/');
  });

  test('skips rank-history upsert and stops trackRanks when DataForSEO 402 payment cooldown is active', async () => {
    dataforseo.isPaymentRequired
      .mockReturnValueOnce(false) // before serpOrganic
      .mockReturnValueOnce(true); // after serpOrganic returns null on 402
    dataforseo.serpOrganic.mockResolvedValueOnce(null);

    const res = await tracker.checkKeyword(keyword, '2026-12-15');
    expect(res.skipped).toBe('payment_required');
    expect(mockInserted).toHaveLength(0);

    // When already paused before checkKeyword, does not even call serpOrganic.
    dataforseo.isPaymentRequired.mockReturnValue(true);
    const res2 = await tracker.checkKeyword(keyword, '2026-12-15');
    expect(res2.skipped).toBe('payment_required');
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(1);
    expect(mockInserted).toHaveLength(0);

    // trackRanks stops on payment_required without incrementing tracked or writing rows.
    const db = require('../models/db');
    const kwList = [keyword, { id: 'kw-2', keyword: 'termite control', primary_city: 'Sarasota' }];
    db.mockImplementationOnce(() => ({
      where: jest.fn(() => Promise.resolve(kwList)),
    }));
    const runRes = await tracker.trackRanks(1);
    expect(runRes).toEqual({ tracked: 0, alerts: [] });
    expect(mockInserted).toHaveLength(0);
  });

  test('getDashboard(7) bounds the weekly fallback to the prior 7-day interval and includes it in trend history', async () => {
    const db = require('../models/db');
    const kwImproving = { id: 'kw-imp', keyword: 'pest control sarasota', primary_city: 'Sarasota', priority: 1 };
    const kwDeclining = { id: 'kw-dec', keyword: 'lawn care bradenton', primary_city: 'Bradenton', priority: 1 };
    const kwMissedWeek = { id: 'kw-missed', keyword: 'termite control venice', primary_city: 'Venice', priority: 2 };

    const historyByKw = {
      'kw-imp': {
        window: [{ check_date: '2026-12-13', organic_position: 4, map_pack_position: 2, serp_features: {}, ai_overview_cited: false, competitor_positions: [] }],
        older: [{ check_date: '2026-12-06', organic_position: 7 }],
      },
      'kw-dec': {
        window: [{ check_date: '2026-12-13', organic_position: 9, map_pack_position: null, serp_features: {}, ai_overview_cited: false, competitor_positions: [] }],
        older: [{ check_date: '2026-12-06', organic_position: 5 }],
      },
      'kw-missed': {
        // Missed the Dec 6 Sunday run; only a 14-day-old Nov 29 snapshot exists — must NOT be reported as a 7-day change.
        window: [{ check_date: '2026-12-13', organic_position: 6, map_pack_position: null, serp_features: {}, ai_overview_cited: false, competitor_positions: [] }],
        older: [{ check_date: '2026-11-29', organic_position: 14 }],
      },
    };

    const prevFilters = [];
    db.mockImplementation((table) => {
      if (table === 'seo_target_keywords') {
        const q = { orderBy: jest.fn(() => q), then: (resolve) => resolve([kwImproving, kwDeclining, kwMissedWeek]) };
        return q;
      }
      if (table === 'seo_rank_history') {
        let kwId = null;
        const dateBounds = [];
        const q = {
          where(col, a, b) {
            if (col === 'keyword_id') kwId = a;
            else if (col === 'check_date') dateBounds.push({ op: a, bound: b });
            return q;
          },
          orderBy() { return q; },
          first() {
            prevFilters.push({ kwId, dateBounds });
            const lt = dateBounds.find((c) => c.op === '<')?.bound;
            const gte = dateBounds.find((c) => c.op === '>=')?.bound;
            const match = (historyByKw[kwId]?.older || []).find(
              (r) => (!lt || r.check_date < lt) && (!gte || r.check_date >= gte),
            );
            return Promise.resolve(match);
          },
          then(resolve) {
            return Promise.resolve(historyByKw[kwId]?.window || []).then(resolve);
          },
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    });

    const res = await tracker.getDashboard(7);
    expect(prevFilters).toEqual([
      { kwId: 'kw-imp', dateBounds: [{ op: '<', bound: '2026-12-13' }, { op: '>=', bound: '2026-12-06' }] },
      { kwId: 'kw-dec', dateBounds: [{ op: '<', bound: '2026-12-13' }, { op: '>=', bound: '2026-12-06' }] },
      { kwId: 'kw-missed', dateBounds: [{ op: '<', bound: '2026-12-13' }, { op: '>=', bound: '2026-12-06' }] },
    ]);
    expect(res.rankings.map((r) => ({ id: r.id, pos: r.currentPosition, delta: r.delta, trend: r.trend, history: r.history }))).toEqual([
      { id: 'kw-imp', pos: 4, delta: 3, trend: 'improving', history: [{ date: '2026-12-13', position: 4 }, { date: '2026-12-06', position: 7 }] },
      { id: 'kw-dec', pos: 9, delta: -4, trend: 'declining', history: [{ date: '2026-12-13', position: 9 }, { date: '2026-12-06', position: 5 }] },
      { id: 'kw-missed', pos: 6, delta: 0, trend: 'stable', history: [{ date: '2026-12-13', position: 6 }] },
    ]);
    expect(res.summary).toEqual({ total: 3, improving: 1, declining: 1, stable: 1, inMapPack: 1 });
  });
});
