/**
 * Unit tests for Intelligence Bar review-tools audit fixes:
 *   1. getReviewStats & getUnrespondedReviews include rating-only reviews (review_text IS NULL)
 *   2. getUnrespondedReviews excludes dismissed reviews
 *   3. searchReviews & getReviewTrends exclude missing_since rows
 *   4. triggerReviewRequest excludes deleted_at customers and returns resolved recipient phone
 */

const state = {
  google_reviews: [],
  customers: [],
  review_requests: [],
};

const mockCreate = jest.fn(async () => ({ id: 'rr-1', status: 'sent', sendOutcome: { sent: true } }));
const mockResolveRecipient = jest.fn(async (customer) => ({ phone: customer.service_contact_phone || customer.phone }));

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/review-request', () => ({ create: (...a) => mockCreate(...a) }));
jest.mock('../services/recipient-optin', () => ({
  resolveServiceContactSmsRecipient: (...a) => mockResolveRecipient(...a),
}));

jest.mock('../models/db', () => {
  function val(row, col) {
    return row[String(col).split('.').pop()];
  }
  function makeQuery(table, initFilters = []) {
    const q = {
      table,
      filters: [...initFilters],
      selects: [],
      groupByCol: null,
      countMode: false,
      firstMode: false,
      limitN: null,
    };
    const api = {
      clone() { return makeQuery(table, q.filters); },
      leftJoin() { return api; },
      where(a, b, c) {
        if (typeof a === 'function') {
          const branches = [];
          const sub = {
            where(col, opOrVal, maybeVal) {
              const fn = arguments.length === 3
                ? (r) => (opOrVal === 'not like' ? !String(val(r, col) || '').startsWith(String(maybeVal).replace(/%$/, '')) : val(r, col) === maybeVal)
                : (r) => val(r, col) === opOrVal;
              branches.push(fn);
              return sub;
            },
            orWhere(col, op, v) {
              if (op === 'like') {
                const pfx = String(v).replace(/%$/, '');
                branches.push((r) => typeof val(r, col) === 'string' && val(r, col).startsWith(pfx));
              } else {
                branches.push((r) => val(r, col) === (arguments.length === 3 ? v : op));
              }
              return sub;
            },
            whereNull(col) { branches.push((r) => val(r, col) == null); return sub; },
            orWhereNull(col) { branches.push((r) => val(r, col) == null); return sub; },
            whereILike(col, pat) {
              const needle = String(pat).replace(/%/g, '').toLowerCase();
              branches.push((r) => String(val(r, col) || '').toLowerCase().includes(needle));
              return sub;
            },
            orWhereILike(col, pat) { return sub.whereILike(col, pat); },
            orWhereRaw(_sql, bindings) {
              const needle = String(bindings?.[0] || '').replace(/%/g, '').toLowerCase();
              branches.push((r) => `${r.first_name || ''} ${r.last_name || ''}`.trim().toLowerCase().includes(needle));
              return sub;
            },
          };
          a.call(sub, sub);
          q.filters.push((r) => branches.some((f) => f(r)));
          return api;
        }
        if (a && typeof a === 'object') {
          q.filters.push((r) => Object.entries(a).every(([k, v]) => val(r, k) === v));
          return api;
        }
        if (arguments.length === 3) {
          if (b === '!=') q.filters.push((r) => val(r, a) !== c);
          else if (b === '>=') q.filters.push((r) => val(r, a) >= c);
          else if (b === '<') q.filters.push((r) => val(r, a) < c);
          else if (b === '<=') q.filters.push((r) => val(r, a) <= c);
          else if (b === 'not like') {
            const pfx = String(c).replace(/%$/, '');
            q.filters.push((r) => !String(val(r, a) || '').startsWith(pfx));
          } else q.filters.push((r) => val(r, a) === c);
          return api;
        }
        q.filters.push((r) => val(r, a) === b);
        return api;
      },
      whereNull(col) { q.filters.push((r) => val(r, col) == null); return api; },
      whereNotNull(col) { q.filters.push((r) => val(r, col) != null); return api; },
      modify(fn) { fn(api); return api; },
      select(...cols) { q.selects.push(...cols); return api; },
      groupBy(col) { q.groupByCol = col; return api; },
      orderBy() { return api; },
      limit(n) { q.limitN = n; return api; },
      count() { q.countMode = true; return api; },
      first() { q.firstMode = true; return api; },
      catch(onRejected) { return new Promise((res, rej) => api.then(res, rej)).catch(onRejected); },
      then(resolve, reject) {
        try {
          let rows = (state[table] || []).filter((r) => q.filters.every((f) => f(r)));
          if (q.limitN != null) rows = rows.slice(0, q.limitN);
          let out;
          if (q.countMode) {
            out = q.firstMode ? { count: String(rows.length) } : [{ count: String(rows.length) }];
          } else if (q.groupByCol) {
            const groups = new Map();
            for (const r of rows) {
              const k = r[q.groupByCol];
              if (!groups.has(k)) groups.set(k, []);
              groups.get(k).push(r);
            }
            out = [...groups.entries()].map(([k, list]) => ({
              [q.groupByCol]: k,
              count: String(list.length),
              avg_rating: (list.reduce((s, x) => s + Number(x.star_rating || 0), 0) / list.length).toFixed(1),
            }));
          } else if (q.selects.some((s) => s && s.__raw && s.__raw.includes('COUNT(*)'))) {
            const avg = rows.length ? (rows.reduce((s, x) => s + Number(x.star_rating || 0), 0) / rows.length).toFixed(1) : '0';
            const responded = rows.filter((x) => x.review_reply && !String(x.review_reply).startsWith('[DRAFT]')).length;
            const positive = rows.filter((x) => Number(x.star_rating) >= 4).length;
            const negative = rows.filter((x) => Number(x.star_rating) <= 2).length;
            out = { total: String(rows.length), avg_rating: avg, responded: String(responded), positive: String(positive), negative: String(negative) };
          } else {
            out = q.firstMode ? (rows[0] || null) : rows;
          }
          return Promise.resolve(out).then(resolve, reject);
        } catch (err) {
          return Promise.reject(err).then(resolve, reject);
        }
      },
    };
    return api;
  }
  const db = jest.fn((t) => makeQuery(t));
  db.raw = (sql) => ({ __raw: sql });
  return db;
});

const { executeReviewTool } = require('../services/intelligence-bar/review-tools');

beforeEach(() => {
  jest.clearAllMocks();
  state.google_reviews = [];
  state.customers = [];
  state.review_requests = [];
});

describe('Intelligence Bar review-tools audit fixes', () => {
  test('getReviewStats and getUnrespondedReviews include rating-only reviews and exclude dismissed ones', async () => {
    const nowIso = new Date().toISOString();
    state.google_reviews = [
      { id: 'r-rating-only', reviewer_name: 'Star Only', star_rating: 5, review_text: null, review_reply: null, dismissed: false, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
      { id: 'r-dismissed', reviewer_name: 'Hostile', star_rating: 1, review_text: 'No reply wanted', review_reply: null, dismissed: true, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
      { id: 'r-replied', reviewer_name: 'Happy', star_rating: 5, review_text: 'Great', review_reply: 'Thanks!', dismissed: false, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
    ];

    const stats = await executeReviewTool('get_review_stats', {});
    expect(stats.total_reviews).toBe(3);
    expect(stats.unresponded).toBe(1);
    expect(stats.response_rate).toBe(33);

    // Dismissed unanswered review does NOT count as replied in response_rate (1 replied / 2 total = 50%).
    state.google_reviews = [
      { id: 'r-dismissed', reviewer_name: 'Hostile', star_rating: 1, review_text: 'No reply wanted', review_reply: null, dismissed: true, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
      { id: 'r-replied', reviewer_name: 'Happy', star_rating: 5, review_text: 'Great', review_reply: 'Thanks!', dismissed: false, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
    ];
    const dismissedStats = await executeReviewTool('get_review_stats', {});
    expect(dismissedStats.total_reviews).toBe(2);
    expect(dismissedStats.unresponded).toBe(0);
    expect(dismissedStats.response_rate).toBe(50);

    state.google_reviews = [
      { id: 'r-rating-only', reviewer_name: 'Star Only', star_rating: 5, review_text: null, review_reply: null, dismissed: false, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
      { id: 'r-dismissed', reviewer_name: 'Hostile', star_rating: 1, review_text: 'No reply wanted', review_reply: null, dismissed: true, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
      { id: 'r-replied', reviewer_name: 'Happy', star_rating: 5, review_text: 'Great', review_reply: 'Thanks!', dismissed: false, missing_since: null, location_id: 'sarasota', review_created_at: nowIso },
    ];
    const unresp = await executeReviewTool('get_unresponded_reviews', {});
    expect(unresp.unresponded.map((r) => r.id)).toEqual(['r-rating-only']);
  });

  test('searchReviews and getReviewTrends exclude removed (missing_since) reviews', async () => {
    const nowIso = new Date().toISOString();
    state.google_reviews = [
      { id: 'r-live', reviewer_name: 'Live Person', star_rating: 5, review_text: 'Great lawn', review_reply: null, missing_since: null, location_id: 'bradenton', review_created_at: nowIso },
      { id: 'r-gone', reviewer_name: 'Removed Person', star_rating: 1, review_text: 'Great lawn', review_reply: null, missing_since: nowIso, location_id: 'bradenton', review_created_at: nowIso },
    ];

    const found = await executeReviewTool('search_reviews', { search: 'lawn' });
    expect(found.reviews.map((r) => r.id)).toEqual(['r-live']);

    const trends = await executeReviewTool('get_review_trends', { months: 1 });
    expect(trends.trend[0].total).toBe(1);
    expect(trends.trend[0].negative).toBe(0);
  });

  test('triggerReviewRequest ignores soft-deleted customers and returns the resolved service-contact phone', async () => {
    state.customers = [
      { id: 'c-deleted', first_name: 'Sam', last_name: 'Archived', phone: '+19415550001', deleted_at: '2026-06-01T00:00:00Z' },
      { id: 'c-live', first_name: 'Sam', last_name: 'Active', phone: '+19415550002', service_contact_phone: '+19415559999', deleted_at: null },
    ];
    state.review_requests = [{ id: 'rr-1', customer_id: 'c-other', status: 'sent', sms_sent_at: '2026-06-10T12:00:00Z', created_at: '2026-01-01T00:00:00Z' }];

    const deletedById = await executeReviewTool('trigger_review_request', { customer_id: 'c-deleted' });
    expect(deletedById).toEqual({ error: 'Customer not found' });

    const deletedByName = await executeReviewTool('trigger_review_request', { customer_name: 'Archived' });
    expect(deletedByName).toEqual({ error: 'Customer not found' });

    const liveRes = await executeReviewTool('trigger_review_request', { customer_id: 'c-live' });
    expect(liveRes.success).toBe(true);
    expect(liveRes.phone).toBe('+19415559999');
  });
});
