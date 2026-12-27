/**
 * One lock decides whether a review is still live before its reply or post goes
 * out: a review that was removed, or a check that failed, publishes nothing.
 */

jest.mock('../models/db', () => {
  const state = { firstHandlers: {}, updateHandlers: {}, calls: [] };
  const dbFn = (table) => {
    const ctx = { table, where: [], whereNull: [], whereRaw: [] };
    const builder = {
      where(...args) { ctx.where.push(args); return builder; },
      whereNull(col) { ctx.whereNull.push(col); return builder; },
      whereRaw(...args) { ctx.whereRaw.push(args); return builder; },
      async first() {
        state.calls.push({ op: 'first', table, ctx });
        const handler = state.firstHandlers[table];
        return handler ? handler(ctx) : undefined;
      },
      async update(patch) {
        state.calls.push({ op: 'update', table, ctx, patch });
        const handler = state.updateHandlers[table];
        return handler ? handler(ctx, patch) : 0;
      },
    };
    return builder;
  };
  dbFn.__state = state;
  return dbFn;
});

jest.mock('../utils/cron-lock', () => ({
  runExclusive: async (name, fn) => fn(),
  isLocked: async () => false,
  recordJobStart: async () => {},
  recordJobEnd: async () => {},
}));

const db = require('../models/db');
const { publishWithReviewLivenessLock } = require('../services/review-publish-lock');

const LIVE_REVIEW = { id: 'rev-1', location_id: 'loc-1', missing_since: null, testimonial_published_at: null };

const updateCalls = (table) => db.__state.calls.filter((c) => c.op === 'update' && c.table === table);

beforeEach(() => {
  db.__state.firstHandlers = {};
  db.__state.updateHandlers = {};
  db.__state.calls.length = 0;
});

describe('publishWithReviewLivenessLock — what blocks a publish', () => {
  test('a review Google removed is not published to, and no claim is written', async () => {
    db.__state.firstHandlers.google_reviews = async () => ({ ...LIVE_REVIEW, missing_since: '2026-08-07T12:00:00Z' });
    const publishFn = jest.fn();
    expect(await publishWithReviewLivenessLock('rev-1', publishFn)).toEqual({ blocked: true, missing: false });
    expect(publishFn).not.toHaveBeenCalled();
    expect(updateCalls('google_reviews')).toHaveLength(0);
  });

  test('a claim another publisher holds is lockBusy, not a second publish', async () => {
    db.__state.firstHandlers.google_reviews = async () => ({ ...LIVE_REVIEW });
    db.__state.updateHandlers.google_reviews = async () => 0;
    const publishFn = jest.fn();
    expect(await publishWithReviewLivenessLock('rev-1', publishFn)).toEqual({ blocked: true, lockBusy: true });
    expect(publishFn).not.toHaveBeenCalled();
  });

  test('a database failure on the claim aborts the publish', async () => {
    db.__state.firstHandlers.google_reviews = async () => ({ ...LIVE_REVIEW });
    db.__state.updateHandlers.google_reviews = async () => { throw new Error('connection reset'); };
    const publishFn = jest.fn();
    await expect(publishWithReviewLivenessLock('rev-1', publishFn)).rejects.toThrow('connection reset');
    expect(publishFn).not.toHaveBeenCalled();
  });
});

describe('publishWithReviewLivenessLock — abandonClaim', () => {
  test('abandon stops the claim lifecycle WITHOUT clearing it, and a later release stays a no-op', async () => {
    db.__state.firstHandlers.google_reviews = async () => ({ ...LIVE_REVIEW });
    db.__state.updateHandlers.google_reviews = async () => 1;
    const out = await publishWithReviewLivenessLock('rev-1', async () => 'ok');
    expect(out.blocked).toBe(false);
    expect(typeof out.abandonClaim).toBe('function');
    const updatesBefore = updateCalls('google_reviews').length; // the claim acquisition
    out.abandonClaim();
    await out.releaseClaim(); // released flag already set — must NOT clear the claim
    expect(updateCalls('google_reviews')).toHaveLength(updatesBefore);
  });
});
