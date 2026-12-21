/**
 * Unit tests for PR A ("fix coverage", owner 2026-12-15):
 *   1. ReviewService.getOutreachAnalytics deduplicated Google-review attribution
 *      (funnel.attributedGoogleReviews, funnel.attributedConversionRate, and
 *      googleReviews per byLocation / byTemplate / byChannel).
 *   2. admin-command-center getStaleVisits newest-first ordering, 7-day
 *      review-window recentCount, and per-row withinReviewWindow flag.
 */
const mockState = {
  funnelRow: { sent: 20, opened: 10, rated: 6, promoters: 5, reviewed: 5, email_touches: 2 },
  byLocation: [],
  byTemplate: [],
  byChannel: [],
  googleByLocation: [],
  velocity: [],
  activeSequences: 0,
  attributedRows: [],
  throwOnRaw: false,
  rawCalls: [],
  staleCounts: { count: 0, recent_count: 0 },
  staleRows: [],
  staleCalls: [],
};

jest.mock('../models/db', () => {
  function makeChain(table) {
    const calls = [];
    const chain = {
      where(...args) { calls.push(['where', ...args]); return chain; },
      whereIn(...args) { calls.push(['whereIn', ...args]); return chain; },
      whereNotIn(...args) { calls.push(['whereNotIn', ...args]); return chain; },
      whereNull(...args) { calls.push(['whereNull', ...args]); return chain; },
      whereNotNull(...args) { calls.push(['whereNotNull', ...args]); return chain; },
      orWhereNull(...args) { calls.push(['orWhereNull', ...args]); return chain; },
      orWhereNotIn(...args) { calls.push(['orWhereNotIn', ...args]); return chain; },
      whereNotExists(...args) { calls.push(['whereNotExists', ...args]); return chain; },
      whereRaw(...args) { calls.push(['whereRaw', ...args]); return chain; },
      leftJoin(...args) { calls.push(['leftJoin', ...args]); return chain; },
      groupBy(...args) { calls.push(['groupBy', ...args]); return chain; },
      groupByRaw(...args) { calls.push(['groupByRaw', ...args]); return chain; },
      orderBy(...args) { calls.push(['orderBy', ...args]); return chain; },
      orderByRaw(...args) { calls.push(['orderByRaw', ...args]); return chain; },
      limit(...args) { calls.push(['limit', ...args]); return chain; },
      offset(...args) { calls.push(['offset', ...args]); return chain; },
      count(...args) { calls.push(['count', ...args]); return chain; },
      select(...args) { calls.push(['select', ...args]); return chain; },
      async first() {
        if (table === 'review_sequences') return { c: mockState.activeSequences };
        return null;
      },
      then(resolve, reject) {
        if (table === 'scheduled_services as s') {
          mockState.staleCalls.push(calls);
          const isCount = calls.some(([m, a]) => m === 'select' && a?.__raw?.includes('COUNT(*)'));
          return Promise.resolve(isCount ? [mockState.staleCounts] : mockState.staleRows).then(resolve, reject);
        }
        if (table === 'review_requests') {
          const groupCall = calls.find(([m]) => m === 'groupBy');
          if (!groupCall) return Promise.resolve([mockState.funnelRow]).then(resolve, reject);
          if (groupCall[1] === 'location_id') return Promise.resolve(mockState.byLocation).then(resolve, reject);
          if (groupCall[1] === 'template_key') return Promise.resolve(mockState.byTemplate).then(resolve, reject);
          if (groupCall[1] === 'channel') return Promise.resolve(mockState.byChannel).then(resolve, reject);
        }
        if (table === 'google_reviews') {
          if (calls.some(([m]) => m === 'groupByRaw')) return Promise.resolve(mockState.velocity).then(resolve, reject);
          return Promise.resolve(mockState.googleByLocation).then(resolve, reject);
        }
        return Promise.resolve([]).then(resolve, reject);
      },
    };
    return chain;
  }

  const db = jest.fn(makeChain);
  db.raw = jest.fn((sql, bindings) => {
    if (typeof sql === 'string' && sql.includes('WITH eligible_asks')) {
      mockState.rawCalls.push({ sql, bindings });
      if (mockState.throwOnRaw) return Promise.reject(new Error('google_reviews unavailable'));
      return Promise.resolve({ rows: mockState.attributedRows });
    }
    return { __raw: sql, bindings };
  });
  return db;
});

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/admin-alerts', () => ({
  syncCommandCenterAlerts: jest.fn(async () => new Map()),
  applyAlertLifecycle: jest.fn((sections) => sections),
  updateAlert: jest.fn(),
  listEvents: jest.fn(async () => []),
}));
jest.mock('../services/closeout-alerts', () => ({
  loadCloseoutStatuses: jest.fn(async () => new Map()),
  closeoutIssuesForVisit: jest.fn(() => []),
  CLOSEOUT_ALERT_LABELS: {},
}));

const ReviewService = require('../services/review-request');
const { __private: commandCenter } = require('../routes/admin-command-center');

beforeEach(() => {
  mockState.funnelRow = { sent: 40, opened: 20, rated: 10, promoters: 8, reviewed: 8, email_touches: 4 };
  mockState.byLocation = [
    { location_id: 'sarasota', sent: 25, reviewed: 5 },
    { location_id: 'bradenton', sent: 15, reviewed: 3 },
  ];
  mockState.byTemplate = [
    { template_key: null, sent: 30, reviewed: 6 },
    { template_key: 'day0_ask_tech_voice', sent: 10, reviewed: 2 },
  ];
  mockState.byChannel = [
    { channel: 'sms', sent: 36, reviewed: 7 },
    { channel: 'email', sent: 4, reviewed: 1 },
  ];
  mockState.googleByLocation = [{ location_id: 'sarasota', reviews: 5, avg_rating: '5.00' }];
  mockState.velocity = [];
  mockState.activeSequences = 3;
  mockState.attributedRows = [];
  mockState.throwOnRaw = false;
  mockState.rawCalls = [];
  mockState.staleCounts = { count: 0, recent_count: 0 };
  mockState.staleRows = [];
  mockState.staleCalls = [];
});

describe('ReviewService.getOutreachAnalytics Google-review attribution', () => {
  test('surfaces attributedGoogleReviews, attributedConversionRate, and per-breakdown googleReviews without dropping existing fields', async () => {
    mockState.attributedRows = [
      { review_id: 'gr-1', location_id: 'sarasota', template_key: null, channel: 'sms' },
      { review_id: 'gr-2', location_id: 'sarasota', template_key: 'day0_ask_tech_voice', channel: 'sms' },
      { review_id: 'gr-3', location_id: 'bradenton', template_key: null, channel: 'email' },
    ];

    const out = await ReviewService.getOutreachAnalytics({ days: 90 });

    expect(out.funnel).toMatchObject({
      sent: 40,
      reviewed: 8,
      conversionRate: 20,
      attributedGoogleReviews: 3,
      attributedConversionRate: 7.5,
    });
    expect(out.byLocation).toEqual([
      { locationId: 'sarasota', sent: 25, reviewed: 5, googleReviews: 2 },
      { locationId: 'bradenton', sent: 15, reviewed: 3, googleReviews: 1 },
    ]);
    expect(out.byTemplate).toEqual([
      { templateKey: 'canonical', sent: 30, reviewed: 6, googleReviews: 2 },
      { templateKey: 'day0_ask_tech_voice', sent: 10, reviewed: 2, googleReviews: 1 },
    ]);
    expect(out.byChannel).toEqual([
      { channel: 'sms', sent: 36, reviewed: 7, googleReviews: 2 },
      { channel: 'email', sent: 4, reviewed: 1, googleReviews: 1 },
    ]);
    expect(out.activeSequences).toBe(3);

    // SQL contract: deduplicate 1:1 per google_reviews.id, pick newest prior ask within 30d, exclude removed/stats rows.
    expect(mockState.rawCalls).toHaveLength(1);
    const { sql } = mockState.rawCalls[0];
    expect(sql).toContain('DISTINCT ON (gr.id)');
    expect(sql).toContain('ea.ask_sent_at <= gr.review_created_at');
    expect(sql).toContain("INTERVAL '30 days'");
    expect(sql).toContain('gr.missing_since IS NULL');
    expect(sql).toContain("COALESCE(gr.reviewer_name, '') != '_stats'");
    expect(sql).toContain('ORDER BY gr.id, ea.ask_sent_at DESC, ea.id DESC');
  });

  test('fails soft to 0 attributed Google reviews when the google_reviews attribution query fails', async () => {
    mockState.throwOnRaw = true;
    const out = await ReviewService.getOutreachAnalytics({ days: 30 });
    expect(out.funnel.attributedGoogleReviews).toBe(0);
    expect(out.funnel.attributedConversionRate).toBe(0);
    expect(out.byLocation.every((r) => r.googleReviews === 0)).toBe(true);
    expect(out.byTemplate.every((r) => r.googleReviews === 0)).toBe(true);
    expect(out.byChannel.every((r) => r.googleReviews === 0)).toBe(true);
    expect(out.funnel.sent).toBe(40);
  });
});

describe('admin-command-center getStaleVisits', () => {
  test('orders newest first, counts visits inside the 7-day review window, and flags each row accurately', async () => {
    const now = new Date('2026-12-15T15:00:00Z'); // Dec 15 ET -> 7d cutoff is Dec 8
    mockState.staleCounts = { count: '104', recent_count: '2' };
    mockState.staleRows = [
      { id: 'v-new', customer_id: 'c-1', service_type: 'General Pest Control', scheduled_date: '2026-12-12', status: 'on_site', first_name: 'Fixture', last_name: 'Recent' },
      { id: 'v-edge', customer_id: 'c-2', service_type: 'Lawn Care', scheduled_date: '2026-12-08', status: 'confirmed', first_name: 'Fixture', last_name: 'Edge' },
      { id: 'v-old', customer_id: 'c-3', service_type: 'Mosquito Control', scheduled_date: '2026-12-07', status: 'pending', first_name: 'Fixture', last_name: 'Older' },
    ];

    const out = await commandCenter.getStaleVisits(now);

    expect(out.total).toBe(104);
    expect(out.recentCount).toBe(2);
    expect(out.reviewWindowDays).toBe(7);
    expect(out.visits.map((v) => ({
      id: v.sourceRecordId,
      daysOverdue: v.metadata.daysOverdue,
      withinReviewWindow: v.metadata.withinReviewWindow,
      href: v.href,
    }))).toEqual([
      { id: 'v-new', daysOverdue: 3, withinReviewWindow: true, href: '/admin/dispatch?tab=schedule&date=2026-12-12&appointment=v-new' },
      { id: 'v-edge', daysOverdue: 7, withinReviewWindow: true, href: '/admin/dispatch?tab=schedule&date=2026-12-08&appointment=v-edge' },
      { id: 'v-old', daysOverdue: 8, withinReviewWindow: false, href: '/admin/dispatch?tab=schedule&date=2026-12-07&appointment=v-old' },
    ]);

    const countQuery = mockState.staleCalls[0];
    const selectCall = countQuery.find(([m]) => m === 'select');
    expect(selectCall[2].bindings).toEqual(['2026-12-08']);

    const listQuery = mockState.staleCalls[1];
    expect(listQuery).toContainEqual(['orderBy', 's.scheduled_date', 'desc']);
    expect(listQuery).toContainEqual(['orderBy', 's.id', 'desc']);
  });
});
