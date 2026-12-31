// The rank tracker stores what each result page held (serp_features.page): counts and public result
// domains. From 2026-11-06 no check found Waves or a tracked rival and the stored row could not say why.

const mockInserted = [];
let mockUpsertWinner = null;
let mockPersistedDrops = [];
const mockChain = {
  where: jest.fn(() => mockChain),
  orderBy: jest.fn(() => mockChain),
  first: jest.fn(async () => null),
  insert: jest.fn((row) => { mockInserted.push(row); return mockChain; }),
  onConflict: jest.fn(() => mockChain),
  merge: jest.fn(async () => 1),
  ignore: jest.fn(async () => 0),
};
jest.mock('../models/db', () => {
  const fn = jest.fn(() => mockChain);
  fn.raw = jest.fn(async (sql, bindings) => {
    if (String(sql).includes('SELECT k.keyword')) {
      return { rows: mockPersistedDrops };
    }
    const [keyword_id, check_date, organic_position, map_pack_position, serp_features, ai_overview_cited, ai_overview_sources, competitor_positions] = bindings;
    mockInserted.push({
      sql, keyword_id, check_date, organic_position, map_pack_position,
      serp_features, ai_overview_cited, ai_overview_sources, competitor_positions,
    });
    if (mockUpsertWinner) return { rows: [] };
    return { rows: [{ ai_overview_cited, organic_position, map_pack_position }] };
  });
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
const logger = require('../services/logger');
const opsDigest = require('../services/ops-digest');
const ownerAlerts = require('../services/owner-alerts');
const { runExclusive } = require('../utils/cron-lock');
const tracker = require('../services/seo/rank-tracker');
const aiOverviewTracker = require('../services/seo/ai-overview-tracker');

const { pageFacts } = tracker._private;
const page = (items) => ({ tasks: [{ result: [{ items }] }] });
const keyword = { id: 'kw-1', keyword: 'pest control example town', primary_city: 'Bradenton' };

beforeEach(() => {
  mockInserted.length = 0;
  mockUpsertWinner = null;
  mockPersistedDrops = [];
  jest.clearAllMocks();
  const db = require('../models/db');
  db.mockImplementation(() => mockChain);
  runExclusive.mockImplementation(async (_key, task) => task());
  dataforseo.configured = true;
  opsDigest.resolveOpsDigest.mockResolvedValue(0);
  ownerAlerts.recordOwnerAlert.mockResolvedValue({ ok: true, channel: 'in_app', id: 'notif-1' });
  mockChain.first.mockReset();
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
    expect(mockInserted[0].sql).toContain("(EXCLUDED.serp_features - 'query_key' - 'fallback') <> '{}'::jsonb AND COALESCE(EXCLUDED.serp_features->>'fallback', '') <> 'gsc'");
    expect(mockInserted[0].sql).toContain("seo_rank_history.serp_features->>'query_key' <> EXCLUDED.serp_features->>'query_key'");
    expect(JSON.parse(mockInserted[0].competitor_positions)).toEqual([]);
    expect(JSON.parse(mockInserted[0].serp_features).page).toEqual({
      items: 2, types: { organic: 2 }, organic: 2, repaired: 0, top_domains: ['unrelated-example.net', 'another-example.org'], top_hosts: ['', ''],
    });
  });

  test('no result or empty items from DataForSEO skips persistence so failed weekly scans neither erase same-day snapshots nor insert empty rows', async () => {
    for (const payload of [null, { tasks: [{ result: [{ items: null }] }] }, { tasks: [{ result: [{ items: [] }] }] }]) {
      mockInserted.length = 0;
      mockChain.merge.mockClear();
      dataforseo.serpOrganic.mockResolvedValueOnce(payload);

      const res = await tracker.checkKeyword(keyword, '2026-11-22');

      expect(res.skipped).toBe('no_result');
      expect(mockInserted).toHaveLength(0);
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

  // getDashboard() against stored history: rows per keyword id, newest first, filtered by the date bounds it asks for.
  async function dashboardAt(isoNow, keywords, rowsByKw, days = 7) {
    const db = require('../models/db');
    jest.useFakeTimers().setSystemTime(new Date(isoNow));
    try {
      db.mockImplementation((table) => {
        if (table === 'seo_target_keywords') {
          const q = { orderBy: jest.fn(() => q), then: (resolve) => resolve(keywords) };
          return q;
        }
        if (table === 'seo_rank_history') {
          let kwId = null;
          const dateBounds = [];
          const filterRows = () => (rowsByKw[kwId] || []).filter((r) => dateBounds.every(({ op, bound }) => {
            if (op === '>=') return r.check_date >= bound;
            if (op === '<=') return r.check_date <= bound;
            if (op === '<') return r.check_date < bound;
            return true;
          }));
          const q = {
            where(col, a, b) {
              if (col === 'keyword_id') kwId = a;
              else if (col === 'check_date') dateBounds.push({ op: a, bound: b });
              return q;
            },
            orderBy() { return q; },
            first() { return Promise.resolve(filterRows()[0]); },
            then(resolve) { return Promise.resolve(filterRows()).then(resolve); },
          };
          return q;
        }
        throw new Error(`unexpected table ${table}`);
      });
      return await tracker.getDashboard(days);
    } finally {
      jest.useRealTimers();
    }
  }

  test('getDashboard(7) anchors its comparison window to the latest snapshot consistently across Sun-Sat and mixed daily/weekly history', async () => {
    const kwMixed = { id: 'kw-mix', keyword: 'pest control sarasota', primary_city: 'Sarasota', priority: 1 };
    const kwDeclining = { id: 'kw-dec', keyword: 'lawn care bradenton', primary_city: 'Bradenton', priority: 1 };
    const kwMissedWeek = { id: 'kw-missed', keyword: 'termite control venice', primary_city: 'Venice', priority: 2 };

    // All stored snapshots descending by check_date.
    // kw-mix has prior Sunday #10 (Dec 6), Saturday manual check #1 (Dec 12), and Sunday #3 (Dec 13):
    // both Sunday and Monday must anchor to [Dec 6, Dec 13] and report +7 (never flipping to -2 on Monday).
    const rowsByKw = {
      'kw-mix': [
        { check_date: '2026-12-13', organic_position: 3, map_pack_position: 2, serp_features: {}, ai_overview_cited: false, competitor_positions: [] },
        { check_date: '2026-12-12', organic_position: 1, map_pack_position: 2, serp_features: {}, ai_overview_cited: false, competitor_positions: [] },
        { check_date: '2026-12-06', organic_position: 10, map_pack_position: 3, serp_features: {}, ai_overview_cited: false, competitor_positions: [] },
      ],
      'kw-dec': [
        { check_date: '2026-12-13', organic_position: 9, map_pack_position: null, serp_features: {}, ai_overview_cited: false, competitor_positions: [] },
        { check_date: '2026-12-06', organic_position: 5, map_pack_position: null, serp_features: {}, ai_overview_cited: false, competitor_positions: [] },
      ],
      'kw-missed': [
        { check_date: '2026-12-13', organic_position: 6, map_pack_position: null, serp_features: {}, ai_overview_cited: false, competitor_positions: [] },
        { check_date: '2026-11-29', organic_position: 14, map_pack_position: null, serp_features: {}, ai_overview_cited: false, competitor_positions: [] },
      ],
    };

    const runDashboardAt = (isoNow, days = 7) => dashboardAt(isoNow, [kwMixed, kwDeclining, kwMissedWeek], rowsByKw, days);

    const onSunday = await runDashboardAt('2026-12-13T15:00:00Z');
    const onMonday = await runDashboardAt('2026-12-14T15:00:00Z');
    const oneDay = await runDashboardAt('2026-12-13T15:00:00Z', 1);

    const summarize = (res) => res.rankings.map((r) => ({
      id: r.id, pos: r.currentPosition, delta: r.delta, movement: r.movement, history: r.history,
    }));
    const expected = [
      {
        id: 'kw-mix',
        pos: 3,
        delta: 7,
        movement: 'improving',
        history: [{ date: '2026-12-13', position: 3 }, { date: '2026-12-12', position: 1 }, { date: '2026-12-06', position: 10 }],
      },
      {
        id: 'kw-dec',
        pos: 9,
        delta: -4,
        movement: 'declining',
        history: [{ date: '2026-12-13', position: 9 }, { date: '2026-12-06', position: 5 }],
      },
      {
        id: 'kw-missed',
        pos: 6,
        delta: null,
        movement: 'single',
        history: [{ date: '2026-12-13', position: 6 }],
      },
    ];
    expect(summarize(onSunday)).toEqual(expected);
    expect(summarize(onMonday)).toEqual(expected);
    // One check in the window is nothing to compare: it is not counted as "stable".
    expect(onMonday.summary).toEqual({ total: 3, checked: 3, onPageOne: 3, improving: 1, declining: 1, stable: 0, inMapPack: 1 });
    // Shorter explicit window (days=1) honors 1-day span (Dec 12 -> Dec 13 = -2) instead of expanding to 7 days.
    expect(oneDay.rankings.find((r) => r.id === 'kw-mix')).toMatchObject({ currentPosition: 3, delta: -2, movement: 'declining' });
    expect(oneDay.rankings.find((r) => r.id === 'kw-dec')).toMatchObject({ currentPosition: 9, delta: null, movement: 'single' });
  });

  test('getDashboard tells apart a keyword that left page one, one that entered it, one never on it, and a check that returned nothing', async () => {
    const full = (features = {}) => JSON.stringify({ ai_overview: false, faq: false, ...features });
    const row = (check_date, organic_position, serp_features = full()) => ({
      check_date, organic_position, map_pack_position: null, serp_features, ai_overview_cited: false, competitor_positions: [],
    });
    const keywords = ['lost', 'new', 'never', 'same', 'failed', 'empty'].map((id) => (
      { id: `kw-${id}`, keyword: `pest control ${id} town`, primary_city: 'Bradenton', priority: 1 }
    ));
    const rowsByKw = {
      'kw-lost': [row('2026-12-20', null), row('2026-12-13', 9)],
      'kw-new': [row('2026-12-20', 8), row('2026-12-13', null)],
      'kw-never': [row('2026-12-20', null), row('2026-12-13', null)],
      'kw-same': [row('2026-12-20', 5), row('2026-12-13', 5)],
      // The newest row is what a check leaves behind when the provider returns nothing: no position, no page.
      'kw-failed': [row('2026-12-20', null, null), row('2026-12-13', 4)],
      'kw-empty': [row('2026-12-20', null, JSON.stringify({ query_key: 'pest control empty town|bradenton' })), row('2026-12-13', null, '{}')],
    };

    const dash = await dashboardAt('2026-12-20T15:00:00Z', keywords, rowsByKw);
    const byId = Object.fromEntries(dash.rankings.map((r) => [r.id, r]));

    expect(byId['kw-lost']).toMatchObject({ currentPosition: null, previousPosition: 9, delta: null, movement: 'lost', checkedOn: '2026-12-20' });
    expect(byId['kw-new']).toMatchObject({ currentPosition: 8, previousPosition: null, delta: null, movement: 'new' });
    expect(byId['kw-never']).toMatchObject({ currentPosition: null, delta: null, movement: 'unranked', checkedOn: '2026-12-20' });
    expect(byId['kw-same']).toMatchObject({ currentPosition: 5, previousPosition: 5, delta: 0, movement: 'stable' });
    // A failed check does not replace the last real one, and the row says how old that one is.
    expect(byId['kw-failed']).toMatchObject({ currentPosition: 4, movement: 'single', checkedOn: '2026-12-13', history: [{ date: '2026-12-13', position: 4 }] });
    expect(byId['kw-empty']).toMatchObject({ movement: 'unchecked', checkedOn: null, delta: null, history: [] });
    expect(byId['kw-empty'].currentPosition).toBeUndefined();
    // Entering page one counts as up, leaving it as down; "never" and "single" are neither.
    expect(dash.summary).toEqual({ total: 6, checked: 5, onPageOne: 3, improving: 1, declining: 1, stable: 1, inMapPack: 0 });
  });

  test('getDashboard counts a Search Console stand-in position as page one only inside the first ten', async () => {
    const standIn = (organic_position) => [{
      check_date: '2026-12-20', organic_position, map_pack_position: null,
      serp_features: JSON.stringify({ fallback: 'gsc' }), ai_overview_cited: false, competitor_positions: [],
    }];
    const keywords = ['far', 'near'].map((id) => ({ id: `kw-${id}`, keyword: `lawn care ${id} town`, primary_city: 'Bradenton', priority: 1 }));

    const dash = await dashboardAt('2026-12-20T15:00:00Z', keywords, { 'kw-far': standIn(42), 'kw-near': standIn(7) });

    // Both keep their number; only the one inside the first ten is counted as on page one.
    expect(dash.rankings.map((r) => r.currentPosition)).toEqual([42, 7]);
    expect(dash.summary).toMatchObject({ total: 2, checked: 2, onPageOne: 1 });
  });

  test('getDashboard calls a stand-in position past the first ten neither an entry to page one nor an exit from it', async () => {
    const page = JSON.stringify({ ai_overview: false, faq: false });
    const row = (check_date, organic_position, serp_features = page) => ({
      check_date, organic_position, map_pack_position: null, serp_features, ai_overview_cited: false, competitor_positions: [],
    });
    const standIn = (check_date, organic_position) => row(check_date, organic_position, JSON.stringify({ fallback: 'gsc' }));
    const keywords = ['far-then-off', 'off-then-far', 'near-then-off', 'off-then-near'].map((id) => (
      { id: `kw-${id}`, keyword: `lawn care ${id} town`, primary_city: 'Bradenton', priority: 1 }
    ));

    const dash = await dashboardAt('2026-12-20T15:00:00Z', keywords, {
      // An average of 40 was never page one, so the page read that does not find Waves lost nothing.
      'kw-far-then-off': [row('2026-12-20', null), standIn('2026-12-13', 40)],
      'kw-off-then-far': [standIn('2026-12-20', 40), row('2026-12-13', null)],
      // An average inside the first ten is page one, so these two did leave and enter it.
      'kw-near-then-off': [row('2026-12-20', null), standIn('2026-12-13', 6)],
      'kw-off-then-near': [standIn('2026-12-20', 6), row('2026-12-13', null)],
    });

    expect(dash.rankings.map((r) => r.movement)).toEqual(['unranked', 'unranked', 'lost', 'new']);
    // The stand-in keeps its number on the row; the counts follow the movement.
    expect(dash.rankings[1]).toMatchObject({ currentPosition: 40, previousPosition: null, delta: null });
    expect(dash.summary).toMatchObject({ total: 4, checked: 4, onPageOne: 1, improving: 1, declining: 1 });
  });

  test('reuses an already-populated same-day snapshot without calling DataForSEO or counting as newly tracked', async () => {
    const db = require('../models/db');
    const kwP1 = { id: 'kw-p1', keyword: 'pest control bradenton', primary_city: 'Bradenton', priority: 1 };
    db.mockImplementationOnce(() => ({
      where: jest.fn(() => Promise.resolve([kwP1])),
    }));
    mockChain.first.mockResolvedValueOnce({
      organic_position: 5,
      map_pack_position: 2,
      serp_features: JSON.stringify({ ai_overview: false }),
      ai_overview_cited: false,
    });

    const res = await tracker.trackRanks(1);

    expect(res).toEqual({ tracked: 0, alerts: [] });
    expect(dataforseo.serpOrganic).not.toHaveBeenCalled();
    expect(mockInserted).toHaveLength(0);
  });

  test('concurrent RankTracker and AIOverviewTracker checks for the same keyword make only one paid DataForSEO call', async () => {
    const kwP1 = { id: 'kw-race', keyword: 'pest control sarasota', primary_city: 'Sarasota', priority: 1 };
    let storedToday = null;
    const db = require('../models/db');
    db.mockImplementation(() => {
      let queryDate = null;
      const q = {
        where(arg, opOrVal, val) {
          if (arg && typeof arg === 'object' && arg.check_date) queryDate = arg.check_date;
          else if (arg === 'check_date' && val !== undefined) queryDate = `${opOrVal}:${val}`;
          return q;
        },
        orderBy() { return q; },
        first: jest.fn(async () => (queryDate === '2026-12-20' ? storedToday : null)),
      };
      return q;
    });

    let releaseSerp;
    dataforseo.serpOrganic.mockImplementationOnce(() => new Promise((resolve) => {
      releaseSerp = () => {
        storedToday = {
          organic_position: 4,
          map_pack_position: 2,
          serp_features: JSON.stringify({ ai_overview: true }),
          ai_overview_cited: true,
        };
        resolve(page([
          { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 4 },
          {
            type: 'ai_overview',
            items: [{
              type: 'ai_overview_element',
              text: 'Waves Pest Control in Sarasota',
              references: [{ domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/', title: 'Waves' }],
            }],
          },
        ]));
      };
    }));

    const rankPromise = tracker.checkKeyword(kwP1, '2026-12-20');
    const aioPromise = aiOverviewTracker.checkKeyword(kwP1, '2026-12-20');
    // Allow both callers to reach the claim barrier, then complete the single SERP request.
    await new Promise((r) => setImmediate(r));
    releaseSerp();

    const [rankRes, aioRes] = await Promise.all([rankPromise, aioPromise]);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(1);
    expect(rankRes.wrote).toBe(true);
    expect(aioRes).toEqual({ reused: true, wrote: false, cited: true });
  });

  test('partial failure followed by retry rebuilds the daily rank-drop alert with both earlier and retried drops intact', async () => {
    const db = require('../models/db');
    const kw1 = { id: 'kw-1', keyword: 'pest control bradenton', primary_city: 'Bradenton', priority: 1 };
    const kw2 = { id: 'kw-2', keyword: 'lawn care sarasota', primary_city: 'Sarasota', priority: 1 };
    const todayRows = new Map();

    db.mockImplementation((table) => {
      if (table === 'seo_target_keywords') {
        return { where: jest.fn(() => Promise.resolve([kw1, kw2])) };
      }
      let kwId = null;
      let exactDate = null;
      const q = {
        where(arg, opOrVal, val) {
          if (arg && typeof arg === 'object') {
            kwId = arg.keyword_id || kwId;
            exactDate = arg.check_date || exactDate;
          } else if (arg === 'keyword_id') {
            kwId = opOrVal;
          } else if (arg === 'check_date' && val === undefined) {
            exactDate = opOrVal;
          }
          return q;
        },
        orderBy() { return q; },
        first: jest.fn(async () => (exactDate ? (todayRows.get(kwId) || null) : { organic_position: kwId === 'kw-1' ? 2 : 3 })),
      };
      return q;
    });

    // Run 1: kw1 drops #2 -> #6 and persists; kw2 comes back blank both times it is asked.
    dataforseo.serpOrganic
      .mockImplementationOnce(async () => {
        todayRows.set('kw-1', { organic_position: 6, serp_features: JSON.stringify({ ai_overview: false }), ai_overview_cited: false });
        mockPersistedDrops = [{ keyword: kw1.keyword, city: kw1.primary_city, prev: 2, curr: 6, prev_date: '2026-12-13' }];
        return page([{ type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 6 }]);
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const run1 = await tracker.trackRanks(1);
    expect(run1.tracked).toBe(1);
    expect(run1.alerts).toHaveLength(1);
    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledTimes(1);
    expect(ownerAlerts.recordOwnerAlert.mock.calls[0][1].why).toBe('1 priority keyword fell 3 or more places since the prior check.');
    expect(ownerAlerts.recordOwnerAlert.mock.calls[0][1].text).toContain('"pest control bradenton" 2→6 (↓4 vs 2026-12-13)');

    // Run 2 (retry): kw1 is reused without calling DataForSEO; kw2 succeeds and drops #3 -> #8.
    // Rebuilt daily alert contains BOTH kw2 AND kw1 under the single daily dedupeKey.
    dataforseo.serpOrganic.mockImplementationOnce(async () => {
      todayRows.set('kw-2', { organic_position: 8, serp_features: JSON.stringify({ ai_overview: false }), ai_overview_cited: false });
      mockPersistedDrops = [
        { keyword: kw2.keyword, city: kw2.primary_city, prev: 3, curr: 8, prev_date: '2026-12-06' },
        { keyword: kw1.keyword, city: kw1.primary_city, prev: 2, curr: 6, prev_date: '2026-12-13' },
      ];
      return page([{ type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 8 }]);
    });

    const run2 = await tracker.trackRanks(1);
    expect(run2.tracked).toBe(1);
    expect(run2.alerts).toHaveLength(2);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(4); // kw1 was reused on retry
    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledTimes(2);
    const refreshed = ownerAlerts.recordOwnerAlert.mock.calls[1][1];
    expect(refreshed.why).toBe('2 priority keywords fell 3 or more places since the prior check.');
    expect(refreshed.text).toContain('"lawn care sarasota" 3→8 (↓5 vs 2026-12-06)');
    expect(refreshed.text).toContain('"pest control bradenton" 2→6 (↓4 vs 2026-12-13)');

    // Run 3 (all-reused retry after an earlier alert write failed): still reconciles persisted drops.
    ownerAlerts.recordOwnerAlert.mockClear();
    const run3 = await tracker.trackRanks(1);
    expect(run3.tracked).toBe(0);
    expect(run3.alerts).toHaveLength(2);
    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledTimes(1);
    expect(ownerAlerts.recordOwnerAlert.mock.calls[0][1].why).toContain('2 priority keywords');
  });

  test('refreshDailyRankDropAlert retries lease_held from a concurrent replica so the second replica still reconciles all drops', async () => {
    mockPersistedDrops = [
      { keyword: 'pest control bradenton', city: 'Bradenton', prev: 2, curr: 6 },
      { keyword: 'lawn care sarasota', city: 'Sarasota', prev: 3, curr: 8 },
    ];
    runExclusive
      .mockResolvedValueOnce({ skipped: true, reason: 'lease_held' })
      .mockResolvedValueOnce({ skipped: true, reason: 'lease_held' })
      .mockImplementationOnce(async (_key, task) => task());

    const alerts = await tracker._private.refreshDailyRankDropAlert('2026-12-20', { maxAttempts: 4, retryDelayMs: 0 });

    expect(runExclusive).toHaveBeenCalledTimes(3);
    expect(alerts).toHaveLength(2);
    expect(ownerAlerts.recordOwnerAlert).toHaveBeenCalledTimes(1);
    expect(ownerAlerts.recordOwnerAlert.mock.calls[0][1].why).toContain('2 priority keywords');
  });

  test('refreshDailyRankDropAlert classifies non-ok or non-in_app recordOwnerAlert responses as failed instead of recorded alerts', async () => {
    mockPersistedDrops = [{ keyword: 'pest control bradenton', city: 'Bradenton', prev: 2, curr: 6 }];

    ownerAlerts.recordOwnerAlert.mockResolvedValueOnce({ ok: false, error: 'db_down' });
    const failedDb = await tracker._private.refreshDailyRankDropAlert('2026-12-20', { retryDelayMs: 0 });
    expect(failedDb).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('db_down'));

    logger.warn.mockClear();
    ownerAlerts.recordOwnerAlert.mockResolvedValueOnce({ ok: true, channel: 'email' });
    const wrongChannel = await tracker._private.refreshDailyRankDropAlert('2026-12-20', { retryDelayMs: 0 });
    expect(wrongChannel).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('email'));
  });

  test('a priority keyword that left page one is alerted first, in words, with the link to the SEO screen', async () => {
    mockPersistedDrops = [
      { keyword: 'termite control venice', city: 'Venice', prev: 4, curr: null, prev_date: '2026-12-13' },
      { keyword: 'pest control bradenton', city: 'Bradenton', prev: 2, curr: 6, prev_date: '2026-12-13' },
    ];

    const alerts = await tracker._private.refreshDailyRankDropAlert('2026-12-20', { retryDelayMs: 0 });

    expect(alerts[0]).toEqual({ keyword: 'termite control venice', city: 'Venice', from: 4, to: null, delta: null, prevDate: '2026-12-13' });
    const alert = ownerAlerts.recordOwnerAlert.mock.calls[0][1];
    expect(alert.why).toBe('2 priority keywords fell 3 or more places or left page one since the prior check.');
    expect(alert.text).toBe('SEO Rank Drops:\n"termite control venice" 4→off page one (vs 2026-12-13)\n"pest control bradenton" 2→6 (↓4 vs 2026-12-13)\n\nCheck: /admin/seo');
    expect(alert.link).toBe('/admin/seo');

    // "Left page one" needs a full results page today, and both cases compare against the last real check:
    // the empty row a failed check leaves behind is neither.
    const db = require('../models/db');
    const dropQuery = db.raw.mock.calls.find(([sql]) => String(sql).includes('SELECT k.keyword'))[0];
    expect(dropQuery).toContain("t.organic_position IS NULL AND (t.serp_features IS NOT NULL AND (t.serp_features - 'query_key' - 'fallback') <> '{}'::jsonb");
    expect(dropQuery).toContain("AND (h.organic_position IS NOT NULL OR (h.serp_features IS NOT NULL AND (h.serp_features - 'query_key' - 'fallback') <> '{}'::jsonb");
    expect(dropQuery).toContain('AND p.organic_position IS NOT NULL');
    // And the earlier position must have been on page one: a Search Console stand-in averaging 40 never was.
    expect(dropQuery).toContain('SELECT h.organic_position, h.check_date, h.serp_features FROM seo_rank_history h');
    expect(dropQuery.replace(/\s+/g, ' ')).toContain("<> 'gsc') AND (COALESCE(p.serp_features->>'fallback', '') <> 'gsc' OR p.organic_position <= 10)))");
  });

  test('refreshDailyRankDropAlert retires today stale alert when corrected rankings leave zero drops', async () => {
    mockPersistedDrops = [];

    const alerts = await tracker._private.refreshDailyRankDropAlert('2026-12-20', { retryDelayMs: 0 });

    expect(alerts).toEqual([]);
    expect(ownerAlerts.recordOwnerAlert).not.toHaveBeenCalled();
    expect(opsDigest.resolveOpsDigest).toHaveBeenCalledWith({
      key: 'owner-alert:seo-rank-drops',
      dedupeKey: 'owner-alert:seo-rank-drops:2026-12-20',
      source: null,
      resolvedBy: 'seo-rank-drops',
      lockKey: 'owner-alert:seo-rank-drops:2026-12-20',
    });
  });

  test('when DataForSEO is unconfigured, a same-day GSC-only fallback row refreshes from newer GSC sync data', async () => {
    dataforseo.configured = false;
    const db = require('../models/db');
    db.mockImplementation((table) => {
      if (table === 'gsc_queries') {
        return {
          where: jest.fn(() => ({
            orderBy: jest.fn(() => ({ first: jest.fn(async () => ({ position: '4.2' })) })),
          })),
        };
      }
      let isPrevQuery = false;
      const q = {
        where(arg, op) {
          if (arg === 'check_date' && op === '<') isPrevQuery = true;
          return q;
        },
        orderBy() { return q; },
        first: jest.fn(async () => (isPrevQuery
          ? { organic_position: 10 }
          : { organic_position: 12, serp_features: '{}', ai_overview_cited: false })),
      };
      return q;
    });

    const res = await tracker.checkKeyword(keyword, '2026-12-20');

    expect(res.reused).toBeUndefined();
    expect(res.wrote).toBe(true);
    expect(res.organicPosition).toBe(4);
    expect(dataforseo.serpOrganic).not.toHaveBeenCalled();
    expect(mockInserted).toHaveLength(1);
    expect(mockInserted[0].organic_position).toBe(4);
    expect(JSON.parse(mockInserted[0].serp_features)).toEqual({
      fallback: 'gsc',
      query_key: 'pest control example town|bradenton',
    });
  });

  test('lock acquisition failure (no_connection) surfaces as a keyword error instead of counting as checked or lease_held', async () => {
    const kw1 = { id: 'kw-lock', keyword: 'pest control venice', primary_city: 'Venice', priority: 1 };
    runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'no_connection' });
    await expect(tracker.checkKeyword(kw1, '2026-12-20')).rejects.toThrow('SERP claim unavailable (no_connection)');

    runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'no_connection' });
    await expect(aiOverviewTracker.checkKeyword(kw1, '2026-12-20')).rejects.toThrow('SERP claim unavailable (no_connection)');
    expect(dataforseo.serpOrganic).not.toHaveBeenCalled();
  });

  test('when the first concurrent SERP claim fails with no_connection, the waiting caller retries acquisition instead of returning in_progress', async () => {
    const kwRace = { id: 'kw-fail-race', keyword: 'pest control palmetto', primary_city: 'Palmetto', priority: 1 };
    let resolveFirstLock;
    runExclusive
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirstLock = () => resolve({ skipped: true, reason: 'no_connection' });
      }))
      .mockImplementationOnce(async (_key, task) => task());

    dataforseo.serpOrganic.mockResolvedValueOnce(page([
      { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 5 },
      {
        type: 'ai_overview',
        items: [{
          type: 'ai_overview_element',
          text: 'Waves Pest Control in Palmetto',
          references: [{ domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/', title: 'Waves' }],
        }],
      },
    ]));

    const first = tracker.checkKeyword(kwRace, '2026-12-20');
    const second = aiOverviewTracker.checkKeyword(kwRace, '2026-12-20');
    await new Promise((r) => setImmediate(r));
    resolveFirstLock();

    await expect(first).rejects.toThrow('SERP claim unavailable (no_connection)');
    const secondRes = await second;
    expect(secondRes).toEqual({ reused: false, wrote: true, cited: true });
    expect(runExclusive).toHaveBeenCalledTimes(2);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(1);
  });

  test('when the first concurrent scan succeeds on DataForSEO but fails DB persistence, the waiting scan propagates the error instead of issuing a duplicate paid request', async () => {
    const db = require('../models/db');
    const kwPersistFail = { id: 'kw-persist-fail', keyword: 'termite control bradenton', primary_city: 'Bradenton', priority: 1 };
    let releaseSerp;
    dataforseo.serpOrganic.mockImplementationOnce(() => new Promise((resolve) => {
      releaseSerp = () => resolve(page([
        { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 3 },
      ]));
    }));
    db.raw.mockRejectedValueOnce(new Error('db_write_failed'));

    const first = tracker.checkKeyword(kwPersistFail, '2026-12-20');
    const second = aiOverviewTracker.checkKeyword(kwPersistFail, '2026-12-20');
    await new Promise((r) => setImmediate(r));
    releaseSerp();

    await expect(first).rejects.toThrow('db_write_failed');
    await expect(second).rejects.toThrow('db_write_failed');
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(1);
    expect(runExclusive).toHaveBeenCalledTimes(1);
  });

  test('editing a keyword or primary city invalidates same-day snapshot reuse and allows replacement via query_key mismatch', async () => {
    const editedKw = { id: 'kw-edit', keyword: 'mosquito control sarasota', primary_city: 'Sarasota', priority: 1 };
    mockChain.first.mockResolvedValue({
      organic_position: 2,
      map_pack_position: 1,
      serp_features: JSON.stringify({ ai_overview: false, query_key: 'pest control bradenton|bradenton' }),
      ai_overview_cited: false,
    });
    dataforseo.serpOrganic.mockResolvedValueOnce(page([
      { type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 7 },
    ]));

    const res = await tracker.checkKeyword(editedKw, '2026-12-20');

    expect(res.reused).toBeUndefined();
    expect(res.wrote).toBe(true);
    expect(res.organicPosition).toBe(7);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockInserted[0].serp_features).query_key).toBe('mosquito control sarasota|sarasota');
    expect(mockInserted[0].sql).toContain('FROM seo_target_keywords k');
    expect(mockInserted[0].sql).toContain('FOR SHARE');
    expect(mockInserted[0].sql).toContain('OR NOT EXISTS (SELECT 1 FROM seo_target_keywords k');
  });

  test('dashboard history and rank-drop alert SQL exclude conflicting query_key snapshots while keeping unkeyed legacy history intact after metadata edits', async () => {
    const db = require('../models/db');
    const editedKw = {
      id: 'kw-edited-week',
      keyword: 'mosquito control sarasota',
      primary_city: 'Sarasota',
      priority: 1,
      updated_at: '2026-12-18T12:00:00Z',
    };
    const rows = [
      { check_date: '2026-12-20', organic_position: 9, map_pack_position: null, serp_features: JSON.stringify({ query_key: 'mosquito control sarasota|sarasota' }), ai_overview_cited: false, competitor_positions: [] },
      { check_date: '2026-12-13', organic_position: 2, map_pack_position: 1, serp_features: JSON.stringify({ query_key: 'pest control bradenton|bradenton' }), ai_overview_cited: false, competitor_positions: [] },
    ];
    jest.useFakeTimers().setSystemTime(new Date('2026-12-20T15:00:00Z'));
    try {
      db.mockImplementation((table) => {
        if (table === 'seo_target_keywords') {
          const q = { orderBy: jest.fn(() => q), then: (resolve) => resolve([editedKw]) };
          return q;
        }
        const q = { where: () => q, orderBy: () => q, then: (resolve) => Promise.resolve(rows).then(resolve) };
        return q;
      });
      const dash = await tracker.getDashboard(7);
      expect(dash.rankings[0]).toMatchObject({
        currentPosition: 9,
        delta: null,
        movement: 'single',
        history: [{ date: '2026-12-20', position: 9 }],
      });
      // Unrelated metadata edits (notes/priority bumping updated_at) keep legacy unkeyed rows valid.
      expect(tracker._private.snapshotMatchesKeyword(
        { serp_features: JSON.stringify({ ai_overview: false }), updated_at: '2026-12-13T10:05:00Z' },
        editedKw,
      )).toBe(true);
      // Metadata-only query_key rows stamped during an edit/revert do not qualify as populated SERP snapshots.
      expect(tracker._private.hasPopulatedSerpRow(
        { serp_features: JSON.stringify({ query_key: 'mosquito control sarasota|sarasota' }), ai_overview_cited: false },
        editedKw,
      )).toBe(false);
    } finally {
      jest.useRealTimers();
    }

    await tracker._private.refreshDailyRankDropAlert('2026-12-20', { retryDelayMs: 0 });
    const dropQuery = db.raw.mock.calls.find(([sql]) => String(sql).includes('SELECT k.keyword'))?.[0];
    expect(dropQuery).toContain("t.serp_features->>'query_key'");
    expect(dropQuery).toContain("h.serp_features->>'query_key'");
    expect(dropQuery).not.toContain('k.updated_at <=');
  });

  test('an in-flight scan for an old query does not suppress a concurrent scan for the edited keyword/city', async () => {
    const oldKw = { id: 'kw-edit-race', keyword: 'pest control bradenton', primary_city: 'Bradenton', priority: 1 };
    const editedKw = { id: 'kw-edit-race', keyword: 'mosquito control sarasota', primary_city: 'Sarasota', priority: 1 };
    let releaseOld;
    dataforseo.serpOrganic
      .mockImplementationOnce(() => new Promise((resolve) => {
        releaseOld = () => resolve(page([{ type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 2 }]));
      }))
      .mockResolvedValueOnce(page([{ type: 'organic', domain: 'www.wavespestcontrol.com', rank_absolute: 6 }]));

    const oldPromise = tracker.checkKeyword(oldKw, '2026-12-20');
    await new Promise((r) => setImmediate(r));
    const editedRes = await tracker.checkKeyword(editedKw, '2026-12-20');
    releaseOld();
    await oldPromise;

    expect(editedRes.skipped).toBeUndefined();
    expect(editedRes.wrote).toBe(true);
    expect(editedRes.organicPosition).toBe(6);
    expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(2);
  });
});
