/**
 * Unit tests for payroll-review-bonuses live-review & policy minRating enforcement:
 *   - readCandidates excludes unpaid payouts whose Google review has missing_since
 *     set or star_rating < policy.minRating
 *   - dropStaleLines deletes open imported lines when the linked review is removed
 *     or its rating drops below policy.minRating
 *   - markPayoutsPaid refuses (409) when a linked review was removed or dropped
 *     below policy.minRating before finalize
 *   - paid payouts remain untouched / immutable
 */

const mockGetPolicyForPayment = jest.fn();
const mockOverCapPayoutIds = jest.fn(async () => new Set());
const mockLockPayoutRows = jest.fn(async (_trx, ids) => ids.map((id) => ({ id })));
const mockLockTechnicianCap = jest.fn(async () => {});

jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
jest.mock('../config/feature-gates', () => ({
  payrollPayLinesLive: () => true,
  payrollReviewBonusImportLive: () => true,
}));
jest.mock('../services/review-incentives', () => ({
  PAYOUT_ELIGIBLE_SOURCES: ['google_review'],
  getPolicyForPayment: (...args) => mockGetPolicyForPayment(...args),
  overCapPayoutIds: (...args) => mockOverCapPayoutIds(...args),
  lockPayoutRows: (...args) => mockLockPayoutRows(...args),
  lockTechnicianCap: (...args) => mockLockTechnicianCap(...args),
}));

const { syncReviewBonusLines, markPayoutsPaid } = require('../services/payroll-review-bonuses');

const P_LIVE = '11111111-1111-4111-8111-111111111111';
const P_REMOVED = '22222222-2222-4222-8222-222222222222';
const P_DROPPED = '33333333-3333-4333-8333-333333333333';
const TECH_ID = '44444444-4444-4444-8444-444444444444';

function makeTrx({ openLines = [], payouts = [], reviews = [], checkIds = ['chk-1'] }) {
  const deletedLineIds = [];
  const insertedLines = [];
  const updatedPayouts = [];
  const reviewMap = new Map(reviews.map((r) => [r.id, r]));

  function query(table) {
    const t = String(table).split(/\s+as\s+/i)[0];
    const state = {
      whereObj: {},
      whereIns: [],
      raws: [],
      joinedReviews: false,
    };
    const q = {
      join() { return q; },
      leftJoin(target) {
        if (String(target).startsWith('google_reviews')) state.joinedReviews = true;
        return q;
      },
      where(a, b, c) {
        if (a && typeof a === 'object') Object.assign(state.whereObj, a);
        else if (arguments.length === 2) state.whereObj[a] = b;
        else if (arguments.length === 3) state.whereObj[a] = [b, c];
        return q;
      },
      whereIn(col, vals) { state.whereIns.push([col, vals]); return q; },
      whereNotIn() { return q; },
      whereRaw(sql, bindings = []) { state.raws.push([String(sql), bindings]); return q; },
      orderBy() { return q; },
      forUpdate() { return q; },
      skipLocked() { return q; },
      select() { return q; },
      insert(rows) {
        insertedLines.push(...rows);
        return {
          onConflict() {
            return {
              ignore() {
                return { returning: async () => rows.map((r) => ({ source_id: r.source_id })) };
              },
            };
          },
        };
      },
      async del() {
        const [, ids] = state.whereIns.find(([c]) => c === 'id') || [null, []];
        deletedLineIds.push(...ids);
        return ids.length;
      },
      async update(patch) {
        if (t !== 'review_incentive_payouts') return 0;
        const [, ids] = state.whereIns.find(([c]) => c === 'id') || [null, []];
        const minRatingRaw = state.raws.find(([sql]) => sql.includes('gr.missing_since IS NULL'));
        const minRating = minRatingRaw ? Number(minRatingRaw[1][0]) : 1;
        let count = 0;
        for (const p of payouts) {
          if (!ids.includes(p.id)) continue;
          if (state.whereObj.status && p.status !== state.whereObj.status) continue;
          if (state.whereObj.technician_id && p.technician_id !== state.whereObj.technician_id) continue;
          if (p.google_review_id) {
            const gr = reviewMap.get(p.google_review_id);
            if (!gr || gr.missing_since != null || Number(gr.star_rating || 0) < minRating) continue;
          }
          Object.assign(p, patch);
          updatedPayouts.push(p.id);
          count += 1;
        }
        return count;
      },
      then(resolve, reject) {
        try {
          if (t === 'payroll_checks') return Promise.resolve(checkIds.map((id) => ({ id }))).then(resolve, reject);
          if (t === 'payroll_pay_lines') {
            // Lines default to base payout lines; filter by source_type like the real queries do.
            const typed = openLines.map((l) => ({ source_type: 'review_incentive_payout', ...l }));
            const typeIn = state.whereIns.find(([c]) => c === 'source_type');
            const typeEq = state.whereObj.source_type;
            const rows = typed.filter((l) => (!typeIn || typeIn[1].includes(l.source_type)) && (!typeEq || l.source_type === typeEq));
            return Promise.resolve(rows).then(resolve, reject);
          }
          if (t === 'review_incentive_payouts') {
            let rows = payouts.map((p) => {
              const gr = p.google_review_id ? reviewMap.get(p.google_review_id) : null;
              return {
                ...p,
                review_exists: gr ? gr.id : null,
                review_missing_since: gr ? gr.missing_since : null,
                review_star_rating: gr ? gr.star_rating : null,
              };
            });
            const idFilter = state.whereIns.find(([c]) => c === 'p.id');
            if (idFilter) rows = rows.filter((r) => idFilter[1].includes(r.id));
            if (state.whereObj['p.status']) rows = rows.filter((r) => r.status === state.whereObj['p.status']);
            const liveRaw = state.raws.find(([sql]) => sql.includes('gr.missing_since IS NULL'));
            if (liveRaw) {
              const minRating = Number(liveRaw[1][0]) || 1;
              rows = rows.filter((r) => !r.google_review_id
                || (r.review_exists != null && r.review_missing_since == null && Number(r.review_star_rating || 0) >= minRating));
            }
            return Promise.resolve(rows).then(resolve, reject);
          }
          return Promise.resolve([]).then(resolve, reject);
        } catch (err) {
          return Promise.reject(err).then(resolve, reject);
        }
      },
    };
    return q;
  }

  const trx = jest.fn(query);
  trx.raw = (sql) => sql;
  trx.fn = { now: () => new Date('2026-09-20T12:00:00Z') };
  trx.__deletedLineIds = deletedLineIds;
  trx.__insertedLines = insertedLines;
  trx.__updatedPayouts = updatedPayouts;
  return trx;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetPolicyForPayment.mockResolvedValue({ minRating: 4, monthlyCapCount: 15 });
  mockOverCapPayoutIds.mockResolvedValue(new Set());
});

describe('payroll-review-bonuses live-review & rating-drop exclusion', () => {
  test('syncReviewBonusLines drops stale open lines for removed/rating-dropped reviews and imports only live eligible payouts', async () => {
    const trx = makeTrx({
      openLines: [
        { id: 'line-removed', technician_id: TECH_ID, amount_cents: 1500, source_id: P_REMOVED, earned_week_start: '2026-09-14' },
        { id: 'line-dropped', technician_id: TECH_ID, amount_cents: 1500, source_id: P_DROPPED, earned_week_start: '2026-09-14' },
      ],
      reviews: [
        { id: 'gr-live', missing_since: null, star_rating: 5 },
        { id: 'gr-removed', missing_since: '2026-09-18T00:00:00Z', star_rating: 5 },
        { id: 'gr-dropped', missing_since: null, star_rating: 2 },
      ],
      payouts: [
        { id: P_LIVE, technician_id: TECH_ID, amount_cents: 1500, status: 'earned', source: 'google_review', google_review_id: 'gr-live', earned_on: '2026-09-16' },
        { id: P_REMOVED, technician_id: TECH_ID, amount_cents: 1500, status: 'earned', source: 'google_review', google_review_id: 'gr-removed', earned_on: '2026-09-16' },
        { id: P_DROPPED, technician_id: TECH_ID, amount_cents: 1500, status: 'earned', source: 'google_review', google_review_id: 'gr-dropped', earned_on: '2026-09-16' },
      ],
    });

    const res = await syncReviewBonusLines(trx, { weekEnd: '2026-09-20', lock: true, actorId: 'admin-1' });
    expect(res).toEqual({ removed: 2, added: 1 });
    expect(trx.__deletedLineIds.sort()).toEqual(['line-dropped', 'line-removed']);
    expect(trx.__insertedLines.map((l) => l.source_id)).toEqual([P_LIVE]);
    expect(mockOverCapPayoutIds).toHaveBeenCalledWith(trx, expect.objectContaining({ cap: 15, minRating: 4 }));
  });

  test('markPayoutsPaid rejects finalize (409) if an earned payout review was removed or dropped below minRating', async () => {
    const trx = makeTrx({
      openLines: [{ source_id: P_DROPPED, technician_id: TECH_ID }],
      reviews: [{ id: 'gr-dropped', missing_since: null, star_rating: 3 }],
      payouts: [{ id: P_DROPPED, technician_id: TECH_ID, amount_cents: 1500, status: 'earned', source: 'google_review', google_review_id: 'gr-dropped' }],
    });

    await expect(markPayoutsPaid(trx, 'run-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
    expect(trx.__updatedPayouts).toEqual([]);
  });

  test('markPayoutsPaid succeeds when the linked Google review is live and meets policy minRating', async () => {
    const trx = makeTrx({
      openLines: [{ source_id: P_LIVE, technician_id: TECH_ID }],
      reviews: [{ id: 'gr-live', missing_since: null, star_rating: 5 }],
      payouts: [{ id: P_LIVE, technician_id: TECH_ID, amount_cents: 1500, status: 'earned', source: 'google_review', google_review_id: 'gr-live' }],
    });

    await markPayoutsPaid(trx, 'run-1', 'admin-1');
    expect(trx.__updatedPayouts).toEqual([P_LIVE]);
  });
});
