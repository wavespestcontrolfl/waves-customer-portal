// Auto-reply runner: gate modes, jitter anchor, atomic claims, and the
// per-row state machine (park / shadow / post / retry). The drafter,
// publisher, grounding, GBP client and bells are mocked; the runner's own
// decisions are what is under test.
const mockDraft = jest.fn();
const mockPublish = jest.fn();
const mockNotify = jest.fn(async () => ({}));
const mockAccountFacts = jest.fn(async () => null);
const mockVerify = jest.fn(() => null);
const mockGbp = { isLocationConfigured: jest.fn(async () => true) };
const state = { rows: [], raws: [] };

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/google-business', () => mockGbp);
jest.mock('../services/notification-service', () => ({ notifyAdmin: (...a) => mockNotify(...a) }));
jest.mock('../config/locations', () => ({ WAVES_LOCATIONS: [{ id: 'sarasota', name: 'Sarasota' }, { id: 'venice', name: 'Venice' }] }));
jest.mock('../services/review-reply/grounding', () => ({
  buildReplyGrounding: jest.fn(async (row) => ({ version: 'grounding-v1', reviewId: row.id, reviewerName: row.reviewer_name, customerId: row.customer_id || null, review: { rating: row.star_rating, text: row.review_text || '' }, account: null, provenance: {} })),
  loadActiveTechFirstNames: jest.fn(async () => ['Marcus']),
  loadAccountFacts: (...a) => mockAccountFacts(...a),
  accountFingerprint: (a) => (a ? `fp:${a.city || ''}|${a.tenure || ''}` : 'fp:none'),
  groundingCustomerId: (r) => (r && r.customer_id && r.link_source !== 'click_auto' ? r.customer_id : null),
}));
jest.mock('../services/review-reply/drafter', () => ({
  draftReviewReply: (...a) => mockDraft(...a),
  verifyReplyText: (...a) => mockVerify(...a),
  loadRecentPostedReplies: jest.fn(async () => []),
  classifyReplyMode: jest.fn(() => 'service_quality'),
  REPLY_VERSION: 'reply-v1',
}));
jest.mock('../services/review-reply/publisher', () => {
  class ReviewReplyError extends Error {
    constructor(code, message, { status = 500, cause = null } = {}) { super(message); this.code = code; this.status = status; if (cause) this.cause = cause; }
  }
  return {
    publishReviewReply: (...a) => mockPublish(...a),
    ReviewReplyError,
    CODES: { HAS_REPLY: 'already_replied', MISSING: 'review_missing', RACE: 'removed_during_publish', LOCK_BUSY: 'lock_busy', GOOGLE_FAILED: 'google_failed', NOT_CONFIGURED: 'gbp_not_configured', NO_RESOURCE: 'no_gbp_resource', STALE: 'stale_claim', PERSIST_FAILED: 'persist_failed', REVIEW_CHANGED: 'review_changed', GOOGLE_UNCERTAIN: 'google_uncertain', RECONCILE_FAILED: 'reconcile_failed' },
  };
});
jest.mock('../models/db', () => {
  const dbFn = (table) => {
    if (table === 'knex_migrations') {
      const mig = { where() { return mig; }, orderBy() { return mig; }, async first() { return state.migration || null; } };
      return mig;
    }
    const filters = [];
    let agg = null; let groupCol = null; let order = null; let limitN = null;
    const hits = () => state.rows.filter((r) => filters.every((f) => f(r)));
    const aggregate = (rows) => {
      const as = agg.as;
      if (agg.kind === 'count') return { [as]: rows.length };
      const vals = rows.map((r) => r[agg.col]).filter((v) => v != null).sort();
      return { [as]: vals[0] || null };
    };
    const api = {
      where(a, b, c) {
        if (typeof a === 'string') {
          if (arguments.length === 3) { filters.push((r) => (b === '>=' ? r[a] >= c : b === '<=' ? r[a] <= c : b === '<' ? r[a] < c : (b === '!=' || b === '<>') ? r[a] !== c : b === 'like' ? (r[a] != null && new RegExp('^' + String(c).split('%').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's').test(String(r[a]))) : r[a] === c)); return api; }
          filters.push((r) => r[a] === b); return api;
        }
        if (typeof a === 'function') {
          // needsRealReply branch: whereNull(review_reply) OR like '[DRAFT]%'
          filters.push((r) => r.review_reply == null || String(r.review_reply).startsWith('[DRAFT]'));
        } else {
          filters.push((r) => Object.entries(a).every(([k, v]) => r[k] === v));
        }
        return api;
      },
      whereNull(col) { filters.push((r) => r[col] == null); return api; },
      whereIn(col, vals) { filters.push((r) => vals.includes(r[col])); return api; },
      whereNotNull(col) { filters.push((r) => r[col] != null); return api; },
      forUpdate() { return api; },
      whereRaw(sql, params) {
        if (/publish_claimed_until/.test(sql)) filters.push((r) => r.publish_claimed_until == null || new Date(r.publish_claimed_until) < new Date(params[0]));
        if (/auto_reply_claimed_until IS NULL OR auto_reply_claimed_until </.test(sql)) filters.push((r) => r.auto_reply_claimed_until == null || new Date(r.auto_reply_claimed_until) < new Date(params[0]));
        if (/^COALESCE\(star_rating, 0\) < 4$/.test(sql)) filters.push((r) => (Number(r.star_rating) || 0) < 4);
        if (/auto_reply_reason IN \('low_rating', 'unrated'\) OR/.test(sql)) filters.push((r) => ['low_rating', 'unrated'].includes(r.auto_reply_reason) || (['provider_down', 'verifier_reject', 'runner_error', 'location_disabled'].includes(r.auto_reply_reason) && (Number(r.star_rating) || 0) < 4));
        if (/auto_reply_grounding->'review'->>'rating'/.test(sql)) filters.push((r) => (Number(r.auto_reply_grounding?.review?.rating) || Number(r.star_rating) || 0) >= params[0]);
        if (/COALESCE\(dismissed, false\) = false/.test(sql)) filters.push((r) => !r.dismissed);
        if (/auto_reply_version, ''\) NOT IN/.test(sql)) filters.push((r) => !['human', 'agent_ops'].includes(r.auto_reply_version || ''));
        if (/^\(created_at < \? OR review_created_at < \?\)$/.test(sql)) filters.push((r) => r.created_at < params[0] || r.review_created_at < params[1]);
        if (/^\(auto_reply_status IS NULL OR auto_reply_status IN \('queued', 'failed'\)/.test(sql)) filters.push((r) => r.auto_reply_status == null || ['queued', 'failed'].includes(r.auto_reply_status) || (r.auto_reply_status === 'parked' && ['human_draft', 'human_draft_stale'].includes(r.auto_reply_reason)));
        if (/lower\(location_id\) = ANY/.test(sql)) filters.push((r) => params[0].includes(String(r.location_id).toLowerCase()));
        return api;
      },
      orWhere() { return api; },
      modify(fn, ...args) { fn(api, ...args); return api; },
      orderBy(col, dir) { order = { col, dir: dir || 'asc' }; return api; },
      limit(n) { limitN = n; return api; },
      select() { return api; },
      groupBy(col) { groupCol = col; return api; },
      count(expr) { agg = { kind: 'count', as: (/as (\w+)/.exec(String(expr)) || [])[1] || 'n' }; return api; },
      min(expr) { const [col, as] = String(expr).split(/ as /); agg = { kind: 'min', col, as: as || col }; return api; },
      async first(...cols) { return agg ? aggregate(hits()) : hits()[0] || null; },
      async update(patch) {
        const hits = state.rows.filter((r) => filters.every((f) => f(r)));
        hits.forEach((r) => Object.assign(r, patch));
        return hits.length;
      },
      then(res) {
        if (agg && groupCol) {
          const groups = new Map();
          for (const r of hits()) groups.set(r[groupCol], [...(groups.get(r[groupCol]) || []), r]);
          return Promise.resolve([...groups].map(([k, rows]) => ({ [groupCol]: k, ...aggregate(rows) }))).then(res);
        }
        let out = hits();
        if (order) out = [...out].sort((x, y) => (x[order.col] < y[order.col] ? -1 : x[order.col] > y[order.col] ? 1 : 0) * (order.dir === 'desc' ? -1 : 1));
        if (limitN != null) out = out.slice(0, limitN);
        return Promise.resolve(out).then(res);
      },
    };
    return api;
  };
  // claimDueRows uses db.raw — emulate the atomic claim over state.rows.
  dbFn.raw = async (sql, params) => {
    state.raws.push(sql);
    const force = /AND id = \?/.test(sql);
    const hasLoc = /lower\(location_id\) = ANY\(\?\)/.test(sql);
    const [token, ...rest] = params;
    const now = new Date(force ? rest[1] : rest[0]);
    const [firstSeen, written] = force ? [] : rest.slice(1, 3);
    const locs = hasLoc ? rest[3] : null;
    const limit = rest[rest.length - 1];
    const hits = state.rows.filter((r) => r.reviewer_name !== '_stats' && r.missing_since == null && !r.dismissed
      && (!locs || locs.includes(String(r.location_id).toLowerCase()))
      && (force ? (r.id === rest[0] && !['skipped', 'retracted'].includes(r.auto_reply_status)) : (['queued', 'failed'].includes(r.auto_reply_status) && new Date(r.auto_reply_due_at) <= now && r.created_at >= firstSeen && r.review_created_at >= written))
      && (r.auto_reply_claimed_until == null || new Date(r.auto_reply_claimed_until) < now)
      && (!/publish_claimed_until IS NULL OR publish_claimed_until </.test(sql) || r.publish_claimed_until == null || new Date(r.publish_claimed_until) < now)).slice(0, limit);
    hits.forEach((r) => { r.auto_reply_claimed_until = token; });
    return { rows: hits.map((r) => ({ ...r })) };
  };
  return dbFn;
});

const Runner = require('../services/review-reply/runner');

const NOW = new Date('2026-08-27T15:00:00Z');
function row(over = {}) {
  const written = over.review_created_at || new Date(Date.now() - 10 * 60000).toISOString();
  return {
    // First seen when written, unless a test says Google showed it late.
    created_at: written,
    id: 'rev-1', location_id: 'sarasota', reviewer_name: 'Dana W.', star_rating: 5, review_text: 'Great work',
    // Relative: the claim applies the 48h deploy-forward cutoff against the
    // real clock (codex r74), so a fixed date would rot.
    review_reply: null, missing_since: null, review_created_at: written,
    auto_reply_status: 'queued', auto_reply_due_at: '2026-08-27T14:55:00Z', auto_reply_claimed_until: null, auto_reply_attempts: 0,
    ...over,
  };
}
const GOOD_DRAFT = { ok: true, text: 'Hi Dana,\n\nThanks.\n\nThe 🌊 Waves Pest Control Sarasota Team', mode: 'service_quality', version: 'reply-v1', attempts: 1, rejections: [] };

// The publisher wraps the GBP error as `cause`; readJsonOrThrow puts the HTTP status on it as googleStatus.
function googleFailure(googleStatus, causeExtra = {}) {
  const { ReviewReplyError } = require('../services/review-reply/publisher');
  return new ReviewReplyError('google_failed', `GBP ${googleStatus ?? 'error'}`, { status: 502, cause: Object.assign(new Error('gbp'), { googleStatus, ...causeExtra }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  state.rows = [];
  state.raws = [];
  state.migration = { migration_time: '2026-08-27T12:00:00Z' };
  Runner._resetRolloutCutoffCache();
  delete process.env.GATE_REVIEW_AUTO_REPLY;
  delete process.env.REVIEW_AUTO_REPLY_MIN_STARS;
  delete process.env.REVIEW_AUTO_REPLY_LOCATIONS;
  mockDraft.mockResolvedValue(GOOD_DRAFT);
  mockAccountFacts.mockReset().mockResolvedValue(null);
  mockVerify.mockReset().mockReturnValue(null);
  mockPublish.mockImplementation(async ({ reviewId, autoFields, guard }) => {
    const r = state.rows.find((x) => x.id === reviewId);
    // Mirrors the real publisher's in-claim recheck: the guard runs on a fresh row.
    const stale = guard ? await guard({ ...r }) : null;
    if (stale) {
      const { ReviewReplyError } = require('../services/review-reply/publisher');
      throw new ReviewReplyError('stale_claim', stale, { status: 409 });
    }
    Object.assign(r, { review_reply: 'posted', ...(autoFields || {}) });
    return { googlePosted: true };
  });
});

describe('gate + config', () => {
  test('mode parses off/shadow/auto, anything else is off', () => {
    expect(Runner.mode()).toBe('off');
    process.env.GATE_REVIEW_AUTO_REPLY = 'true'; expect(Runner.mode()).toBe('off');
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow'; expect(Runner.mode()).toBe('shadow');
    process.env.GATE_REVIEW_AUTO_REPLY = 'AUTO'; expect(Runner.mode()).toBe('auto');
  });
  test('cron tick is a no-op when the gate is off (nothing claimed)', async () => {
    state.rows = [row()];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ mode: 'off', claimed: 0 });
    expect(state.raws).toHaveLength(0);
  });
});

describe('computeDueAt — jitter anchored on review creation, clamped when overdue', () => {
  const cfg = { delayMin: 15, delayMax: 180 };
  test('fresh review: created + [15, 180] minutes', () => {
    const created = new Date(NOW.getTime() - 5 * 60000);
    const lo = Runner.computeDueAt(created, { now: NOW, cfg, rand: () => 0 });
    const hi = Runner.computeDueAt(created, { now: NOW, cfg, rand: () => 1 });
    expect(lo.getTime() - created.getTime()).toBe(15 * 60000);
    expect(hi.getTime() - created.getTime()).toBe(180 * 60000);
  });
  test('overdue review (found late by the hourly sync): short delay from now, never instant', () => {
    const created = new Date(NOW.getTime() - 6 * 3600000);
    const due = Runner.computeDueAt(created, { now: NOW, cfg, rand: () => 0 });
    expect(due.getTime() - NOW.getTime()).toBe(5 * 60000);
    const due2 = Runner.computeDueAt(created, { now: NOW, cfg, rand: () => 1 });
    expect(due2.getTime() - NOW.getTime()).toBe(20 * 60000);
  });
  test('never due later than 5.5 h after first seen, whatever the delay settings', () => {
    const slow = { delayMin: 1440, delayMax: 1440 };
    const due = Runner.computeDueAt(NOW, { now: NOW, cfg: slow, rand: () => 1 });
    expect(due.getTime() - NOW.getTime()).toBe(5.5 * 3600000);
    // First seen 5 h ago: the cap leaves 30 min, not another 5.5 h.
    const seen = new Date(NOW.getTime() - 5 * 3600000);
    expect(Runner.computeDueAt(seen, { now: NOW, cfg: slow, rand: () => 1, firstSeenAt: seen }).getTime() - NOW.getTime()).toBe(0.5 * 3600000);
  });
  test('missing creation time anchors on now', () => {
    const due = Runner.computeDueAt(null, { now: NOW, cfg, rand: () => 0 });
    expect(due.getTime() - NOW.getTime()).toBe(15 * 60000);
  });
});

describe('autoReplyInsertFields (merged into the sync INSERT)', () => {
  const base = { location_id: 'sarasota', reviewer_name: 'Dana W.', owner_reply: null, review_created_at: '2026-08-27T14:50:00Z', star_rating: 5 };
  test('gate off → nothing; shadow/auto → queued with a due time', () => {
    expect(Runner.autoReplyInsertFields(base, { now: NOW })).toEqual({});
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    const f = Runner.autoReplyInsertFields(base, { now: NOW });
    expect(f.auto_reply_status).toBe('queued');
    expect(new Date(f.auto_reply_due_at).getTime()).toBeGreaterThan(NOW.getTime());
  });
  test('never queues a review under 4★ or unrated (owner ruling 2026-08-29)', () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    for (const star_rating of [0, 1, 2, 3, null, undefined, 'x']) expect(Runner.autoReplyInsertFields({ ...base, star_rating }, { now: NOW })).toEqual({});
    expect(Runner.autoReplyInsertFields({ ...base, star_rating: 4 }, { now: NOW }).auto_reply_status).toBe('queued');
    expect(Runner.autoReplyInsertFields({ ...base, star_rating: '5' }, { now: NOW }).auto_reply_status).toBe('queued');
    expect(Runner.ratingEligible(3.9)).toBe(false);
  });
  test('the insert never queues a review written over 48 h ago: late or imported is the catch-up\'s call', () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    expect(Runner.autoReplyInsertFields({ ...base, review_created_at: '2026-08-01T00:00:00Z' }, { now: NOW })).toEqual({});
    expect(Runner.autoReplyInsertFields({ ...base, review_created_at: null }, { now: NOW })).toEqual({});
    expect(Runner.autoReplyInsertFields({ ...base, review_created_at: '2026-08-26T20:00:00Z' }, { now: NOW }).auto_reply_status).toBe('queued');
  });
  test('never queues _stats rows, dismissed rows, replied rows, or disabled locations', () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    // Frozen clock (codex r23): the fixture's review_created_at is a fixed
    // date and the 48h max queue age is measured from `now`.
    expect(Runner.autoReplyInsertFields({ ...base, reviewer_name: '_stats' }, { now: NOW })).toEqual({});
    expect(Runner.autoReplyInsertFields({ ...base, dismissed: true }, { now: NOW })).toEqual({});
    expect(Runner.autoReplyInsertFields({ ...base, owner_reply: 'Owner already replied on Google' }, { now: NOW })).toEqual({});
    expect(Runner.autoReplyInsertFields({ ...base, owner_reply: '[DRAFT] local' }, { now: NOW }).auto_reply_status).toBe('queued');
    process.env.REVIEW_AUTO_REPLY_LOCATIONS = 'sarasota';
    expect(Runner.autoReplyInsertFields({ ...base, location_id: 'venice' }, { now: NOW })).toEqual({});
    expect(Runner.autoReplyInsertFields(base, { now: NOW }).auto_reply_status).toBe('queued');
  });
});

describe('enqueueMissedReviews — catch-up for rows the insert-time gate skipped', () => {
  test('queues NULL-state rows inside the max age once the switch is on; history, replied, dismissed, out-of-scope and already-stated rows stay put; off = nothing', async () => {
    const now = new Date('2026-08-27T16:00:00Z');
    const rows = () => [
      row({ id: 'fresh', auto_reply_status: null, auto_reply_due_at: null, review_created_at: '2026-08-27T15:00:00Z' }),
      row({ id: 'old', auto_reply_status: null, auto_reply_due_at: null, review_created_at: '2026-08-20T15:00:00Z' }),
      row({ id: 'replied', auto_reply_status: null, auto_reply_due_at: null, review_created_at: '2026-08-27T15:00:00Z', review_reply: 'Owner replied' }),
      row({ id: 'dismissed', auto_reply_status: null, auto_reply_due_at: null, review_created_at: '2026-08-27T15:00:00Z', dismissed: true }),
      row({ id: 'venice', auto_reply_status: null, auto_reply_due_at: null, review_created_at: '2026-08-27T15:00:00Z', location_id: 'venice' }),
      row({ id: 'stats', auto_reply_status: null, auto_reply_due_at: null, review_created_at: '2026-08-27T15:00:00Z', reviewer_name: '_stats' }),
      row({ id: 'done', auto_reply_status: 'skipped', review_created_at: '2026-08-27T15:00:00Z' }),
      // Inserted BEFORE the auto-reply migration ran (pre-deploy history): never queued (owner ruling).
      row({ id: 'prehook', auto_reply_status: null, auto_reply_due_at: null, review_created_at: '2026-08-27T15:00:00Z', created_at: '2026-08-27T11:00:00Z' }),
    ].map((r) => ({ created_at: '2026-08-27T15:05:00Z', ...r }));
    state.rows = rows();
    expect(await Runner.enqueueMissedReviews({ now })).toBe(0); // gate unset = off
    expect(state.rows.every((r) => r.id === 'done' || r.auto_reply_status == null)).toBe(true);
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    process.env.REVIEW_AUTO_REPLY_LOCATIONS = 'sarasota';
    expect(await Runner.enqueueMissedReviews({ now })).toBe(1);
    const by = Object.fromEntries(state.rows.map((r) => [r.id, r]));
    expect(by.fresh.auto_reply_status).toBe('queued');
    expect(new Date(by.fresh.auto_reply_due_at).getTime()).toBeGreaterThan(now.getTime());
    for (const id of ['old', 'replied', 'dismissed', 'venice', 'stats', 'prehook']) expect(by[id].auto_reply_status).toBeNull();
    expect(by.done.auto_reply_status).toBe('skipped');
    // Idempotent: a second tick finds nothing.
    expect(await Runner.enqueueMissedReviews({ now })).toBe(0);
    // Widening the location scope later picks Venice up while it is still inside the window.
    delete process.env.REVIEW_AUTO_REPLY_LOCATIONS;
    expect(await Runner.enqueueMissedReviews({ now })).toBe(1);
    expect(by.venice.auto_reply_status).toBe('queued');
    // No durable rollout cutoff (migration row missing) ⇒ catch-up disabled, fail closed.
    Runner._resetRolloutCutoffCache();
    state.migration = null;
    state.rows = rows();
    expect(await Runner.enqueueMissedReviews({ now })).toBe(0);
    expect(state.rows.every((r) => r.id === 'done' || r.auto_reply_status == null)).toBe(true);
  });
  test('eligibility is applied in SQL: a wall of replied rows cannot starve an eligible one (codex r26)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    const now = new Date('2026-08-27T16:00:00Z');
    state.rows = Array.from({ length: 30 }, (_, i) => row({ id: `replied-${i}`, auto_reply_status: null, auto_reply_due_at: null, created_at: '2026-08-27T13:00:00Z', review_created_at: `2026-08-27T10:${String(i).padStart(2, '0')}:00Z`, review_reply: 'Owner replied' }));
    state.rows.push(row({ id: 'eligible', auto_reply_status: null, auto_reply_due_at: null, created_at: '2026-08-27T15:31:00Z', review_created_at: '2026-08-27T15:30:00Z' }));
    expect(await Runner.enqueueMissedReviews({ now })).toBe(1);
    expect(state.rows.find((r) => r.id === 'eligible').auto_reply_status).toBe('queued');
    expect(state.rows.filter((r) => r.id !== 'eligible').every((r) => r.auto_reply_status == null)).toBe(true);
  });

  test('the cron runs the catch-up before claiming', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row({ id: 'fresh', auto_reply_status: null, auto_reply_due_at: null, created_at: new Date(Date.now() - 3500000).toISOString(), review_created_at: new Date(Date.now() - 3600000).toISOString() })];
    const stats = await Runner.processDueAutoReplies();
    expect(stats.enqueued).toBe(1);
    expect(state.rows[0].auto_reply_status).not.toBeNull();
  });
});

describe('late arrivals (owner 2026-12-26: within 6 h of when we first see it)', () => {
  const H = 3600000;
  const ago = (h) => new Date(Date.now() - h * H).toISOString();
  const rollout = ago(24 * 60);
  // A review Google showed us `lateH` hours after it was written, first seen `seenH` hours ago.
  const late = (id, lateH, over = {}, seenH = 2) => row({ id, auto_reply_status: null, auto_reply_due_at: null, gbp_review_name: `accounts/a/locations/l/reviews/${id}`, created_at: ago(seenH), review_created_at: ago(seenH + lateH), ...over });
  const known = (over = {}) => row({ id: 'known', auto_reply_status: 'posted', review_reply: 'Thanks', review_created_at: ago(24 * 30), ...over });
  const get = (id) => state.rows.find((r) => r.id === id);
  const overdueBells = () => mockNotify.mock.calls.filter((c) => c[3].dedupeKey.endsWith(':no_reply_6h'));
  beforeEach(() => { process.env.GATE_REVIEW_AUTO_REPLY = 'auto'; });

  test.each([55, 169])('a 5-star shown %i h late is queued, due inside 6 h of first seen, then claimed and posted (not expired)', async (lateH) => {
    state.rows = [known(), late('l', lateH)];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(1);
    expect(get('l').auto_reply_status).toBe('queued');
    expect(new Date(get('l').auto_reply_due_at) - new Date(get('l').created_at)).toBeLessThan(6 * H);
    get('l').auto_reply_due_at = ago(0.01);
    expect(await Runner.processDueAutoReplies()).toMatchObject({ claimed: 1, posted: 1 });
    expect(get('l').auto_reply_status).toBe('posted');
  });

  test('a bulk history import queues nothing, at a location that already had rows', async () => {
    // 2026-06-11 in miniature: rows from weeks ago, then a first full pull of old reviews.
    state.rows = [known(), ...[50, 80, 120, 200, 300].map((h) => late(`h${h}`, h)), late('ancient', 24 * 200)];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
    // Replied and low-star rows count as part of the import too.
    state.rows = [known(), late('one', 60), late('b', 70, { review_reply: 'Thanks' }), late('c', 80, { star_rating: 2 }), late('d', 90, { review_reply: 'Thanks' })];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
    expect(get('one').auto_reply_status).toBeNull();
  });

  test('an import of 200+ refused reviews does not hide a late one at another location', async () => {
    const wall = Array.from({ length: 220 }, (_, i) => late(`imp-${i}`, 24 * 13));
    state.rows = [known({ location_id: 'venice' }), known(), ...wall, late('real', 55, { location_id: 'venice' })];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(1);
    expect(get('real').auto_reply_status).toBe('queued');
  });

  test('an import in a new location or a rebuilt table queues nothing, however small', async () => {
    state.rows = [late('a', 55), known({ created_at: ago(2) }), known({ id: 'elsewhere', location_id: 'venice' })];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
  });

  test('refused: 1-3 stars, dismissed, replied, missing, the Places sample, over 14 days late; and nothing is judged before the pull has settled', async () => {
    const cases = { low: { star_rating: 1 }, three: { star_rating: 3 }, dismissed: { dismissed: true }, replied: { review_reply: 'Thanks' }, missing: { missing_since: ago(1) }, places: { gbp_review_name: null } };
    for (const [id, over] of Object.entries(cases)) {
      state.rows = [known(), late(id, 55, over)];
      expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
    }
    state.rows = [known(), late('old', 24 * 15)];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
    state.rows = [known(), late('unsettled', 55, {}, 1)];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
  });

  test('a late review first seen over 48 h ago is not swept up (deploy), and a queued row written long ago is never claimed', async () => {
    state.rows = [known(), late('dec16', 55, {}, 49)];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
    state.rows = [late('forced-in', 24 * 40, { auto_reply_status: 'queued', auto_reply_due_at: ago(1) })];
    expect(await Runner.processDueAutoReplies()).toMatchObject({ claimed: 0 });
    expect(get('forced-in')).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'queue_expired' });
    expect(mockPublish).not.toHaveBeenCalled();
  });

  test('a Google refusal keeps retrying past 6 h, on one bell key per review through to the park', async () => {
    mockPublish.mockRejectedValue(googleFailure(503));
    state.rows = [late('l', 55, { auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 3, auto_reply_due_at: ago(0.1) }, 7)];
    await Runner.processDueAutoReplies();
    expect(get('l')).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 4 });
    await Runner.processDueAutoReplies();
    expect(overdueBells()).toHaveLength(2); // the same key each tick: notifyAdmin keeps the first
    expect(new Set(mockNotify.mock.calls.map((c) => c[3].dedupeKey))).toEqual(new Set(['review-auto-reply:l:no_reply_6h']));
    expect(overdueBells()[0].slice(0, 2)).toEqual(['review', 'Review reply needs you']);
    Object.assign(get('l'), { auto_reply_attempts: 6, auto_reply_due_at: ago(0.1) });
    await Runner.processDueAutoReplies();
    expect(get('l').auto_reply_status).toBe('parked');
    expect(new Set(mockNotify.mock.calls.map((c) => c[3].dedupeKey)).size).toBe(1);
  });

  test('the 6 h bell: rings for a review the lane refused or an outage expired; quiet before 6 h, when due shortly, in shadow, and for old or 1-3 star rows', async () => {
    const ids = async (rows) => { mockNotify.mockClear(); state.rows = rows; await Runner.ringOverdueReplies(); return overdueBells().map((c) => c[3].metadata.reviewId).sort(); };
    expect(await ids([
      late('refused', 24 * 13, {}, 7), late('expired', 1, { auto_reply_reason: 'queue_expired' }, 60),
      late('draft', 1, { auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] mine' }, 7),
    ])).toEqual(['draft', 'expired', 'refused']);
    expect(await ids([
      late('early', 55, {}, 5), late('soon', 55, { auto_reply_status: 'queued', auto_reply_due_at: ago(-0.2) }, 7),
      late('history', 24 * 200, {}, 7), late('longago', 55, {}, 24 * 8), late('low', 1, { star_rating: 2 }, 7),
      late('posted', 1, { auto_reply_status: 'posted', review_reply: 'Thanks' }, 7), late('skipped', 1, { auto_reply_status: 'skipped' }, 7),
      late('parked', 1, { auto_reply_status: 'parked', auto_reply_reason: 'google_failed' }, 7), late('busy', 1, { publish_claimed_until: ago(-1) }, 7),
    ])).toEqual([]);
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    expect(await ids([late('refused', 24 * 13, {}, 7)])).toEqual([]);
  });

  test('a reply that may be live keeps its own bell key after 6 h', async () => {
    await Runner.__bellForTest(late('l', 1, {}, 9), { title: 'Review reply needs you', body: 'x', reason: 'persist_failed', action: true });
    expect(mockNotify.mock.calls[0][3].dedupeKey).toBe('review-auto-reply:l:persist_failed');
  });
});

describe('processDueAutoReplies — state machine', () => {
  test('auto mode: 5★ due row is drafted, published via the publisher as actor auto, and bells FYI', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ claimed: 1, posted: 1 });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    const call = mockPublish.mock.calls[0][0];
    expect(call.actor).toEqual({ type: 'auto', adminUserId: null });
    expect(call.text).toBe(GOOD_DRAFT.text);
    expect(call.autoFields).toMatchObject({ auto_reply_status: 'posted', auto_reply_mode: 'service_quality', auto_reply_version: 'reply-v1', auto_reply_claimed_until: null });
    expect(JSON.parse(call.autoFields.auto_reply_grounding).review.text).toBeUndefined();
    expect(mockNotify).toHaveBeenCalledWith('review', 'Auto-replied to a review', expect.stringContaining('5★'), expect.objectContaining({
      bell: true,
      dedupeKey: 'review-auto-reply:rev-1:auto_posted',
      metadata: expect.objectContaining({ feed: 'activity', severity: 'fyi', needsAction: false }),
    }));
  });

  test('shadow mode: draft lands as [DRAFT] on review_reply, nothing publishes', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row()];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ claimed: 1, drafted: 1, posted: 0 });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0].review_reply).toBe(`[DRAFT] ${GOOD_DRAFT.text}`);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_claimed_until: null, auto_reply_draft: GOOD_DRAFT.text });
  });

  test('under 4★ and unrated are left alone: queued rows leave via the tick sweep before any claim; no draft, no bell (owner ruling 2026-08-29)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ star_rating: 2, auto_reply_attempts: 2 }), row({ id: 'rev-0', star_rating: 0 })];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ lowRatingReleased: 2, claimed: 0, skipped: 0, parked: 0, posted: 0 });
    expect(mockDraft).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
    // NULL state with the reason stamped (not skipped): re-eligible if the reviewer later raises it.
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_due_at: null, auto_reply_claimed_until: null, auto_reply_attempts: 0 });
    expect(state.rows[0].review_reply).toBeNull();
    expect(state.rows[0].auto_reply_draft).toBeFalsy();
    expect(state.rows[1]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'unrated' });
  });

  test('a row edited under 4★ AFTER it was claimed is released at the claim (NULL state, reason stamped) — and before the location check (codex #3587 r4)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    process.env.REVIEW_AUTO_REPLY_LOCATIONS = 'venice';
    try {
      state.rows = [row({ star_rating: 2, auto_reply_attempts: 2, location_id: 'sarasota', auto_reply_claimed_until: '2099-01-01T00:00:00Z' })];
      const r = await Runner.processClaimedRow({ ...state.rows[0], _claimToken: '2099-01-01T00:00:00Z' });
      expect(r).toEqual({ outcome: 'skipped', reason: 'low_rating' });
      expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_claimed_until: null, auto_reply_attempts: 0 });
      expect(mockDraft).not.toHaveBeenCalled();
      expect(mockNotify).not.toHaveBeenCalled();
    } finally { delete process.env.REVIEW_AUTO_REPLY_LOCATIONS; }
  });

  test('Post now on an under-4★ review with the providers down never enters the cron retry lane (codex #3587 r4)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'provider_unavailable', error: 'all providers down', rejections: [] });
    // Earlier failures on the row (a legacy provider_down park, say) do not carry into a later re-entry (r5).
    state.rows = [row({ id: 'pn', star_rating: 2, auto_reply_status: null, auto_reply_reason: null, auto_reply_attempts: 2 })];
    const r = await Runner.postNow('pn', { type: 'admin' });
    expect(r).toEqual({ outcome: 'failed', reason: 'provider_unavailable' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating_requested', auto_reply_due_at: null, auto_reply_claimed_until: null, auto_reply_attempts: 0, auto_reply_draft: null, auto_reply_error: 'all providers down' });
    expect(mockNotify).not.toHaveBeenCalled();
    // Nothing for the tick to pick up or release.
    expect(await Runner.processDueAutoReplies()).toMatchObject({ lowRatingReleased: 0, claimed: 0 });
  });

  test('Post now on an under-4★ review whose drafts all fail the verifier leaves the lane the same way — never a verifier_reject park the legacy sweep would release (codex #3587 r5)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'verifier_reject', rejections: ['url', 'banned_phrase'], mode: 'service_quality', version: 'reply-v1' });
    state.rows = [row({ id: 'pn', star_rating: 0, auto_reply_status: null, auto_reply_reason: null, auto_reply_attempts: 1 })];
    const r = await Runner.postNow('pn', { type: 'admin' });
    expect(r).toEqual({ outcome: 'failed', reason: 'verifier_reject' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'unrated_requested', auto_reply_due_at: null, auto_reply_claimed_until: null, auto_reply_attempts: 0, auto_reply_draft: null, auto_reply_error: 'verifier_reject: url, banned_phrase' });
    expect(state.rows[0].review_reply).toBeNull();
    expect(mockNotify).not.toHaveBeenCalled();
    expect(await Runner.processDueAutoReplies()).toMatchObject({ lowRatingReleased: 0, claimed: 0 });
  });

  test('Post now that discards a stale under-4★ pipeline draft and then cannot redraft also clears the mirrored "[DRAFT]" text — it never becomes a human draft; an edited slot stays (codex #3587 r6)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    // Stored draft whose grounding fingerprint no longer matches ⇒ discarded ⇒ redraft ⇒ providers down.
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'provider_unavailable', error: 'all providers down', rejections: [] });
    state.rows = [row({ id: 'pn', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating_requested', auto_reply_draft: 'Old machine words.', review_reply: '[DRAFT] Old machine words.', auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: 'stale', accountFingerprint: 'stale' } })];
    const r = await Runner.postNow('pn', { type: 'admin' }, { expectedDraft: 'Old machine words.' });
    expect(r).toEqual({ outcome: 'failed', reason: 'provider_unavailable' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating_requested', auto_reply_draft: null, review_reply: null, reply_updated_at: null, auto_reply_claimed_until: null });
    expect(Runner.humanDraftOn(state.rows[0])).toBeNull();
    // A slot a person edited meanwhile is theirs: the release keeps it.
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'verifier_reject', rejections: ['url'], mode: 'service_quality', version: 'reply-v1' });
    state.rows = [row({ id: 'pn2', star_rating: 1, auto_reply_status: 'parked', auto_reply_reason: 'low_rating_requested', auto_reply_draft: 'Old machine words.', review_reply: '[DRAFT] My own words.', auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: 'stale', accountFingerprint: 'stale' } })];
    // humanDraftOn() sees a human draft here, so Post now publishes it instead of drafting — assert the classifier only.
    expect(Runner.humanDraftOn(state.rows[0])).toBe('My own words.');
  });

  test('gate OFF: the scheduler entry runModeIndependentSweeps still releases legacy under-4★ parks and re-rings failed bells; processDueAutoReplies(off) reports the same and claims nothing (codex #3587 r3)', async () => {
    delete process.env.GATE_REVIEW_AUTO_REPLY;
    expect(Runner.mode()).toBe('off');
    mockNotify.mockReset().mockResolvedValue({ id: 'n1' });
    state.rows = [
      row({ id: 'old-park', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: 'Hi Dana, sorry.', review_reply: '[DRAFT] Hi Dana, sorry.', auto_reply_version: 'reply-v1' }),
      row({ id: 'bell', star_rating: 5, auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', review_reply: 'Our reply', auto_reply_error: 'bell_failed:review_edited_after_post:edit' }),
      row({ id: 'due', star_rating: 5, auto_reply_status: 'queued', auto_reply_due_at: new Date(Date.now() - 60000).toISOString() }),
    ];
    expect(await Runner.runModeIndependentSweeps()).toEqual({ bellsRetried: 1, lowRatingReleased: 1 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', review_reply: '[DRAFT] Hi Dana, sorry.', auto_reply_draft: null });
    expect(state.rows[1].auto_reply_error).toBeNull();
    expect(state.rows[2]).toMatchObject({ auto_reply_status: 'queued' });
    // Idempotent; the cron entry (mode off) runs the same sweeps and never claims the due row.
    state.rows[0] = row({ id: 'old-park-2', star_rating: 1, auto_reply_status: 'parked', auto_reply_reason: 'unrated', auto_reply_draft: 'x', review_reply: null, auto_reply_version: 'reply-v1' });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ mode: 'off', bellsRetried: 0, lowRatingReleased: 1, claimed: 0, posted: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'unrated' });
    expect(state.rows[2]).toMatchObject({ auto_reply_status: 'queued' });
    mockNotify.mockReset().mockResolvedValue({});
  });

  test('pre-rule low-rating parks are swept back to NULL state; human drafts and reconciliation parks stay (codex #3587 r1)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [
      row({ id: 'old-park', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: 'Hi Dana, sorry.', review_reply: '[DRAFT] Hi Dana, sorry.', auto_reply_version: 'reply-v1', auto_reply_drafted_at: '2026-08-28T00:00:00Z' }),
      row({ id: 'old-unrated', star_rating: 0, auto_reply_status: 'parked', auto_reply_reason: 'unrated', auto_reply_draft: 'Thanks.', review_reply: null, auto_reply_version: 'reply-v1' }),
      row({ id: 'human', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: 'Human words.', review_reply: '[DRAFT] Human words.', auto_reply_version: 'human' }),
      row({ id: 'recon', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: 'x', auto_reply_version: 'reply-v1' }),
      // A draft a person asked for via Post now (hook): its own reason, never swept.
      row({ id: 'asked', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating_requested', auto_reply_draft: 'Asked for.', review_reply: '[DRAFT] Asked for.', auto_reply_version: 'reply-v1' }),
      // Under a live publish claim: a publisher is mid-flight, untouched.
      row({ id: 'claimed', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: 'y', review_reply: '[DRAFT] y', auto_reply_version: 'reply-v1', publish_claimed_until: '2099-01-01T00:00:00Z' }),
      // Under a live AUTO-REPLY claim: Post now holds it while it verifies, untouched (hook r3).
      row({ id: 'postnow', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: 'z', review_reply: '[DRAFT] z', auto_reply_version: 'reply-v1', auto_reply_claimed_until: '2099-01-01T00:00:00Z' }),
      // An EXPIRED auto-reply claim is not a claim.
      row({ id: 'expired', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: 'w', review_reply: '[DRAFT] w', auto_reply_version: 'reply-v1', auto_reply_claimed_until: '2000-01-01T00:00:00Z' }),
      // Legacy PENDING rows under 4★ (gate off at deploy ⇒ claimDueRows never runs): queued + failed leave too (r4).
      row({ id: 'q-low', star_rating: 3, auto_reply_status: 'queued', auto_reply_reason: null, auto_reply_due_at: '2099-01-01T00:00:00Z' }),
      row({ id: 'f-unrated', star_rating: 0, auto_reply_status: 'failed', auto_reply_reason: 'provider_unavailable', auto_reply_attempts: 2, auto_reply_due_at: '2099-01-01T00:00:00Z', auto_reply_error: 'down' }),
      row({ id: 'q-ok', star_rating: 5, auto_reply_status: 'queued', auto_reply_due_at: '2099-01-01T00:00:00Z' }),
      // Pre-rule under-4★ claims that parked as a terminal FAILURE before the old code stamped
      // low_rating / unrated leave too; the same reasons on a 4-5★ row are live parks (r5).
      row({ id: 'pd-low', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'provider_down', auto_reply_attempts: 3, auto_reply_error: 'down', auto_reply_version: 'reply-v1' }),
      row({ id: 'vr-unrated', star_rating: 0, auto_reply_status: 'parked', auto_reply_reason: 'verifier_reject', auto_reply_grounding: { review: { rating: 0 } }, auto_reply_version: 'reply-v1' }),
      row({ id: 'vr-ok', star_rating: 5, auto_reply_status: 'parked', auto_reply_reason: 'verifier_reject', auto_reply_version: 'reply-v1' }),
      // …including runner_error (exception before any publish attempt — publish failures park under
      // their own reasons) and location_disabled (allowlist narrowed while pre-rule rows were queued) (r7/r8).
      row({ id: 're-low', star_rating: 1, auto_reply_status: 'parked', auto_reply_reason: 'runner_error', auto_reply_attempts: 3, auto_reply_error: 'boom', auto_reply_version: 'reply-v1' }),
      row({ id: 'ld-low', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'location_disabled', auto_reply_version: null }),
      row({ id: 'ld-ok', star_rating: 4, auto_reply_status: 'parked', auto_reply_reason: 'location_disabled' }),
    ];
    expect(await Runner.sweepLowRatingParks()).toBe(9);
    expect(state.rows[14]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_attempts: 0, auto_reply_error: null });
    expect(state.rows[15]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating' });
    expect(state.rows[16]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'location_disabled' });
    expect(state.rows[11]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_attempts: 0, auto_reply_error: null, auto_reply_version: null });
    expect(state.rows[12]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'unrated', auto_reply_grounding: null });
    expect(state.rows[13]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'verifier_reject' });
    expect(state.rows[4]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'low_rating_requested', review_reply: '[DRAFT] Asked for.' });
    expect(state.rows[5]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'low_rating', review_reply: '[DRAFT] y' });
    expect(state.rows[6]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'low_rating', review_reply: '[DRAFT] z', auto_reply_claimed_until: '2099-01-01T00:00:00Z' });
    expect(state.rows[7]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', review_reply: '[DRAFT] w', auto_reply_draft: null, auto_reply_claimed_until: null });
    expect(state.rows[8]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_due_at: null });
    expect(state.rows[9]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'unrated', auto_reply_due_at: null, auto_reply_attempts: 0, auto_reply_error: null });
    expect(state.rows[10]).toMatchObject({ auto_reply_status: 'queued', star_rating: 5 });
    // Released rows keep their TEXT in the reply slot as an ordinary person's draft (a pre-rule Post-now draft
    // is indistinguishable from an automatic one — no data loss); the pipeline's own draft fields go, so the
    // list API emits no draftToken and Use Draft / Post now take the human path (r4).
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating', review_reply: '[DRAFT] Hi Dana, sorry.', auto_reply_draft: null, auto_reply_drafted_at: null, auto_reply_version: null, auto_reply_grounding: null, auto_reply_due_at: null, auto_reply_error: null, auto_reply_attempts: 0 });
    expect(Runner.humanDraftOn(state.rows[0])).toBe('Hi Dana, sorry.');
    expect(state.rows[1]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'unrated', auto_reply_draft: null });
    expect(state.rows[2]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'low_rating', review_reply: '[DRAFT] Human words.' });
    expect(state.rows[3]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain' });
    // Idempotent, and it runs on every tick.
    expect(await Runner.sweepLowRatingParks()).toBe(0);
    // A swept / released row that the reviewer later raises to 4-5★ re-enters via the catch-up enqueue.
    state.rows = [row({ id: 'up', star_rating: 5, auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_due_at: null, created_at: new Date(Date.now() - 3500000).toISOString(), review_created_at: new Date(Date.now() - 3600000).toISOString() })];
    expect(await Runner.enqueueMissedReviews({ rollout: new Date(Date.now() - 86400000).toISOString() })).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued' });
    // A released row that KEPT its "[DRAFT]" text is a person's draft from then on: the upgrade edit (sync)
    // parks it human_draft_stale like any human draft — old under-4★ wording is never auto-posted to the
    // now 4-5★ review, nor posted verbatim until a person edits it (hook on #3587 r6).
    const kept = row({ id: 'kept', star_rating: 2, auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_draft: null, auto_reply_version: null, review_reply: '[DRAFT] Hi Dana, sorry.' });
    expect(Runner.humanDraftOn(kept)).toBe('Hi Dana, sorry.');
    expect(Runner.reviewEditFields(kept, { star_rating: 5, review_text: kept.review_text, reviewer_name: kept.reviewer_name })).toEqual({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft_stale', auto_reply_claimed_until: null });
    state.rows = [{ ...kept, star_rating: 5, auto_reply_status: 'parked', auto_reply_reason: 'human_draft_stale', created_at: new Date(Date.now() - 3500000).toISOString(), review_created_at: new Date(Date.now() - 3600000).toISOString() }];
    expect(await Runner.enqueueMissedReviews({ rollout: new Date(Date.now() - 86400000).toISOString() })).toBe(0);
    await expect(Runner.postNow('kept', { type: 'admin' }, { expectedDraft: 'Hi Dana, sorry.' })).rejects.toMatchObject({ code: 'stale_claim' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft_stale', review_reply: '[DRAFT] Hi Dana, sorry.' });
    // …but not while it is still under 4★.
    state.rows = [row({ id: 'still-low', star_rating: 3, auto_reply_status: null, auto_reply_reason: 'low_rating', auto_reply_due_at: null, created_at: new Date(Date.now() - 3500000).toISOString(), review_created_at: new Date(Date.now() - 3600000).toISOString() })];
    expect(await Runner.enqueueMissedReviews({ rollout: new Date(Date.now() - 86400000).toISOString() })).toBe(0);
    expect(state.rows[0].auto_reply_status).toBeNull();
  });

  test('MIN_STARS can only raise the bar; 1-3★ stay human-only even if configured lower', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    process.env.REVIEW_AUTO_REPLY_MIN_STARS = '5';
    state.rows = [row({ star_rating: 4 })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0].auto_reply_status).toBe('parked');
    process.env.REVIEW_AUTO_REPLY_MIN_STARS = '1';
    expect(Runner.config().minStars).toBe(4);
    state.rows = [row({ id: 'r3', star_rating: 3 })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating' });
    expect(mockPublish).not.toHaveBeenCalled();
  });

  test('publish calls always require a real Google post (no local-only "posted")', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(mockPublish.mock.calls[0][0].requireGoogle).toBe(true);
  });

  test('already replied on Google / removed / not due / claimed rows are skipped or untouched', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [
      row({ id: 'a', review_reply: 'Owner replied meanwhile' }),
      row({ id: 'b', missing_since: '2026-08-27T14:59:00Z' }),
      row({ id: 'c', auto_reply_due_at: '2099-01-01T00:00:00Z' }),
      row({ id: 'd', auto_reply_claimed_until: '2099-01-01T00:00:00Z' }),
    ];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ claimed: 1, skipped: 1 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'already_replied' });
    expect(state.rows[1].auto_reply_status).toBe('queued');
    expect(state.rows[2].auto_reply_status).toBe('queued');
    expect(state.rows[3].auto_reply_status).toBe('queued');
    expect(mockDraft).not.toHaveBeenCalled();
  });

  test('dismissed reviews are never claimed, and one dismissed while claimed is skipped', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ id: 'd1', dismissed: true })];
    expect(await Runner.processDueAutoReplies()).toMatchObject({ claimed: 0 });
    // Dismissed between claim and processing.
    state.rows = [row({ id: 'd2' })];
    const [claimed] = await Runner.claimDueRows({ limit: 1 });
    state.rows[0].dismissed = true;
    const r = await Runner.processClaimedRow(claimed, { cfg: Runner.config() });
    expect(r).toEqual({ outcome: 'skipped', reason: 'dismissed' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'dismissed' });
    expect(mockPublish).not.toHaveBeenCalled();
  });

  test('claim lost before the Google call (admin skip / dismiss cleared the token) → skipped, never posted', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    const [claimed] = await Runner.claimDueRows({ limit: 1 });
    // Simulate skipAutoReply landing while we draft: token gone, status skipped.
    state.rows[0].auto_reply_claimed_until = null;
    state.rows[0].auto_reply_status = 'skipped';
    const r = await Runner.processClaimedRow(claimed, { cfg: Runner.config() });
    expect(r).toMatchObject({ outcome: 'skipped', reason: 'stale_claim' });
    expect(state.rows[0].review_reply).toBeNull();
  });

  test('manualReplyCloseFields closes pending/posted state only (raw CASE keeps NULL as NULL)', () => {
    const raw = jest.fn((sql) => ({ sql }));
    const f = Runner.manualReplyCloseFields({ raw });
    expect(f.auto_reply_status.sql).toContain("IN ('queued','drafted','parked','failed','posted') THEN 'skipped' ELSE auto_reply_status");
    expect(f.auto_reply_reason.sql).toContain("THEN 'manual_reply' ELSE auto_reply_reason");
    expect(f.auto_reply_claimed_until).toBeNull();
  });

  test('dismissCancelFields cancels pending states only', () => {
    const raw = jest.fn((sql) => ({ sql }));
    const f = Runner.dismissCancelFields({ raw });
    expect(f.auto_reply_claimed_until).toBeNull();
    expect(f.auto_reply_status.sql).toContain("THEN 'skipped'");
    expect(f.auto_reply_reason.sql).toContain("THEN 'dismissed'");
    // codex r70: reconciliation parks are never rewritten by a dismiss.
    expect(f.auto_reply_status.sql).toContain("NOT COALESCE((auto_reply_status = 'parked' AND auto_reply_reason IN ('google_uncertain','persist_failed')), false)");
    const qb = { whereRaw: jest.fn() };
    Runner.whereNoReconcilePark(qb);
    // codex r71: NULL-safe — a NULL auto_reply_status row must still be dismissible.
    expect(qb.whereRaw).toHaveBeenCalledWith("NOT COALESCE((auto_reply_status = 'parked' AND auto_reply_reason IN ('google_uncertain','persist_failed')), false)");
  });

  test('Post now refuses a retracted row and the forced claim never picks one up (codex r75)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ id: 'rt', auto_reply_status: 'retracted', auto_reply_reason: 'removed_on_google', review_reply: null })];
    await expect(Runner.postNow('rt', { type: 'admin' }, { expectedDraft: null })).rejects.toMatchObject({ code: 'stale_claim', status: 409 });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(mockDraft).not.toHaveBeenCalled();
    expect(await Runner.claimDueRows({ limit: 1, force: 'rt' })).toEqual([]);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'retracted', auto_reply_claimed_until: null });
  });

  test('whereNotAutoPosted keeps pipeline-posted replies out of Dismiss; human / IB posts stay dismissible (codex r75)', () => {
    const qb = { whereRaw: jest.fn() };
    Runner.whereNotAutoPosted(qb);
    // codex r77: a reply parked by the reviewer's edit is still live on Google — not dismissible either.
    expect(qb.whereRaw).toHaveBeenCalledWith("NOT ((COALESCE(auto_reply_status, '') = 'parked' AND COALESCE(auto_reply_reason, '') = 'review_edited_after_post') OR (COALESCE(auto_reply_status, '') = 'posted' AND COALESCE(auto_reply_version, '') IN ('human','agent_ops') IS NOT TRUE))");
  });

  test('a review with a publish in flight stays out of every automatic write: the cron claim, Post now, queue expiry, the catch-up enqueue (codex r3 on #8127)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const live = '2099-01-01T00:00:00Z';
    const stale = new Date(Date.now() - 49 * 3600000).toISOString();
    // A person's post is in flight on each row: the publisher cleared the runner's claim before its PUT.
    state.rows = [row({ id: 'due', publish_claimed_until: live }), row({ id: 'old', review_created_at: stale, publish_claimed_until: live })];
    expect(await Runner.processDueAutoReplies()).toMatchObject({ claimed: 0 });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows.find((r) => r.id === 'due')).toMatchObject({ auto_reply_status: 'queued', auto_reply_claimed_until: null });
    expect(state.rows.find((r) => r.id === 'old')).toMatchObject({ auto_reply_status: 'queued', auto_reply_claimed_until: null });
    // Post now gets the publisher's own answer under that claim, before any drafting.
    await expect(Runner.postNow('due', { type: 'admin' })).rejects.toMatchObject({ code: 'lock_busy', status: 409 });
    expect(state.rows.find((r) => r.id === 'due').auto_reply_claimed_until).toBeNull();
    // Once the publish ends (its claim expired), the same rows move again.
    state.rows.forEach((r) => { r.publish_claimed_until = '2000-01-01T00:00:00Z'; });
    expect(await Runner.processDueAutoReplies()).toMatchObject({ claimed: 1 });
    expect(state.rows.find((r) => r.id === 'old')).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'queue_expired' });
    // The catch-up enqueue leaves a never-queued review alone while a post on it is in flight.
    const rollout = new Date(Date.now() - 86400000).toISOString();
    state.rows = [row({ id: 'never', auto_reply_status: null, auto_reply_due_at: null, created_at: new Date(Date.now() - 3500000).toISOString(), review_created_at: new Date(Date.now() - 3600000).toISOString(), publish_claimed_until: live })];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
    expect(state.rows[0].auto_reply_status).toBeNull();
    state.rows[0].publish_claimed_until = null;
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(1);
    expect(state.rows[0].auto_reply_status).toBe('queued');
  });

  test('queued rows older than maxQueueAgeHours leave the lane before a claim instead of auto-posting after a pause (codex r74)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const stale = new Date(Date.now() - 49 * 3600000).toISOString();
    state.rows = [
      row({ id: 'old-q', review_created_at: stale }),
      row({ id: 'old-f', review_created_at: stale, auto_reply_status: 'failed', auto_reply_attempts: 1 }),
      row({ id: 'old-held', review_created_at: stale, auto_reply_claimed_until: '2099-01-01T00:00:00Z' }),
      row({ id: 'old-parked', review_created_at: stale, auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain' }),
      row({ id: 'fresh' }),
    ];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ claimed: 1, posted: 1 });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockPublish.mock.calls[0][0].reviewId).toBe('fresh');
    for (const id of ['old-q', 'old-f']) expect(state.rows.find((r) => r.id === id)).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'queue_expired', auto_reply_due_at: null, auto_reply_claimed_until: null });
    // A live claim and a park are someone else's / a person's: untouched.
    expect(state.rows.find((r) => r.id === 'old-held')).toMatchObject({ auto_reply_status: 'queued', auto_reply_claimed_until: '2099-01-01T00:00:00Z' });
    expect(state.rows.find((r) => r.id === 'old-parked')).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain' });
    // Post now (force) still reaches an expired row — it is an admin action.
    const [forced] = await Runner.claimDueRows({ limit: 1, force: 'old-q' });
    expect(forced?.id).toBe('old-q');
  });

  test('a failed live-reply reconciliation retries instead of closing the row as already_replied (codex r74)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('reconcile_failed', 'Google shows an owner reply but recording it failed: connection reset', { status: 503 }));
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ claimed: 1, retry: 1, skipped: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'reconcile_failed', auto_reply_attempts: 1, auto_reply_claimed_until: null });
  });

  test('batch rows re-stamp their claim just before processing; a lost claim is skipped without drafting (codex r73)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row({ id: 'a' }), row({ id: 'b' })];
    const [ra, rb] = await Runner.claimDueRows({ limit: 2 });
    const stamped = rb.auto_reply_claimed_until;
    // Renewal is token-matched: a foreign token means the claim was lost.
    expect(await Runner.renewClaim({ ...rb, _claimToken: '2000-01-01T00:00:00.000Z' })).toBeNull();
    const renewed = await Runner.renewClaim(rb, new Date(Date.now() + 60000));
    expect(renewed._claimToken).not.toBe(ra._claimToken);
    expect(new Date(state.rows[1].auto_reply_claimed_until).getTime()).toBeGreaterThan(new Date(stamped).getTime());
    // Batch path: row a's draft takes long enough that b's claim is taken by
    // an admin (simulated by re-stamping b with a foreign token).
    state.rows.forEach((r) => { r.auto_reply_claimed_until = null; });
    mockDraft.mockImplementationOnce(async () => { state.rows[1].auto_reply_claimed_until = '2099-01-01T00:00:00.000Z'; return GOOD_DRAFT; });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ claimed: 2, drafted: 1, skipped: 1, errors: 0 });
    expect(mockDraft).toHaveBeenCalledTimes(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'drafted', auto_reply_claimed_until: null });
    // b is untouched: the foreign owner's stamp and state stand.
    expect(state.rows[1]).toMatchObject({ auto_reply_status: 'queued', auto_reply_claimed_until: '2099-01-01T00:00:00.000Z' });
  });

  test('verifier reject → parked, no draft text offered, action bell', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'verifier_reject', rejections: ['forbidden_name', 'url'], mode: 'service_quality', version: 'reply-v1' });
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'verifier_reject' });
    expect(state.rows[0].auto_reply_draft).toBeFalsy();
    expect(state.rows[0].review_reply).toBeNull();
    expect(JSON.parse(state.rows[0].auto_reply_error).rejections).toEqual(['forbidden_name', 'url']);
  });

  test('provider outage → failed with backoff, parks after MAX_ATTEMPTS', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockDraft.mockResolvedValue({ ok: false, reason: 'provider_unavailable', error: 'all_failed', mode: 'service_quality', version: 'reply-v1' });
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 1, auto_reply_claimed_until: null });
    expect(new Date(state.rows[0].auto_reply_due_at).getTime()).toBeGreaterThan(Date.now());
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    state.rows[0].auto_reply_attempts = Runner.MAX_ATTEMPTS - 1;
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'provider_down' });
  });

  test('provider outage never posts a template, even for a 4-5★ review (2026-09-24: safe-copy last rung removed)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockDraft.mockResolvedValue({ ok: false, reason: 'provider_unavailable', error: 'all_failed', mode: 'service_quality', version: 'reply-v1', rejections: [] });
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'provider_unavailable', auto_reply_attempts: 1 });
    expect(mockPublish).not.toHaveBeenCalled();
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    state.rows[0].auto_reply_attempts = Runner.MAX_ATTEMPTS - 1;
    await Runner.processDueAutoReplies();
    // Every retry exhausted: parks as provider_down — a template reply is
    // worse than a parked row (owner ruling 2026-09-24).
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'provider_down' });
  });

  test('Google failure → retries on the 10/30/60/180/360/720 min ladder (draft kept) for about a day, then parks with a bell', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockPublish.mockRejectedValue(googleFailure(404));
    state.rows = [row()];
    const ladder = [10, 30, 60, 180, 360, 720];
    for (let n = 1; n <= ladder.length; n++) {
      state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
      const before = Date.now();
      await Runner.processDueAutoReplies();
      const dueMs = new Date(state.rows[0].auto_reply_due_at).getTime();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: n, auto_reply_draft: GOOD_DRAFT.text });
      expect(dueMs).toBeGreaterThanOrEqual(before + ladder[n - 1] * 60000);
      expect(dueMs).toBeLessThanOrEqual(Date.now() + ladder[n - 1] * 60000);
    }
    expect(mockNotify).not.toHaveBeenCalled();
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_failed', auto_reply_attempts: ladder.length + 1 });
    expect(state.rows[0].review_reply.startsWith('[DRAFT]')).toBe(true);
    expect(mockNotify.mock.calls.at(-1)[3].metadata.needsAction).toBe(true);
  });

  test('a retry due in the last hour of the queue-age window parks now with a bell: the cron must claim it inside the window', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockPublish.mockRejectedValue(googleFailure(404));
    // 48 h window by default. Created 47 h ago: the 10 min retry falls due 50 min before the window closes.
    state.rows = [row({ review_created_at: new Date(Date.now() - 47 * 3600000).toISOString() })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_failed', auto_reply_attempts: 1 });
    expect(mockNotify.mock.calls.at(-1)[3].metadata.needsAction).toBe(true);
    // Created 46.5 h ago: the retry falls due 80 min before the window closes, so it stays a retry.
    mockNotify.mockClear();
    state.rows = [row({ review_created_at: new Date(Date.now() - 46.5 * 3600000).toISOString() })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1 });
    // Only the 6 h bell: nothing parked.
    expect(mockNotify.mock.calls.map((c) => c[3].dedupeKey)).toEqual(['review-auto-reply:rev-1:no_reply_6h']);
    // The shortest window (1 h) keeps a quarter of it as the margin, not the full hour: a fresh review still retries.
    process.env.REVIEW_AUTO_REPLY_MAX_AGE_HOURS = '1';
    try {
      state.rows = [row({ review_created_at: new Date(Date.now() - 60000).toISOString() })];
      await Runner.processDueAutoReplies();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 1 });
      // Created 40 min ago: the 10 min retry falls due 10 min before the window closes, inside its last 15 min.
      state.rows = [row({ review_created_at: new Date(Date.now() - 40 * 60000).toISOString() })];
      await Runner.processDueAutoReplies();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_failed', auto_reply_attempts: 1 });
    } finally {
      delete process.env.REVIEW_AUTO_REPLY_MAX_AGE_HOURS;
    }
  });

  test('a Google refusal that may still turn into a yes takes the long ladder; a permanent one keeps the 10/20 min retry and parks on attempt 3', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const dueInMin = () => (new Date(state.rows[0].auto_reply_due_at).getTime() - Date.now()) / 60000;
    // Attempt 4 is the 180 min step: a timeout, a 429 and a 5xx get it.
    for (const cause of [[undefined, { timedOut: true }], [429], [503]]) {
      mockPublish.mockRejectedValue(googleFailure(...cause));
      state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 3, auto_reply_due_at: '2026-08-27T14:00:00Z' })];
      await Runner.processDueAutoReplies();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 4 });
      expect(dueInMin()).toBeGreaterThan(179);
    }
    // 403 (and 400, no status at all): the 10 then 20 min backoff, then a park with the bell.
    for (const status of [403, 400, undefined]) {
      mockNotify.mockClear();
      mockPublish.mockRejectedValue(googleFailure(status));
      state.rows = [row()];
      await Runner.processDueAutoReplies();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 1 });
      expect(dueInMin()).toBeLessThanOrEqual(10);
      state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
      await Runner.processDueAutoReplies();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 2 });
      expect(dueInMin()).toBeGreaterThan(19);
      state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
      await Runner.processDueAutoReplies();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_failed', auto_reply_attempts: 3 });
      expect(mockNotify.mock.calls.at(-1)[3].metadata.needsAction).toBe(true);
    }
  });

  test('a failed read of Google\'s review list while matching the review takes the long ladder, and its last park is no_gbp_resource, which the sync re-queues', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const lookupFailure = () => Object.assign(googleFailure(503), { identityLookup: true });
    mockPublish.mockRejectedValue(lookupFailure());
    state.rows = [row({ gbp_review_name: null, auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 3, auto_reply_due_at: '2026-08-27T14:00:00Z' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 4 });
    expect((new Date(state.rows[0].auto_reply_due_at).getTime() - Date.now()) / 60000).toBeGreaterThan(179);
    state.rows[0].auto_reply_attempts = 6;
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    mockNotify.mockClear();
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'no_gbp_resource', auto_reply_attempts: 7 });
    expect(mockNotify.mock.calls.at(-1)[3].metadata.needsAction).toBe(true);
    expect(Runner.requeueFieldsOnIdentity(state.rows[0], { gbp_review_name: 'accounts/1/locations/2/reviews/9' }))
      .toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'identity_attached', auto_reply_attempts: 0 });
  });

  test('lock contention shares the retry ceiling and parks after MAX_ATTEMPTS', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValue(new ReviewReplyError('lock_busy', 'busy', { status: 409 }));
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'lock_busy', auto_reply_attempts: 1 });
    expect(new Date(state.rows[0].auto_reply_due_at).getTime() - Date.now()).toBeGreaterThan(9 * 60000);
    expect(new Date(state.rows[0].auto_reply_due_at).getTime() - Date.now()).toBeLessThanOrEqual(10 * 60000);
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    state.rows[0].auto_reply_attempts = 1;
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 2 });
    expect(new Date(state.rows[0].auto_reply_due_at).getTime() - Date.now()).toBeGreaterThan(19 * 60000);
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'lock_busy' });
    expect(mockNotify.mock.calls.at(-1)[3].metadata.needsAction).toBe(true);
  });

  test('a publish retry reuses the stored verified draft instead of calling the model again', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const fp = Runner.reviewFingerprint(row());
    state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1, auto_reply_draft: GOOD_DRAFT.text, auto_reply_version: 'reply-v1', auto_reply_mode: 'service_quality', auto_reply_grounding: { fingerprint: fp, accountFingerprint: 'fp:none' } })];
    await Runner.processDueAutoReplies();
    expect(mockDraft).not.toHaveBeenCalled();
    expect(mockPublish.mock.calls[0][0].text).toBe(GOOD_DRAFT.text);
    expect(state.rows[0].auto_reply_status).toBe('posted');
    // A stale prompt version goes back to the model.
    state.rows = [row({ id: 'v0', auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1, auto_reply_draft: 'old', auto_reply_version: 'reply-v0', auto_reply_grounding: { fingerprint: fp, accountFingerprint: 'fp:none' } })];
    await Runner.processDueAutoReplies();
    expect(mockDraft).toHaveBeenCalledTimes(1);
    // So does a draft written for different review text (reviewer edited it).
    state.rows = [row({ id: 'ed', review_text: 'Edited: actually not great', auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1, auto_reply_draft: GOOD_DRAFT.text, auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: fp, accountFingerprint: 'fp:none' } })];
    await Runner.processDueAutoReplies();
    expect(mockDraft).toHaveBeenCalledTimes(2);
  });

  test('a provider outage after a Google failure does not erase the stored draft', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockDraft.mockResolvedValue({ ok: false, reason: 'provider_unavailable', error: 'down', mode: 'service_quality', version: 'reply-v1' });
    state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'provider_unavailable', auto_reply_attempts: Runner.MAX_ATTEMPTS - 1, auto_reply_draft: 'kept', auto_reply_version: 'reply-v1' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'provider_down', auto_reply_draft: 'kept' });
  });

  test('PERSIST_FAILED (Google accepted, local write failed) parks for reconciliation and never republishes', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('persist_failed', 'live but unrecorded', { status: 500 }));
    state.rows = [row()];
    const stats = await Runner.processDueAutoReplies();
    expect(stats.parked).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'persist_failed', auto_reply_draft: GOOD_DRAFT.text });
    expect(mockNotify.mock.calls.at(-1)[3].metadata).toMatchObject({ reason: 'persist_failed', needsAction: true });
    expect(mockNotify.mock.calls.at(-1)[3].link).toBe('/admin/reviews?responded=all&review=rev-1');
    // Parked rows are not re-claimed.
    await Runner.processDueAutoReplies();
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  test('a draft write that loses the race to a human reply sends no bell and reports skipped', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row()];
    mockDraft.mockImplementationOnce(async () => { state.rows[0].review_reply = 'Human replied while drafting'; return GOOD_DRAFT; });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ skipped: 1, drafted: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'changed_during_draft', review_reply: 'Human replied while drafting' });
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('narrowing REVIEW_AUTO_REPLY_LOCATIONS stops already-queued rows at claim and at processing', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    process.env.REVIEW_AUTO_REPLY_LOCATIONS = 'sarasota';
    state.rows = [row({ id: 'v', location_id: 'venice' }), row({ id: 's', location_id: 'sarasota' })];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ claimed: 1, posted: 1 });
    expect(state.rows[0].auto_reply_status).toBe('queued');
    expect(state.raws[0]).toContain('lower(location_id) = ANY(?)');
    // Processing-time belt: a claimed row whose location was removed parks.
    delete process.env.REVIEW_AUTO_REPLY_LOCATIONS;
    state.rows = [row({ id: 'v2', location_id: 'venice' })];
    const [claimed] = await Runner.claimDueRows({ limit: 1 });
    process.env.REVIEW_AUTO_REPLY_LOCATIONS = 'sarasota';
    const r = await Runner.processClaimedRow(claimed, { cfg: Runner.config() });
    expect(r).toEqual({ outcome: 'parked', reason: 'location_disabled' });
  });

  test('an unhandled runner exception parks with a bell after MAX_ATTEMPTS', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockGbp.isLocationConfigured.mockRejectedValue(new Error('boom'));
    state.rows = [row({ auto_reply_attempts: Runner.MAX_ATTEMPTS - 1 })];
    const stats = await Runner.processDueAutoReplies();
    expect(stats.errors).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'runner_error', auto_reply_attempts: Runner.MAX_ATTEMPTS });
    expect(mockNotify.mock.calls.at(-1)[3].metadata).toMatchObject({ reason: 'runner_error', needsAction: true });
    mockGbp.isLocationConfigured.mockResolvedValue(true);
  });

  test('shadow: a draft written for a review that was edited meanwhile is not saved — the row is re-queued', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row()];
    mockDraft.mockImplementationOnce(async () => { state.rows[0].star_rating = 2; return GOOD_DRAFT; });
    const stats = await Runner.processDueAutoReplies();
    expect(stats.drafted).toBe(0);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed', auto_reply_claimed_until: null });
    expect(state.rows[0].review_reply).toBeNull();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('a review edited while drafting (rating/text changed) is re-queued for a fresh draft, never posted stale', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    mockDraft.mockImplementationOnce(async () => { state.rows[0].star_rating = 2; return GOOD_DRAFT; });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ retry: 1, posted: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed', auto_reply_claimed_until: null });
    expect(state.rows[0].review_reply).toBeNull();
    // Next tick sees the 2★ and leaves it alone (NULL state, no draft — owner ruling 2026-08-29).
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating' });
    expect(state.rows[0].auto_reply_draft).toBeFalsy();
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  test('a failed publish persists the grounding snapshot so the retry can reuse the draft', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('google_failed', 'GBP 500', { status: 502 }));
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(JSON.parse(state.rows[0].auto_reply_grounding).fingerprint).toBe(Runner.reviewFingerprint(row()));
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    state.rows[0].auto_reply_grounding = JSON.parse(state.rows[0].auto_reply_grounding);
    await Runner.processDueAutoReplies();
    expect(mockDraft).toHaveBeenCalledTimes(1);
    expect(state.rows[0].auto_reply_status).toBe('posted');
  });

  test('NO_RESOURCE (Places-first row) retries on a long backoff and the sync re-queues it when identity lands', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('no_gbp_resource', 'no match', { status: 502 }));
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'no_gbp_resource', auto_reply_attempts: 1 });
    expect(new Date(state.rows[0].auto_reply_due_at).getTime() - Date.now()).toBeGreaterThan(50 * 60000);
    const parked = { auto_reply_status: 'parked', auto_reply_reason: 'no_gbp_resource', gbp_review_name: null, dismissed: false };
    expect(Runner.requeueFieldsOnIdentity(parked, { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null })).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'identity_attached', auto_reply_attempts: 0 });
    expect(Runner.requeueFieldsOnIdentity(parked, { gbp_review_name: 'x', owner_reply: 'Owner replied' })).toEqual({});
    expect(Runner.requeueFieldsOnIdentity({ ...parked, auto_reply_reason: 'low_rating' }, { gbp_review_name: 'x', owner_reply: null })).toEqual({});
  });

  test('postNow on a saved draft after someone already replied closes the draft state', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('already_replied', 'owner replied on Google', { status: 409 }));
    state.rows = [row({ auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: GOOD_DRAFT.text, auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:none' }, review_reply: `[DRAFT] ${GOOD_DRAFT.text}` })];
    await expect(Runner.postNow('rev-1', { type: 'admin' })).rejects.toMatchObject({ code: 'already_replied' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'already_replied', auto_reply_claimed_until: null });
  });

  test('verifier reject after an admin skip: lost claim → no bell, not reported parked', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    mockDraft.mockImplementationOnce(async () => {
      state.rows[0].auto_reply_claimed_until = null; state.rows[0].auto_reply_status = 'skipped';
      return { ok: false, reason: 'verifier_reject', rejections: ['url'], mode: 'service_quality', version: 'reply-v1' };
    });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ parked: 0, skipped: 1 });
    expect(state.rows[0].auto_reply_status).toBe('skipped');
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('syncReplyFields: owner reply on Google replaces a local draft and closes auto state; live claim defers; empty feed keeps a draft', () => {
    const now = new Date('2026-08-27T15:00:00Z');
    const drafted = { review_reply: '[DRAFT] hi', auto_reply_status: 'drafted', publish_claimed_until: null };
    expect(Runner.syncReplyFields(drafted, { owner_reply: 'Owner replied in Google', owner_reply_updated_at: '2026-08-27T14:00:00Z' }, { now }))
      .toEqual({ review_reply: 'Owner replied in Google', reply_updated_at: '2026-08-27T14:00:00Z', auto_reply_status: 'skipped', auto_reply_reason: 'owner_replied_on_google', auto_reply_claimed_until: null });
    expect(Runner.syncReplyFields(drafted, { owner_reply: null }, { now })).toEqual({});
    expect(Runner.syncReplyFields({ review_reply: 'live', publish_claimed_until: '2099-01-01T00:00:00Z' }, { owner_reply: null }, { now })).toEqual({});
    expect(Runner.syncReplyFields({ review_reply: 'old', auto_reply_status: 'skipped', publish_claimed_until: null }, { owner_reply: null }, { now })).toEqual({ review_reply: null, reply_updated_at: null });
    expect(Runner.syncReplyFields({ review_reply: 'old', auto_reply_status: 'skipped', publish_claimed_until: null }, { owner_reply: 'edited' }, { now, fnNow: 'NOW()' })).toEqual({ review_reply: 'edited', reply_updated_at: 'NOW()' });
  });

  test('a human draft saved while the model was drafting aborts the publish and parks human_draft', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    mockDraft.mockImplementationOnce(async () => { state.rows[0].review_reply = '[DRAFT] Agent Ops template'; return GOOD_DRAFT; });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ parked: 1, posted: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] Agent Ops template' });
  });

  test('a reviewer display-name change while drafting invalidates the draft (fingerprint + guard)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    mockDraft.mockImplementationOnce(async () => { state.rows[0].reviewer_name = 'D. Whitfield'; return GOOD_DRAFT; });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ retry: 1, posted: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed' });
    expect(Runner.reviewFingerprint(row())).not.toBe(Runner.reviewFingerprint(row({ reviewer_name: 'D. Whitfield' })));
  });

  test('gbp_not_configured retries on the identity backoff, parks after the ceiling, and the GBP sync revives it', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockGbp.isLocationConfigured.mockResolvedValueOnce(false);
    state.rows = [row({ location_id: 'venice' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'gbp_not_configured', auto_reply_attempts: 1 });
    mockGbp.isLocationConfigured.mockResolvedValueOnce(false);
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    state.rows[0].auto_reply_attempts = Runner.MAX_ATTEMPTS - 1;
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'gbp_not_configured' });
    expect(Runner.requeueFieldsOnIdentity(state.rows[0], { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null }))
      .toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'gbp_connected', auto_reply_attempts: 0 });
  });

  test('GBP access is required only to publish: shadow drafts happen at a Places-fallback location, under-4★ is skipped; the retry keeps the draft (codex r26)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    mockGbp.isLocationConfigured.mockResolvedValue(false);
    state.rows = [row({ id: 's', location_id: 'venice' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: GOOD_DRAFT.text });
    state.rows = [row({ id: 'low', location_id: 'venice', star_rating: 2 })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating' });
    expect(state.rows[0].auto_reply_draft).toBeFalsy();
    // auto mode: the draft is produced, then the missing credentials retry with the draft kept for reuse.
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ id: 'a', location_id: 'venice' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'gbp_not_configured', auto_reply_attempts: 1, auto_reply_draft: GOOD_DRAFT.text });
    expect(state.rows[0].auto_reply_grounding).toBeTruthy();
    // codex r27: the terminal park puts the draft in the "[DRAFT]" slot so the
    // Reviews page offers Use Draft (+ draftToken) when a person takes over.
    state.rows[0].auto_reply_due_at = '2026-08-27T14:00:00Z';
    state.rows[0].auto_reply_attempts = Runner.MAX_ATTEMPTS - 1;
    mockNotify.mockClear();
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'gbp_not_configured', auto_reply_attempts: Runner.MAX_ATTEMPTS, review_reply: '[DRAFT] ' + GOOD_DRAFT.text });
    // codex r45: the terminal credential park rings the action bell.
    expect(mockNotify.mock.calls.at(-1)[3].metadata).toMatchObject({ reason: 'gbp_not_configured', needsAction: true });
    mockGbp.isLocationConfigured.mockResolvedValue(true);
  });

  test('syncReplyFields on a reconciliation park: Google showing the pipeline\'s own draft closes it as POSTED (pipeline-owned); a different reply is the owner\'s', () => {
    const now = new Date('2026-08-27T15:00:00Z');
    const draft = 'Hi Dana, glad Marcus got the ants. Thanks for having us.';
    for (const reason of ['google_uncertain', 'persist_failed']) {
      const parked = { review_reply: '[DRAFT] ' + draft, auto_reply_status: 'parked', auto_reply_reason: reason, auto_reply_draft: draft, auto_reply_published_at: null, publish_claimed_until: null };
      expect(Runner.syncReplyFields(parked, { owner_reply: draft, owner_reply_updated_at: '2026-08-27T14:30:00Z' }, { now }))
        .toEqual({ review_reply: draft, reply_updated_at: '2026-08-27T14:30:00Z', auto_reply_status: 'posted', auto_reply_reason: null, auto_reply_published_at: '2026-08-27T14:30:00Z', auto_reply_error: null, auto_reply_claimed_until: null });
      expect(Runner.syncReplyFields(parked, { owner_reply: 'Something the owner wrote' }, { now }))
        .toMatchObject({ review_reply: 'Something the owner wrote', auto_reply_status: 'skipped', auto_reply_reason: 'owner_replied_on_google' });
    }
    // codex r44: a landed write whose grounding snapshot no longer matches the
    // row (re-attributed / edited before this sync) parks for a person.
    const moved = { review_reply: '[DRAFT] ' + draft, auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: draft, auto_reply_published_at: null, publish_claimed_until: null, star_rating: 5, review_text: 'Great', reviewer_name: 'Dana W.', customer_id: 'c2', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint({ star_rating: 5, review_text: 'Great', reviewer_name: 'Dana W.', customer_id: 'c1' }), accountFingerprint: 'fp:x' } };
    expect(Runner.syncReplyFields(moved, { owner_reply: draft, owner_reply_updated_at: '2026-08-27T14:30:00Z' }, { now }))
      .toMatchObject({ review_reply: draft, auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', auto_reply_published_at: '2026-08-27T14:30:00Z' });
    // Other parks (low_rating etc.) with the same text on Google are NOT ours.
    expect(Runner.syncReplyFields({ review_reply: '[DRAFT] ' + draft, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: draft, publish_claimed_until: null }, { owner_reply: draft }, { now }))
      .toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'owner_replied_on_google' });
  });

  test('syncReplyFields keeps a review_edited_after_post park while Google still shows OUR reply; an owner edit hands it over (codex r28)', () => {
    const now = new Date('2026-08-27T15:00:00Z');
    const parked = { review_reply: 'Our auto reply', auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', auto_reply_draft: 'Our auto reply', publish_claimed_until: null };
    expect(Runner.syncReplyFields(parked, { owner_reply: 'Our auto reply' }, { now })).toEqual({ review_reply: 'Our auto reply', reply_updated_at: now.toISOString() });
    expect(Runner.syncReplyFields(parked, { owner_reply: 'Owner rewrote it' }, { now })).toMatchObject({ review_reply: 'Owner rewrote it', auto_reply_status: 'skipped', auto_reply_reason: 'edited_on_google' });
    expect(Runner.syncReplyFields(parked, { owner_reply: null }, { now })).toMatchObject({ review_reply: null, auto_reply_status: 'retracted', auto_reply_reason: 'removed_on_google' });
  });

  test('an authoritative snapshot with NO owner reply resolves a google_uncertain park into the retry lane (codex r41); persist_failed stays parked', () => {
    const now = new Date('2026-08-27T15:00:00Z');
    const uncertain = { review_reply: null, auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: 'Hi Dana, thanks.', publish_claimed_until: null };
    expect(Runner.syncReplyFields(uncertain, { owner_reply: null }, { now })).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'google_uncertain_cleared', auto_reply_due_at: now.toISOString(), auto_reply_claimed_until: null });
    // codex r75: a MANUAL attempt (editor / IB) never re-enters the automatic
    // lane — its exact text comes back as a human [DRAFT] for a person.
    for (const version of ['human', 'agent_ops']) {
      expect(Runner.syncReplyFields({ ...uncertain, auto_reply_version: version }, { owner_reply: null }, { now }))
        .toEqual({ review_reply: '[DRAFT] Hi Dana, thanks.', reply_updated_at: null, auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain_cleared', auto_reply_draft: null, auto_reply_due_at: null, auto_reply_claimed_until: null });
    }
    expect(Runner.syncReplyFields({ ...uncertain, auto_reply_version: 'human', auto_reply_draft: null }, { owner_reply: null }, { now }))
      .toMatchObject({ review_reply: null, auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain_cleared' });
    const persistFailed = { ...uncertain, auto_reply_reason: 'persist_failed' };
    expect(Runner.syncReplyFields(persistFailed, { owner_reply: null }, { now })).toEqual({ review_reply: null, reply_updated_at: null });
  });

  test('validatePromotionAccountFacts parks a landed uncertain write whose account facts moved (codex r45)', async () => {
    const existing = { auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', customer_id: 'c1', auto_reply_grounding: JSON.stringify({ accountFingerprint: 'fp:Venice|new' }) };
    const promote = { review_reply: 'x', auto_reply_status: 'posted', auto_reply_reason: null };
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    expect(await Runner.validatePromotionAccountFacts(existing, promote)).toEqual(promote);
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    expect(await Runner.validatePromotionAccountFacts(existing, promote)).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post' });
    mockAccountFacts.mockRejectedValueOnce(new Error('db down'));
    expect(await Runner.validatePromotionAccountFacts(existing, promote)).toMatchObject({ auto_reply_status: 'parked' });
    // Not a promotion / not a reconciliation park → untouched.
    expect(await Runner.validatePromotionAccountFacts({ ...existing, auto_reply_reason: 'low_rating' }, promote)).toEqual(promote);
    expect(await Runner.validatePromotionAccountFacts(existing, { review_reply: 'x' })).toEqual({ review_reply: 'x' });
  });

  test('notifyReviewEditedAfterPost treats a null notifyAdmin result as failure, retries, stamps the row, and the cron sweep re-rings it (codex r46)', async () => {
    mockNotify.mockReset().mockResolvedValue(null);
    state.rows = [row({ id: 'nb', auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', review_reply: 'Our reply', auto_reply_error: null })];
    expect(await Runner.notifyReviewEditedAfterPost(state.rows[0], { location_id: 'sarasota', star_rating: 5, cause: 'edit' })).toBe(false);
    expect(mockNotify).toHaveBeenCalledTimes(3);
    expect(state.rows[0].auto_reply_error).toMatch(/^bell_failed:review_edited_after_post:edit/);
    // Sweep: the insert works again → bell rings, stamp cleared.
    mockNotify.mockReset().mockResolvedValue({ id: 'n1' });
    expect(await Runner.retryFailedEditedBells()).toBe(1);
    expect(state.rows[0].auto_reply_error).toBeNull();
    expect(mockNotify.mock.calls.at(-1)[3].metadata).toMatchObject({ reason: 'review_edited_after_post', cause: 'edit', needsAction: true });
    mockNotify.mockReset().mockResolvedValue({});
  });

  test('bell() treats a null notifyAdmin result as failure: retries, stamps the row (keeping the existing error text), and the sweep re-rings + clears (codex r48)', async () => {
    mockNotify.mockReset().mockResolvedValue(null);
    state.rows = [row({ id: 'bf', auto_reply_status: 'parked', auto_reply_reason: 'provider_down', auto_reply_error: 'all providers down' })];
    expect(await Runner.notifyReviewEditedAfterPost({ id: 'nope' }, { location_id: 'sarasota', star_rating: 5 })).toBe(false); // (unrelated row: no crash on absent row)
    mockNotify.mockClear();
    const ok = await (async () => { const r = state.rows[0]; return Runner.processDueAutoReplies && (await require('../services/review-reply/runner').retryFailedEditedBells(), true) && r; })();
    expect(ok).toBeTruthy();
    // Direct: a terminal-park bell that fails is stamped without losing the provider error.
    mockNotify.mockReset().mockResolvedValue(null);
    await Runner.__bellForTest(state.rows[0], { title: 'Review reply needs you', body: 'x', reason: 'provider_down', action: true });
    expect(mockNotify).toHaveBeenCalledTimes(3);
    expect(state.rows[0].auto_reply_error).toBe('all providers down || bell_failed:provider_down:1');
    // Sweep: notifier healthy → re-rung with needsAction, stamp stripped, original error kept.
    mockNotify.mockReset().mockResolvedValue({ id: 'n1' });
    expect(await Runner.retryFailedEditedBells()).toBe(1);
    expect(state.rows[0].auto_reply_error).toBe('all providers down');
    expect(mockNotify.mock.calls.at(-1)[3].metadata).toMatchObject({ reason: 'provider_down', needsAction: true });
    mockNotify.mockReset().mockResolvedValue({});
  });

  test('a reply that Google accepted but the publisher parked (edited during the PUT) reports parked and rings no "posted" bell (codex r57)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockPublish.mockImplementationOnce(async ({ reviewId }) => { const r = state.rows.find((x) => x.id === reviewId); Object.assign(r, { review_reply: 'Live', auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', auto_reply_claimed_until: null }); return { googlePosted: true, reviewId, editedDuringPut: true }; });
    state.rows = [row({ id: 'ep' })];
    mockNotify.mockClear();
    const stats = await Runner.processDueAutoReplies();
    expect(stats.parked).toBe(1);
    expect(stats.posted).toBe(0);
    expect(mockNotify.mock.calls.some((c) => c[1] === 'Auto-replied to a review')).toBe(false);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post' });
  });

  test('a delayed click auto-link does not invalidate a stored review-only draft; a manual confirmation does (codex r57)', () => {
    const base = row({ customer_id: null, link_source: null });
    const fp = Runner.reviewFingerprint(base);
    expect(Runner.reviewFingerprint({ ...base, customer_id: 'c1', link_source: 'click_auto' })).toBe(fp);
    expect(Runner.reviewFingerprint({ ...base, customer_id: 'c1', link_source: 'manual' })).not.toBe(fp);
    // reviewEditFields sees the confirmation as an identity change too.
    const posted = row({ customer_id: 'c1', link_source: 'click_auto', auto_reply_status: 'posted', review_reply: 'Live' });
    expect(Runner.reviewEditFields(posted, { star_rating: posted.star_rating, review_text: posted.review_text, reviewer_name: posted.reviewer_name, customer_id: 'c1', link_source: 'manual' })).toEqual({ auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post' });
  });

  test('a live review mismatch is bounded: after the ceiling the row parks review_changed_stale_sync with a bell (codex r56)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockImplementation(async () => { throw new ReviewReplyError('review_changed', 'The review changed on Google since it was synced — reply not posted.', { status: 409 }); });
    state.rows = [row({ id: 'rc', auto_reply_attempts: 0 })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed', auto_reply_attempts: 1 });
    state.rows = [row({ id: 'rc2', auto_reply_attempts: Runner.MAX_ATTEMPTS - 1 })];
    mockNotify.mockClear();
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'review_changed_stale_sync', auto_reply_attempts: Runner.MAX_ATTEMPTS });
    expect(mockNotify.mock.calls.at(-1)[3].metadata).toMatchObject({ reason: 'review_changed_stale_sync', needsAction: true });
    mockPublish.mockReset();
  });

  test('the failed-bell sweep runs even when the gate is off (codex r53)', async () => {
    delete process.env.GATE_REVIEW_AUTO_REPLY;
    mockNotify.mockReset().mockResolvedValue({ id: 'n1' });
    state.rows = [row({ id: 'off', auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', review_reply: 'Our reply', auto_reply_error: 'bell_failed:review_edited_after_post:edit' })];
    const stats = await Runner.processDueAutoReplies();
    expect(stats.mode).toBe('off');
    expect(stats.bellsRetried).toBe(1);
    expect(stats.claimed).toBe(0);
    expect(state.rows[0].auto_reply_error).toBeNull();
    mockNotify.mockReset().mockResolvedValue({});
  });

  test('Use Draft on an Agent Ops draft: verbatim text is verified, a failing verdict refuses, edited text is the admin\'s own (codex r58)', async () => {
    const agentText = 'I am sorry to hear that. Regards, Waves';
    const fresh = row({ id: 'aou', review_reply: '[DRAFT] ' + agentText, ...Runner.agentDraftSavedFields(agentText) });
    mockVerify.mockReturnValueOnce('first_person_singular');
    expect(await Runner.pipelineDraftGuard(agentText, { draftToken: Runner.reviewFingerprint(fresh) })(fresh)).toMatch(/does not pass the public-reply checks \(first_person_singular\)/);
    mockVerify.mockReturnValueOnce(null);
    expect(await Runner.pipelineDraftGuard(agentText, { draftToken: Runner.reviewFingerprint(fresh) })(fresh)).toBeNull();
    expect(await Runner.pipelineDraftGuard('Hi Dana, edited by the admin.', { draftToken: Runner.reviewFingerprint(fresh) })(fresh)).toBeNull();
  });

  test('an Agent Ops draft is machine-authored: Post now re-verifies it, a failing verdict surfaces a canonical replacement (codex r46)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const agentText = 'I am sorry to hear that. Regards, Waves';
    const fields = Runner.agentDraftSavedFields(agentText);
    expect(fields).toMatchObject({ auto_reply_draft: agentText, auto_reply_status: 'parked', auto_reply_reason: 'agent_ops_draft', auto_reply_version: 'agent_ops', auto_reply_grounding: null });
    state.rows = [row({ id: 'ao', review_reply: '[DRAFT] ' + agentText, ...fields })];
    mockVerify.mockReturnValueOnce('first_person_singular');
    const r = await Runner.postNow('ao', { type: 'admin' }, { expectedDraft: agentText });
    expect(mockVerify).toHaveBeenCalledWith(agentText, expect.anything(), expect.anything());
    expect(r).toMatchObject({ outcome: 'parked', reason: 'draft_replaced', drafted: true });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0].auto_reply_draft).toBe(GOOD_DRAFT.text);
    // A conforming agent draft passes the verifier and posts (as the admin).
    const okText = 'Hi Dana, thanks for the note. The Waves team';
    state.rows = [row({ id: 'ao2', review_reply: '[DRAFT] ' + okText, ...Runner.agentDraftSavedFields(okText) })];
    const r2 = await Runner.postNow('ao2', { type: 'admin' }, { expectedDraft: okText });
    expect(r2.outcome).toBe('posted');
    expect(mockPublish.mock.calls[0][0].text).toBe(okText);
  });

  test('syncReplyFields on a POSTED row: an owner edit in Google closes auto state; a deletion marks it retracted', () => {
    const now = new Date('2026-08-27T15:00:00Z');
    const posted = { review_reply: 'Our auto reply', auto_reply_status: 'posted', publish_claimed_until: null };
    expect(Runner.syncReplyFields(posted, { owner_reply: 'Our auto reply' }, { now })).toEqual({ review_reply: 'Our auto reply', reply_updated_at: now.toISOString() });
    expect(Runner.syncReplyFields(posted, { owner_reply: 'Owner rewrote it' }, { now })).toMatchObject({ review_reply: 'Owner rewrote it', auto_reply_status: 'skipped', auto_reply_reason: 'edited_on_google' });
    expect(Runner.syncReplyFields(posted, { owner_reply: null }, { now })).toEqual({ review_reply: null, reply_updated_at: null, auto_reply_status: 'retracted', auto_reply_reason: 'removed_on_google' });
  });

  test('a customer re-attribution while drafting invalidates the draft (account facts derive from it)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ customer_id: 'cust-a' })];
    mockDraft.mockImplementationOnce(async () => { state.rows[0].customer_id = 'cust-b'; return GOOD_DRAFT; });
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ retry: 1, posted: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed' });
    expect(Runner.reviewFingerprint(row({ customer_id: 'cust-a' }))).not.toBe(Runner.reviewFingerprint(row({ customer_id: 'cust-b' })));
  });

  test('an account-fact change (city corrected) while drafting or before a retry invalidates the draft', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ customer_id: 'cust-a' })];
    mockAccountFacts.mockResolvedValueOnce({ city: 'Venice', tenure: 'new' }); // at draft time (via snapshot)
    mockAccountFacts.mockResolvedValueOnce({ city: 'Sarasota', tenure: 'new' }); // at the pre-PUT guard
    // The grounding mock has account null; make the snapshot carry the draft-time fingerprint.
    const { buildReplyGrounding } = require('../services/review-reply/grounding');
    buildReplyGrounding.mockImplementationOnce(async (r) => ({ version: 'grounding-v1', reviewId: r.id, reviewerName: r.reviewer_name, customerId: r.customer_id, review: { rating: r.star_rating, text: r.review_text || '' }, account: await mockAccountFacts(r.customer_id), provenance: {} }));
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ retry: 1, posted: 0 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed' });
    // Reuse on retry also requires the account fingerprint to match.
    state.rows = [row({ customer_id: 'cust-a', auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1, auto_reply_draft: GOOD_DRAFT.text, auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row({ customer_id: 'cust-a' })), accountFingerprint: 'fp:Venice|new' } })];
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    await Runner.processDueAutoReplies();
    expect(mockDraft).toHaveBeenCalledTimes(2); // 1 = the original draft, 2 = redraft (stale account facts)
  });

  test('applySyncReplyFields is conditioned on the publish claim at WRITE time (claim acquired after the sync read)', async () => {
    // Snapshot said "no claim", but a publisher claimed + persisted before the write.
    state.rows = [row({ review_reply: 'Just posted by the publisher', publish_claimed_until: '2099-01-01T00:00:00Z', auto_reply_status: 'posted' })];
    const n = await Runner.applySyncReplyFields('rev-1', { review_reply: null, reply_updated_at: null });
    expect(n).toBe(0);
    expect(state.rows[0].review_reply).toBe('Just posted by the publisher');
    state.rows[0].publish_claimed_until = null;
    expect(await Runner.applySyncReplyFields('rev-1', { review_reply: 'from feed', reply_updated_at: 'x' })).toBe(1);
    expect(state.rows[0].review_reply).toBe('from feed');
    expect(await Runner.applySyncReplyFields('rev-1', {})).toBe(0);
    // Compare-and-set: a draft saved after the snapshot is never cleared by a stale empty-feed write.
    state.rows[0].review_reply = '[DRAFT] saved after the sync read';
    expect(await Runner.applySyncReplyFields('rev-1', { review_reply: null, reply_updated_at: null }, { expectedReply: 'from feed' })).toBe(0);
    expect(state.rows[0].review_reply).toBe('[DRAFT] saved after the sync read');
    state.rows[0].review_reply = null;
    expect(await Runner.applySyncReplyFields('rev-1', { review_reply: 'owner', reply_updated_at: 'x' }, { expectedReply: null })).toBe(1);
  });

  test('a reused draft is re-verified against current replies; a failing one is redrafted', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const fp = Runner.reviewFingerprint(row());
    state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1, auto_reply_draft: GOOD_DRAFT.text, auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: fp, accountFingerprint: 'fp:none' } })];
    mockVerify.mockReturnValueOnce('repetitive_opening');
    await Runner.processDueAutoReplies();
    expect(mockVerify).toHaveBeenCalledWith(GOOD_DRAFT.text, expect.any(Object), expect.objectContaining({ recentReplies: expect.any(Array) }));
    expect(mockDraft).toHaveBeenCalledTimes(1);
    expect(state.rows[0].auto_reply_status).toBe('posted');
  });

  test('a reused draft that fails re-verification, with every redraft rejected, is cleared — never rebound to the new grounding (Codex #4713 r11)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const fp = Runner.reviewFingerprint(row());
    state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1, auto_reply_draft: GOOD_DRAFT.text, review_reply: `[DRAFT] ${GOOD_DRAFT.text}`, auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: fp, accountFingerprint: 'fp:none' } })];
    mockVerify.mockReturnValueOnce('repetitive_opening');
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'verifier_reject', rejections: ['url'], mode: 'service_quality', version: 'reply-v1' });
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'verifier_reject', auto_reply_draft: null, auto_reply_version: null, review_reply: null });
  });

  test('a reused draft that fails re-verification is cleared before a provider retry is scheduled (Codex #4713 r12)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const fp = Runner.reviewFingerprint(row());
    state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 0, auto_reply_draft: GOOD_DRAFT.text, review_reply: `[DRAFT] ${GOOD_DRAFT.text}`, auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: fp, accountFingerprint: 'fp:none' } })];
    mockVerify.mockReturnValueOnce('repetitive_opening');
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'provider_unavailable', error: 'down', mode: 'service_quality', version: 'reply-v1' });
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'provider_unavailable', auto_reply_draft: null, review_reply: null });
  });

  test('a draft kept through a provider outage keeps its OWN grounding stamp (Codex #4713 r11)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockDraft.mockResolvedValue({ ok: false, reason: 'provider_unavailable', error: 'down', mode: 'service_quality', version: 'reply-v1' });
    const oldStamp = { fingerprint: 'drafted-for-this', accountFingerprint: 'fp:old' };
    state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'provider_unavailable', auto_reply_attempts: Runner.MAX_ATTEMPTS - 1, auto_reply_draft: 'kept', auto_reply_version: 'reply-v1', auto_reply_grounding: oldStamp })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_draft: 'kept' });
    const stamp = typeof state.rows[0].auto_reply_grounding === 'string' ? JSON.parse(state.rows[0].auto_reply_grounding) : state.rows[0].auto_reply_grounding;
    expect(stamp).toEqual(oldStamp);
  });

  test('applyRequeueOnIdentity only revives a row STILL parked for the snapshot reason (an admin Skip wins)', async () => {
    const parked = row({ id: 'p', auto_reply_status: 'parked', auto_reply_reason: 'no_gbp_resource', gbp_review_name: null, dismissed: false });
    state.rows = [{ ...parked, auto_reply_status: 'skipped', auto_reply_reason: 'admin_skip' }];
    expect(await Runner.applyRequeueOnIdentity('p', parked, { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null })).toBe(0);
    expect(state.rows[0].auto_reply_status).toBe('skipped');
    state.rows = [{ ...parked }];
    expect(await Runner.applyRequeueOnIdentity('p', parked, { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null })).toBe(1);
    expect(state.rows[0].auto_reply_status).toBe('queued');
    // The one-time requeue never waits for a publish claim: this sync saves the GBP name, so no later sync could requeue the row.
    state.rows = [{ ...parked, publish_claimed_until: '2099-01-01T00:00:00Z' }];
    expect(await Runner.applyRequeueOnIdentity('p', parked, { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null })).toBe(1);
    expect(state.rows[0].auto_reply_status).toBe('queued');
    // A row parked gbp_not_configured can take a person's post meanwhile: its requeue waits for the claim, and the next sync requeues it.
    const unconfigured = row({ id: 'p', auto_reply_status: 'parked', auto_reply_reason: 'gbp_not_configured', dismissed: false });
    state.rows = [{ ...unconfigured, publish_claimed_until: '2099-01-01T00:00:00Z' }];
    expect(await Runner.applyRequeueOnIdentity('p', unconfigured, { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null })).toBe(0);
    expect(state.rows[0].auto_reply_status).toBe('parked');
    state.rows[0].publish_claimed_until = null;
    expect(await Runner.applyRequeueOnIdentity('p', unconfigured, { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null })).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'gbp_connected' });
  });

  test('publisher REVIEW_CHANGED (live review differs from the synced row) → re-queued AFTER the next sync window, not every tick', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('review_changed', 'changed on Google', { status: 409 }));
    state.rows = [row()];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ retry: 1 });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed' });
    expect(new Date(state.rows[0].auto_reply_due_at).getTime() - Date.now()).toBeGreaterThan(50 * 60000);
  });

  test('postNow with a draft whose account facts went stale drafts fresh instead of failing', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row({ customer_id: 'cust-a', auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: 'old draft', auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row({ customer_id: 'cust-a' })), accountFingerprint: 'fp:Venice|new' }, review_reply: '[DRAFT] old draft' })];
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    const { buildReplyGrounding } = require('../services/review-reply/grounding');
    buildReplyGrounding.mockImplementationOnce(async (r) => ({ version: 'grounding-v1', reviewId: r.id, reviewerName: r.reviewer_name, customerId: r.customer_id, review: { rating: r.star_rating, text: r.review_text || '' }, account: await mockAccountFacts(r.customer_id), provenance: {} }));
    const r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' });
    // codex r36: the approved draft was discarded → the replacement is SURFACED, not published unseen.
    expect(r).toMatchObject({ outcome: 'parked', reason: 'draft_replaced', drafted: true });
    expect(mockDraft).toHaveBeenCalledTimes(1);
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'draft_replaced', auto_reply_draft: GOOD_DRAFT.text, review_reply: '[DRAFT] ' + GOOD_DRAFT.text });
  });

  test('an exhausted runner error after an admin cancelled the claim sends no bell', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockGbp.isLocationConfigured.mockImplementationOnce(async () => { state.rows[0].auto_reply_claimed_until = null; state.rows[0].auto_reply_status = 'skipped'; throw new Error('boom'); });
    state.rows = [row({ auto_reply_attempts: Runner.MAX_ATTEMPTS - 1 })];
    const stats = await Runner.processDueAutoReplies();
    expect(stats.errors).toBe(1);
    expect(state.rows[0].auto_reply_status).toBe('skipped');
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('postNow releases its claim when an error happens before the publish stage', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockGbp.isLocationConfigured.mockRejectedValueOnce(new Error('token store down'));
    state.rows = [row({ auto_reply_due_at: '2099-01-01T00:00:00Z' })];
    await expect(Runner.postNow('rev-1', { type: 'admin' })).rejects.toThrow('token store down');
    expect(state.rows[0].auto_reply_claimed_until).toBeNull();
    expect(state.rows[0].auto_reply_status).toBe('queued');
  });

  test('PERSIST_FAILED park keeps drafted_at + grounding so a later sync confirmation has full metadata (codex r32)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockImplementationOnce(async () => { throw new ReviewReplyError('persist_failed', 'row write failed after the PUT', { status: 500 }); });
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'persist_failed', auto_reply_draft: GOOD_DRAFT.text });
    expect(state.rows[0].auto_reply_drafted_at).toBeTruthy();
    expect(JSON.parse(state.rows[0].auto_reply_grounding)).toMatchObject({ version: 'grounding-v1' });
  });

  test('Skip auto on a FAILED retry row surfaces its verified draft into the [DRAFT] slot (codex r51)', async () => {
    state.rows = [row({ id: 'sf', auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_draft: GOOD_DRAFT.text, review_reply: null })];
    expect(await Runner.skipAutoReply('sf')).toBe(true);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'admin_skip', review_reply: '[DRAFT] ' + GOOD_DRAFT.text });
    // A drafted row already shows its draft in the slot: unchanged slot.
    state.rows = [row({ id: 'sd', auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: GOOD_DRAFT.text, review_reply: '[DRAFT] ' + GOOD_DRAFT.text })];
    expect(await Runner.skipAutoReply('sd')).toBe(true);
    expect(state.rows[0].review_reply).toBe('[DRAFT] ' + GOOD_DRAFT.text);
  });

  test('a skipped row keeps its pipeline draft usable: Use Draft passes the guard and Post now reuses it (codex r32)', async () => {
    const draft = 'Hi Dana, glad Marcus got the ants. Thanks for having us.';
    const base = row({ id: 'sk', customer_id: 'c1', auto_reply_status: 'skipped', auto_reply_reason: 'admin_skip', auto_reply_draft: draft, review_reply: '[DRAFT] ' + draft });
    const fresh = { ...base, auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: 'fp:Venice|new' } };
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    expect(await Runner.pipelineDraftGuard(draft, { draftToken: Runner.reviewFingerprint(base) })(fresh)).toBeNull();
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [fresh];
    // codex r57: Skip auto is authoritative for Post now — the pipeline never
    // publishes a skipped draft; a person posts it via Use Draft instead.
    await expect(Runner.postNow('sk', { type: 'admin' }, { expectedDraft: draft })).rejects.toMatchObject({ code: 'stale_claim', status: 409 });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0].auto_reply_claimed_until).toBeNull();
  });

  test('a reused (retry) draft keeps its original drafted_at through retries and the eventual publish (codex r30)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    const draftedAt = '2026-08-27T13:00:00Z';
    const stored = { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:none', version: 'grounding-v1', review: { rating: 5 } };
    const base = () => row({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_attempts: 1, auto_reply_due_at: '2026-08-27T14:00:00Z', auto_reply_draft: GOOD_DRAFT.text, auto_reply_drafted_at: draftedAt, auto_reply_version: GOOD_DRAFT.version, auto_reply_mode: GOOD_DRAFT.mode, auto_reply_grounding: stored });
    // Retry fails again → still the original timestamp, no redraft.
    mockPublish.mockImplementationOnce(async () => { throw new ReviewReplyError('google_failed', 'GBP 503', { status: 502 }); });
    state.rows = [base()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_attempts: 2, auto_reply_drafted_at: draftedAt });
    expect(mockDraft).not.toHaveBeenCalled();
    // Retry succeeds → drafted_at preserved, published_at is now.
    state.rows = [base()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0].auto_reply_status).toBe('posted');
    expect(state.rows[0].auto_reply_drafted_at).toBe(draftedAt);
    expect(state.rows[0].auto_reply_published_at).not.toBe(draftedAt);
  });

  test('terminal parks record the final attempt count (codex r29)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockPublish.mockImplementationOnce(async () => { throw googleFailure(503); });
    state.rows = [row({ auto_reply_attempts: 6, auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_due_at: '2026-08-27T14:00:00Z' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_failed', auto_reply_attempts: 7 });
    expect(state.rows[0].auto_reply_error).toContain('GBP 503');
    mockDraft.mockResolvedValueOnce({ ok: false, reason: 'provider_unavailable', error: 'all providers down', rejections: [] });
    state.rows = [row({ id: 'p', auto_reply_attempts: Runner.MAX_ATTEMPTS - 1, auto_reply_status: 'failed', auto_reply_reason: 'provider_unavailable', auto_reply_due_at: '2026-08-27T14:00:00Z' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'provider_down', auto_reply_attempts: Runner.MAX_ATTEMPTS });
  });

  test('a transient account-facts read failure inside the claim retries (never skipped as lost to a person) — codex r28', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockImplementationOnce(async () => { throw new ReviewReplyError('stale_claim', 'Reply not posted: account facts could not be re-read', { status: 409 }); });
    state.rows = [row()];
    const stats = await Runner.processDueAutoReplies();
    expect(stats.retry).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'account_read_failed', auto_reply_attempts: 1, auto_reply_draft: GOOD_DRAFT.text });
    // A genuine STALE (a person acted) is still terminal.
    mockPublish.mockImplementationOnce(async () => { throw new ReviewReplyError('stale_claim', 'Reply not posted: auto-reply claim was lost', { status: 409 }); });
    state.rows = [row({ id: 'g' })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'stale_claim' });
  });

  test('GOOGLE_UNCERTAIN (PUT timed out, may be live) → parked with an action bell, never retried', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockImplementationOnce(async ({ reviewId }) => { const r = state.rows.find((x) => x.id === reviewId); Object.assign(r, { auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_claimed_until: null }); throw new ReviewReplyError('google_uncertain', 'timed out', { status: 502 }); });
    state.rows = [row()];
    const stats = await Runner.processDueAutoReplies();
    expect(stats.parked).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: GOOD_DRAFT.text });
    // codex r26: drafted_at + grounding evidence persist too, so a sync that
    // later confirms the reply as posted leaves full metadata behind.
    expect(state.rows[0].auto_reply_drafted_at).toBeTruthy();
    expect(JSON.parse(state.rows[0].auto_reply_grounding)).toMatchObject({ version: 'grounding-v1' });
    expect(mockNotify.mock.calls.at(-1)[3].metadata).toMatchObject({ reason: 'google_uncertain', needsAction: true });
    await Runner.processDueAutoReplies();
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  test('reviewEditFields: a reviewer edit on a POSTED row parks it for a person', () => {
    const posted = row({ auto_reply_status: 'posted' });
    expect(Runner.reviewEditFields(posted, { star_rating: 5, review_text: 'Great work', reviewer_name: 'Dana W.' })).toEqual({});
    expect(Runner.reviewEditFields(posted, { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' })).toEqual({ auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post' });
    // codex r36: a re-attribution (customer_id change) is a review change too.
    expect(Runner.reviewEditFields(posted, { star_rating: posted.star_rating, review_text: posted.review_text, reviewer_name: posted.reviewer_name, customer_id: 'someone-else' })).toEqual({ auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post' });
    expect(Runner.reviewEditFields(posted, { star_rating: posted.star_rating, review_text: posted.review_text, reviewer_name: posted.reviewer_name, customer_id: posted.customer_id })).toEqual({});
    // codex r35: a HUMAN draft written for the old review is kept but marked stale.
    const humanDrafted = { ...posted, auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] Owner wrote this for the 5-star version', auto_reply_draft: null };
    expect(Runner.reviewEditFields(humanDrafted, { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' })).toEqual({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft_stale', auto_reply_claimed_until: null });
    const neverQueued = { ...humanDrafted, auto_reply_status: null, auto_reply_reason: null };
    expect(Runner.reviewEditFields(neverQueued, { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' })).toMatchObject({ auto_reply_reason: 'human_draft_stale' });
    expect(Runner.reviewEditFields(humanDrafted, { star_rating: 5, review_text: humanDrafted.review_text, reviewer_name: 'Dana W.' })).toEqual({});
    // A SECOND edit keeps that park (and Retract) — it must not requeue and
    // clear the draft while the real reply is still live (hook P1).
    const parkedAfterPost = { ...posted, star_rating: 1, review_text: 'Actually terrible', auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post' };
    expect(Runner.reviewEditFields(parkedAfterPost, { star_rating: 2, review_text: 'Slightly less terrible', reviewer_name: 'Dana W.' })).toEqual({});
    expect(Runner.reviewEditFields(row({ auto_reply_status: 'skipped' }), { star_rating: 1, review_text: 'x', reviewer_name: 'Dana W.' })).toEqual({});
    // codex r77: a Skip-auto row still carrying the pipeline draft loses that
    // stale wording (stays skipped, nothing requeues); a skipped row with a
    // REAL reply (manual_reply / already_replied) is untouched.
    const skippedDraft = row({ auto_reply_status: 'skipped', auto_reply_reason: 'admin_skip', auto_reply_draft: 'Hi Dana, old praise.', review_reply: '[DRAFT] Hi Dana, old praise.', auto_reply_drafted_at: '2026-08-27T14:00:00Z', auto_reply_grounding: { fingerprint: 'x' } });
    expect(Runner.reviewEditFields(skippedDraft, { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' }))
      .toEqual({ auto_reply_draft: null, auto_reply_drafted_at: null, auto_reply_grounding: null, auto_reply_error: null, review_reply: null, reply_updated_at: null });
    expect(Runner.reviewEditFields({ ...skippedDraft, review_reply: null }, { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' }))
      .toEqual({ auto_reply_draft: null, auto_reply_drafted_at: null, auto_reply_grounding: null, auto_reply_error: null });
    expect(Runner.reviewEditFields(row({ auto_reply_status: 'skipped', auto_reply_reason: 'manual_reply', auto_reply_draft: 'Hi Dana, old praise.', review_reply: 'A real posted reply' }), { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' })).toEqual({});
  });
  test('reviewEditFields: a reviewer edit clears a pipeline-owned draft and requeues; human drafts and reconciliation parks are left alone', () => {
    const edit = { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' };
    const draft = 'Hi Dana,\n\nGlad the ants are gone.\n\nThe 🌊 Waves Pest Control Sarasota Team';
    const shadow = row({ auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: draft, review_reply: `[DRAFT] ${draft}`, auto_reply_attempts: 2 });
    expect(Runner.reviewEditFields(shadow, edit)).toEqual(expect.objectContaining({
      auto_reply_status: 'queued', auto_reply_reason: 'review_changed', auto_reply_attempts: 0,
      auto_reply_draft: null, auto_reply_drafted_at: null, auto_reply_grounding: null, review_reply: null, reply_updated_at: null,
    }));
    // Same review → nothing.
    expect(Runner.reviewEditFields(shadow, { star_rating: 5, review_text: 'Great work', reviewer_name: 'Dana W.' })).toEqual({});
    // Parked with a pipeline draft (e.g. google_failed) → requeue as well; a draft-less queued row has nothing to clear.
    expect(Runner.reviewEditFields(row({ auto_reply_status: 'parked', auto_reply_reason: 'google_failed', auto_reply_draft: draft }), edit).auto_reply_status).toBe('queued');
    expect(Runner.reviewEditFields(row({ auto_reply_status: 'queued' }), edit)).toEqual({});
    // A human's [DRAFT] is theirs: the text is kept but marked stale (codex r35); reconciliation parks may have a live PUT.
    expect(Runner.reviewEditFields(row({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft', auto_reply_draft: draft, review_reply: '[DRAFT] the owner wrote this' }), edit)).toEqual({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft_stale', auto_reply_claimed_until: null });
    expect(Runner.reviewEditFields(row({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: draft, review_reply: `[DRAFT] ${draft}` }), edit)).toEqual({});
  });
  test('applyReviewEditFields is a compare-and-set on the snapshot state and reply slot', async () => {
    const draft = 'Hi Dana,\n\nGlad.\n\nThe 🌊 Waves Pest Control Sarasota Team';
    const snap = row({ auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: draft, review_reply: `[DRAFT] ${draft}` });
    const edit = { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' };
    // A human saved their own draft after the snapshot: the sync must not clear it.
    state.rows = [{ ...snap, review_reply: '[DRAFT] owner text' }];
    expect(await Runner.applyReviewEditFields('rev-1', snap, edit)).toBe(0);
    expect(state.rows[0].review_reply).toBe('[DRAFT] owner text');
    // Unchanged since the snapshot: cleared and requeued.
    state.rows = [{ ...snap }];
    expect(await Runner.applyReviewEditFields('rev-1', snap, edit)).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'review_changed', auto_reply_draft: null, review_reply: null });
  });
  test('autoReplyStatus counts shadow-eligible drafts historically (acted-on drafts stay in the sample; 1-3★ never count)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [
      row({ id: 'a', star_rating: 5, auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_drafted_at: '2026-08-21T00:00:00Z' }),
      row({ id: 'b', star_rating: 5, auto_reply_status: 'posted', auto_reply_drafted_at: '2026-08-20T00:00:00Z', review_reply: 'posted' }), // Post now
      row({ id: 'c', star_rating: 4, auto_reply_status: 'skipped', auto_reply_reason: 'manual_reply', auto_reply_drafted_at: '2026-08-22T00:00:00Z', review_reply: 'by hand' }),
      row({ id: 'd', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_drafted_at: '2026-08-19T00:00:00Z' }),
      row({ id: 'e', star_rating: 5, auto_reply_status: 'queued' }),
      // codex r22: eligibility is the DRAFT-TIME rating. A posted 5★ draft whose
      // reviewer later dropped to 2★ stays in the sample; a 2★ human-only draft
      // whose reviewer later raised to 5★ never enters it.
      row({ id: 'f', star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', auto_reply_drafted_at: '2026-08-18T00:00:00Z', auto_reply_grounding: { review: { rating: 5 } } }),
      row({ id: 'g', star_rating: 5, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_drafted_at: '2026-08-17T00:00:00Z', auto_reply_grounding: { review: { rating: 2 } } }),
      // codex r61: human / Agent Ops text posted via Post now never counts.
      row({ id: 'h', star_rating: 5, auto_reply_status: 'posted', auto_reply_version: 'human', auto_reply_drafted_at: '2026-08-16T00:00:00Z', review_reply: 'x' }),
      row({ id: 'i', star_rating: 5, auto_reply_status: 'posted', auto_reply_version: 'agent_ops', auto_reply_drafted_at: '2026-08-15T00:00:00Z', review_reply: 'y' }),
    ];
    const st = await Runner.autoReplyStatus();
    expect(st.shadowDrafts).toBe(4);
    expect(st.firstShadowDraftAt).toBe('2026-08-18T00:00:00Z');
    expect(st.draftsTotal).toBe(8);
    expect(st.byStatus).toEqual({ drafted: 1, posted: 3, skipped: 1, parked: 3, queued: 1 });
  });

  test('pipelineDraftGuard (Use Draft → human route): the stored draft posts only while its review + account fingerprints still match', async () => {
    const draft = 'Hi Dana, glad Marcus got the ants. Thanks for having us.';
    const base = row({ id: 'u', star_rating: 5, review_text: 'Great', customer_id: 'c1', auto_reply_status: 'drafted', auto_reply_draft: draft });
    const stored = { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: 'fp:Venice|new' };
    const fresh = { ...base, auto_reply_grounding: stored };
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    expect(await Runner.pipelineDraftGuard(draft)(fresh)).toBeNull();
    // A person's own words, or an edited draft, are never guarded.
    expect(await Runner.pipelineDraftGuard('My own reply.')({ ...fresh, auto_reply_grounding: null })).toBeNull();
    // City corrected after drafting → stale.
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    expect(await Runner.pipelineDraftGuard(draft)(fresh)).toMatch(/customer facts changed/);
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    // Re-attributed to another customer → review fingerprint moves → stale.
    expect(await Runner.pipelineDraftGuard(draft)({ ...fresh, customer_id: 'c2' })).toMatch(/customer link changed/);
    // No grounding record at all → refuse (fail closed).
    expect(await Runner.pipelineDraftGuard(draft)({ ...fresh, auto_reply_grounding: null })).toMatch(/no grounding record/);
    // Account read failure → fail closed.
    mockAccountFacts.mockRejectedValueOnce(new Error('db down'));
    expect(await Runner.pipelineDraftGuard(draft)(fresh)).toMatch(/could not be re-read/);
    // codex r25: "Use Draft" carries the draft's identity. The sync cleared
    // the draft after the editor loaded (reviewer edit → requeued) — the
    // editor still holds the old text and the row has nothing to compare:
    // the token alone refuses it, edited or not.
    const token = Runner.reviewFingerprint(base);
    const cleared = { ...base, auto_reply_status: 'queued', auto_reply_reason: 'review_changed', auto_reply_draft: null, auto_reply_grounding: null, star_rating: 1, review_text: 'Terrible now' };
    expect(await Runner.pipelineDraftGuard(draft, { draftToken: token })(cleared)).toMatch(/cleared since it was loaded/);
    expect(await Runner.pipelineDraftGuard(draft + ' Edited.', { draftToken: token })(cleared)).toMatch(/cleared since it was loaded/);
    // Draft still held but the review moved underneath → token mismatch.
    expect(await Runner.pipelineDraftGuard(draft, { draftToken: token })({ ...fresh, review_text: 'Edited review' , auto_reply_grounding: { ...stored, fingerprint: Runner.reviewFingerprint({ ...base, review_text: 'Edited review' }) } })).toMatch(/changed since this draft was loaded/);
    // Token matches and nothing changed → posts (even an edited draft).
    expect(await Runner.pipelineDraftGuard(draft + ' Edited.', { draftToken: token })(fresh)).toBeNull();
    // Posted meanwhile via Post now → refuse, the person must reload.
    expect(await Runner.pipelineDraftGuard(draft, { draftToken: token })({ ...fresh, auto_reply_status: 'posted', review_reply: draft })).toMatch(/cleared since it was loaded/);
    // codex r27: an editor AI draft (/ai-reply, never stored) carries a
    // grounding token = review fp | account fp; both must still hold.
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    const plain = { ...base, auto_reply_status: null, auto_reply_draft: null, auto_reply_grounding: null };
    const gt = Runner.groundingToken(plain, { account: { city: 'Venice', tenure: 'new' } });
    expect(gt).toBe(`${Runner.reviewFingerprint(plain)}|fp:Venice|new`);
    expect(await Runner.pipelineDraftGuard('AI text', { groundingToken: gt })(plain)).toBeNull();
    // codex r67: a text-bound token accepts only the approved draft.
    const gtText = Runner.groundingToken(plain, { account: { city: 'Venice', tenure: 'new' } }, 'AI text');
    expect(await Runner.pipelineDraftGuard('AI text', { groundingToken: gtText })(plain)).toBeNull();
    expect(await Runner.pipelineDraftGuard('  AI text \n', { groundingToken: gtText })(plain)).toBeNull();
    expect(await Runner.pipelineDraftGuard('AI text B', { groundingToken: gtText })(plain)).toMatch(/differs from the draft that was approved/);
    expect(await Runner.pipelineDraftGuard('AI text', { groundingToken: gt })({ ...plain, customer_id: 'c2' })).toMatch(/changed since this draft was generated/);
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    expect(await Runner.pipelineDraftGuard('AI text', { groundingToken: gt })(plain)).toMatch(/customer facts changed since this draft was generated/);
    mockAccountFacts.mockRejectedValueOnce(new Error('db down'));
    expect(await Runner.pipelineDraftGuard('AI text', { groundingToken: gt })(plain)).toMatch(/could not be re-read/);
  });

  test('a review skipped as missing is re-queued when the authoritative sync sees it live again', async () => {
    const skipped = row({ id: 'm', auto_reply_status: 'skipped', auto_reply_reason: 'missing', missing_since: '2026-08-20T00:00:00Z' });
    expect(Runner.requeueFieldsOnIdentity(skipped, { gbp_review_name: 'accounts/1/locations/2/reviews/9', owner_reply: null })).toMatchObject({ auto_reply_status: 'queued', auto_reply_reason: 'reinstated' });
    expect(Runner.requeueFieldsOnIdentity({ ...skipped, auto_reply_reason: 'admin_skip' }, { gbp_review_name: 'x', owner_reply: null })).toEqual({});
    state.rows = [{ ...skipped }];
    expect(await Runner.applyRequeueOnIdentity('m', skipped, { gbp_review_name: 'x', owner_reply: null })).toBe(1);
    expect(state.rows[0].auto_reply_status).toBe('queued');
  });

  test('publisher HAS_REPLY (race with a human) → skipped, not retried', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('already_replied', 'dup', { status: 409 }));
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'already_replied' });
  });

  test('publisher HAS_REPLY flagged reconciled (our earlier uncertain PUT was live) → posted outcome, row NOT marked skipped (codex r69)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    const e = new ReviewReplyError('already_replied', 'landed', { status: 409 }); e.reconciled = true;
    mockPublish.mockImplementationOnce(async () => { state.rows[0] = { ...state.rows[0], auto_reply_status: 'posted', auto_reply_reason: null, review_reply: 'Landed text', auto_reply_claimed_until: null }; throw e; });
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'posted', review_reply: 'Landed text' });
    expect(state.rows[0].auto_reply_reason).not.toBe('already_replied');
  });

  test('location without GBP credentials: the draft is produced (shadow value, human parks), publishing defers with the draft kept', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    mockGbp.isLocationConfigured.mockResolvedValueOnce(false);
    state.rows = [row()];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'failed', auto_reply_reason: 'gbp_not_configured', auto_reply_draft: GOOD_DRAFT.text });
    expect(mockDraft).toHaveBeenCalledTimes(1);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  test('a second runner cannot claim a row the first one holds', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row()];
    const [claimed] = await Runner.claimDueRows({ limit: 5 });
    expect(claimed.id).toBe('rev-1');
    const again = await Runner.claimDueRows({ limit: 5 });
    expect(again).toHaveLength(0);
  });
});

describe('admin actions', () => {
  test('postNow publishes an existing verified draft immediately (shadow mode, low rating included) as the admin actor', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row({ star_rating: 2, auto_reply_status: 'parked', auto_reply_reason: 'low_rating', auto_reply_draft: 'Hi Dana,\n\nSorry.\n\nThe 🌊 Waves Pest Control Sarasota Team', auto_reply_mode: 'low_rating', auto_reply_version: 'reply-v1', review_reply: '[DRAFT] Hi Dana,\n\nSorry.\n\nThe 🌊 Waves Pest Control Sarasota Team', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row({ star_rating: 2 })), accountFingerprint: 'fp:none' } })];
    const r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' });
    expect(r.outcome).toBe('posted');
    expect(mockDraft).not.toHaveBeenCalled();
    expect(mockPublish.mock.calls[0][0]).toMatchObject({ actor: { type: 'admin', adminUserId: 'u1' }, text: expect.stringContaining('Sorry'), requireGoogle: true });
    expect(state.rows[0].auto_reply_status).toBe('posted');
  });
  test('postNow on a stored draft whose earlier uncertain PUT turns out to be live reports posted (reconciled), not 409 (codex r76)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    const draft = 'Hi Dana,\n\nThanks.\n\nThe 🌊 Waves Pest Control Sarasota Team';
    state.rows = [row({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: draft, auto_reply_mode: 'service_quality', auto_reply_version: 'reply-v1', review_reply: `[DRAFT] ${draft}`, auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:none' } })];
    const e = new ReviewReplyError('already_replied', 'landed', { status: 409 }); e.reconciled = true;
    mockPublish.mockImplementationOnce(async () => { state.rows[0] = { ...state.rows[0], auto_reply_status: 'posted', auto_reply_reason: null, review_reply: draft, auto_reply_claimed_until: null }; throw e; });
    const r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' }, { expectedDraft: draft });
    expect(r).toMatchObject({ outcome: 'posted', reconciled: true });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'posted', review_reply: draft, auto_reply_claimed_until: null });
    expect(state.rows[0].auto_reply_reason).not.toBe('already_replied');
  });
  test('postNow on a reconciliation park whose stored draft no longer applies refuses (409) and leaves the park intact — never a fresh draft over a reply that may be live (codex #3587 r7)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    for (const [reason, star_rating] of [['google_uncertain', 2], ['persist_failed', 5]]) {
      mockDraft.mockClear(); mockPublish.mockClear();
      state.rows = [row({ id: 'rc', star_rating, auto_reply_status: 'parked', auto_reply_reason: reason, auto_reply_draft: 'Old words.', review_reply: '[DRAFT] Old words.', auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: 'stale', accountFingerprint: 'stale' } })];
      await expect(Runner.postNow('rc', { type: 'admin' }, { expectedDraft: 'Old words.' })).rejects.toMatchObject({ code: 'stale_claim', status: 409 });
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: reason, auto_reply_draft: 'Old words.', review_reply: '[DRAFT] Old words.', auto_reply_claimed_until: null });
      expect(mockDraft).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
    }
  });
  test('postNow on a 1-3★ / unrated row with NO surfaced draft never posts an unseen reply: it drafts + parks; the next Post now publishes it (hook P1)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    for (const star_rating of [2, 0]) {
      state.rows = [row({ id: 'lo', star_rating, auto_reply_status: 'queued' })];
      const r = await Runner.postNow('lo', { type: 'admin', adminUserId: 'u1' });
      // A person asked for this draft: its own reason, never swept (hook on #3587).
      expect(r).toMatchObject({ outcome: 'parked', reason: star_rating === 0 ? 'unrated_requested' : 'low_rating_requested', drafted: true });
      expect(mockPublish).not.toHaveBeenCalled();
      expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_draft: GOOD_DRAFT.text, review_reply: '[DRAFT] ' + GOOD_DRAFT.text, auto_reply_claimed_until: null });
      // Second Post now: the surfaced draft is published as the admin.
      // (jsonb comes back as an object from Postgres; the in-memory rig stored the string.)
      state.rows[0].auto_reply_grounding = JSON.parse(state.rows[0].auto_reply_grounding);
      const r2 = await Runner.postNow('lo', { type: 'admin', adminUserId: 'u1' });
      expect(r2.outcome).toBe('posted');
      expect(mockPublish).toHaveBeenCalledTimes(1);
      mockPublish.mockClear();
    }
  });

  test('postNow is bound to the draft the admin saw (hook P1): a replaced draft refuses with STALE and releases the claim', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ id: 'b', auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: 'Newer pipeline draft', review_reply: '[DRAFT] Newer pipeline draft', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:none' } })];
    await expect(Runner.postNow('b', { type: 'admin' }, { expectedDraft: 'The draft the page showed' })).rejects.toMatchObject({ code: 'stale_claim', status: 409 });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0].auto_reply_claimed_until).toBeNull();
    // Human draft replaced by Agent Ops after the page loaded → same refusal.
    state.rows = [row({ id: 'h', auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] Agent Ops rewrote this' })];
    await expect(Runner.postNow('h', { type: 'admin' }, { expectedDraft: 'What the admin read' })).rejects.toMatchObject({ code: 'stale_claim' });
    // Matching draft → publishes it; queued with no draft and null observed → proceeds.
    state.rows = [row({ id: 'h2', auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] Agent Ops rewrote this' })];
    const r = await Runner.postNow('h2', { type: 'admin' }, { expectedDraft: 'Agent Ops rewrote this' });
    expect(r.outcome).toBe('posted');
    state.rows = [row({ id: 'q' })];
    const r2 = await Runner.postNow('q', { type: 'admin' }, { expectedDraft: null });
    expect(r2.outcome).toBe('posted');
  });

  test('postNow re-verifies a stored AUTO draft against current posted replies; a failing verdict drafts fresh', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    const stored = 'Hi Dana,\n\nGlad the ants are gone.\n\nThe 🌊 Waves Pest Control Sarasota Team';
    const mk = () => row({ auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: stored, auto_reply_mode: 'results', auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:none' } });
    // Still verifies → published as stored, no model call, verifier saw the current replies.
    state.rows = [mk()];
    let r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' });
    expect(r.outcome).toBe('posted');
    expect(mockDraft).not.toHaveBeenCalled();
    expect(mockVerify).toHaveBeenCalledWith(stored, expect.objectContaining({ reviewId: 'rev-1' }), expect.objectContaining({ recentReplies: [], mode: 'results' }));
    expect(mockPublish.mock.calls[0][0].text).toBe(stored);
    // Another review posted the same opening since → verdict fails → fresh draft, not the stale text.
    jest.clearAllMocks();
    mockVerify.mockReturnValueOnce('repeated_opening');
    state.rows = [mk()];
    r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' });
    // codex r36: a failing re-verification surfaces the fresh draft instead of publishing it unseen.
    expect(r).toMatchObject({ outcome: 'parked', reason: 'draft_replaced', drafted: true });
    expect(mockDraft).toHaveBeenCalledTimes(1);
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'draft_replaced', auto_reply_draft: GOOD_DRAFT.text });
    // The surfaced draft posts on the next Post now.
    state.rows[0].auto_reply_grounding = JSON.parse(state.rows[0].auto_reply_grounding);
    r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' }, { expectedDraft: GOOD_DRAFT.text });
    expect(r.outcome).toBe('posted');
    expect(mockPublish.mock.calls[0][0].text).toBe(GOOD_DRAFT.text);
    expect(state.rows[0].auto_reply_status).toBe('posted');
  });
  test('postNow of a human [DRAFT] whose PUT timed out records the attempted text, so the sync can close a landed write as POSTED (codex r34)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    const human = 'Thanks Dana, the owner here — glad it went well.';
    state.rows = [row({ id: 'hu', auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] ' + human, auto_reply_draft: null })];
    mockPublish.mockImplementationOnce(async ({ reviewId }) => { const r = state.rows.find((x) => x.id === reviewId); Object.assign(r, { auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_claimed_until: null }); throw new ReviewReplyError('google_uncertain', 'timed out', { status: 502 }); });
    await expect(Runner.postNow('hu', { type: 'admin' }, { expectedDraft: human })).rejects.toMatchObject({ code: 'google_uncertain' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: human, auto_reply_version: 'human' });
    expect(state.rows[0].auto_reply_drafted_at).toBeTruthy();
    // The review the text was attempted for: a reviewer edit during the park
    // (the sync keeps the park through it) makes Post now refuse the text.
    expect(JSON.parse(state.rows[0].auto_reply_grounding)).toEqual({ fingerprint: Runner.reviewFingerprint(state.rows[0]), accountFingerprint: null });
    const parked = { ...state.rows[0] };
    state.rows = [{ ...parked, review_text: 'Edited: they missed the garage' }];
    await expect(Runner.postNow('hu', { type: 'admin' }, { expectedDraft: human })).rejects.toMatchObject({ code: 'stale_claim', message: expect.stringMatching(/review or its customer link changed/) });
    state.rows = [parked];
    // The next sync sees the human text live on Google → ours, posted (Retract stays available).
    expect(Runner.syncReplyFields(state.rows[0], { owner_reply: human, owner_reply_updated_at: '2026-08-27T15:00:00Z' }, { now: new Date('2026-08-27T15:05:00Z') }))
      .toMatchObject({ review_reply: human, auto_reply_status: 'posted', auto_reply_reason: null, auto_reply_published_at: '2026-08-27T15:00:00Z' });
  });

  test('a stale human draft is refused verbatim by Use Draft and Post now until edited or re-saved (codex r35)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const text = 'Owner wrote this for the 5-star version';
    const stale = row({ id: 'st', star_rating: 1, review_text: 'Actually terrible', auto_reply_status: 'parked', auto_reply_reason: 'human_draft_stale', review_reply: '[DRAFT] ' + text, auto_reply_draft: null });
    expect(await Runner.pipelineDraftGuard(text)(stale)).toMatch(/written before the review changed/);
    expect(await Runner.pipelineDraftGuard(text + ' Edited for the new review.')(stale)).toBeNull();
    state.rows = [stale];
    await expect(Runner.postNow('st', { type: 'admin' }, { expectedDraft: text })).rejects.toMatchObject({ code: 'stale_claim', status: 409 });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(state.rows[0].auto_reply_claimed_until).toBeNull();
    // applyReviewEditFields works for a never-queued row (NULL state) too.
    const neverQueued = row({ id: 'nq', auto_reply_status: null, auto_reply_reason: null, review_reply: '[DRAFT] ' + text, auto_reply_draft: null });
    state.rows = [{ ...neverQueued }];
    expect(await Runner.applyReviewEditFields('nq', neverQueued, { star_rating: 1, review_text: 'Actually terrible', reviewer_name: 'Dana W.' })).toBe(1);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft_stale', review_reply: '[DRAFT] ' + text });
  });

  test('a 4★ under REVIEW_AUTO_REPLY_MIN_STARS=5 parks below_threshold, never low_rating (codex r40)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    process.env.REVIEW_AUTO_REPLY_MIN_STARS = '5';
    state.rows = [row({ id: 't4', star_rating: 4 })];
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'below_threshold' });
    expect(mockNotify.mock.calls.at(-1)[1]).toMatch(/below the auto-post threshold/);
    // …while a 2★ is not the pipeline's business at all (owner ruling 2026-08-29).
    state.rows = [row({ id: 't2', star_rating: 2 })];
    mockNotify.mockClear();
    await Runner.processDueAutoReplies();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'low_rating' });
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('postNow of a stored AUTO draft carries its grounding snapshot + expected account fingerprint through the publisher (codex r42)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const stored = { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:Venice|new', review: { rating: 5 } };
    state.rows = [row({ id: 'ag', auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: GOOD_DRAFT.text, review_reply: '[DRAFT] ' + GOOD_DRAFT.text, auto_reply_version: GOOD_DRAFT.version, auto_reply_mode: GOOD_DRAFT.mode, auto_reply_grounding: stored })];
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    const r = await Runner.postNow('ag', { type: 'admin' }, { expectedDraft: GOOD_DRAFT.text });
    expect(r.outcome).toBe('posted');
    const call = mockPublish.mock.calls[0][0];
    expect(call.expectedAccountFingerprint).toBe('fp:Venice|new');
    // A pipeline draft is agent text: the publisher's strict app-name rule (owner 2026-11-19).
    expect(call.fromDraft).toBe(true);
    expect(JSON.parse(call.autoFields.auto_reply_grounding)).toMatchObject({ accountFingerprint: 'fp:Venice|new' });
  });

  test('postNow of a human [DRAFT] stamps human provenance, never the earlier model version / grounding (codex r40)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const human = 'Thanks Dana, the owner here.';
    state.rows = [row({ id: 'hp', auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] ' + human, auto_reply_draft: 'old model draft', auto_reply_version: 'reply-v1', auto_reply_mode: 'results', auto_reply_grounding: { accountFingerprint: 'fp:old' }, auto_reply_drafted_at: '2026-08-20T00:00:00Z' })];
    const r = await Runner.postNow('hp', { type: 'admin' }, { expectedDraft: human });
    expect(r.outcome).toBe('posted');
    const af = mockPublish.mock.calls[0][0].autoFields;
    expect(af).toMatchObject({ auto_reply_draft: human, auto_reply_version: 'human', auto_reply_mode: null, auto_reply_grounding: null });
    expect(mockPublish.mock.calls[0][0].auditMeta).toMatchObject({ version: 'human', mode: null, intent: 'post_now' });
    expect(af.auto_reply_drafted_at).not.toBe('2026-08-20T00:00:00Z');
    // A person's own [DRAFT] meets the never list only.
    expect(mockPublish.mock.calls[0][0].fromDraft).toBe(false);
  });

  test('owner 2026-11-19: postNow of an attempt from an AI draft that the sync restored as a [DRAFT] (version agent_ops) is agent text', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const text = 'Thanks Dana. Glad the Waves app helps.';
    state.rows = [row({ id: 'ra', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain_cleared', review_reply: '[DRAFT] ' + text, auto_reply_draft: null, auto_reply_version: 'agent_ops', auto_reply_mode: null })];
    const r = await Runner.postNow('ra', { type: 'admin' }, { expectedDraft: text });
    expect(r.outcome).toBe('posted');
    // It keeps its agent origin through the post: version agent_ops, never human.
    expect(mockPublish.mock.calls[0][0]).toMatchObject({ text, fromDraft: true, auditMeta: { version: 'agent_ops' }, autoFields: { auto_reply_version: 'agent_ops' } });
  });

  test('owner 2026-11-19: a restored agent draft that times out again under Post now keeps version agent_ops and its grounding for its next restore', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    const text = 'Thanks Dana. Glad the Waves app helps.';
    const base = row({ id: 'rb', customer_id: 'c1', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain_cleared', review_reply: '[DRAFT] ' + text, auto_reply_draft: null, auto_reply_version: 'agent_ops', auto_reply_mode: null });
    const grounding = { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: 'fp:Venice|new' };
    state.rows = [{ ...base, auto_reply_grounding: grounding }];
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('google_uncertain', 'GBP replyToReview timed out', { status: 502 }));
    await expect(Runner.postNow('rb', { type: 'admin' }, { expectedDraft: text })).rejects.toMatchObject({ code: 'google_uncertain' });
    // A second restore still checks the same review and account facts.
    expect(state.rows[0]).toMatchObject({ auto_reply_draft: text, auto_reply_version: 'agent_ops', auto_reply_mode: null, auto_reply_grounding: JSON.stringify(grounding) });
  });

  test('postNow publishes a restored Intelligence Bar attempt as written only while the review and account facts its grounding records still hold', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const text = 'Thanks Dana. Glad the Waves app helps.';
    const base = row({ id: 'rg', customer_id: 'c1', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain_cleared', review_reply: '[DRAFT] ' + text, auto_reply_draft: null, auto_reply_version: 'agent_ops', auto_reply_mode: null });
    const grounding = { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: 'fp:Venice|new' };
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    // The reviewer edited the review while the row was parked google_uncertain
    // (the sync keeps that park through an edit, so nothing marked it stale).
    state.rows = [{ ...base, auto_reply_grounding: grounding, review_text: 'Edited: they missed the garage' }];
    await expect(Runner.postNow('rg', { type: 'admin' }, { expectedDraft: text })).rejects.toMatchObject({ code: 'stale_claim', message: expect.stringMatching(/review or its customer link changed/) });
    // The customer's account facts moved since the draft was written.
    state.rows = [{ ...base, auto_reply_grounding: grounding }];
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    await expect(Runner.postNow('rg', { type: 'admin' }, { expectedDraft: text })).rejects.toMatchObject({ code: 'stale_claim', message: expect.stringMatching(/customer facts changed/) });
    expect(mockPublish).not.toHaveBeenCalled();
    // Both still hold: published as written.
    state.rows = [{ ...base, auto_reply_grounding: grounding }];
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    expect((await Runner.postNow('rg', { type: 'admin' }, { expectedDraft: text })).outcome).toBe('posted');
    // The publisher re-checks the same account facts after the PUT, and the
    // posted row keeps the grounding of the text it published.
    expect(mockPublish.mock.calls[0][0]).toMatchObject({ text, expectedAccountFingerprint: 'fp:Venice|new', autoFields: { auto_reply_version: 'agent_ops', auto_reply_grounding: JSON.stringify(grounding) } });
  });

  test('postNow holds a restored editor attempt in a person\'s own words (version human) to the review it was written for', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const text = 'Thanks Dana, we will be back Tuesday for the garage.';
    const base = row({ id: 'rh', customer_id: 'c1', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain_cleared', review_reply: '[DRAFT] ' + text, auto_reply_draft: null, auto_reply_version: 'human', auto_reply_mode: null });
    const grounding = { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: null };
    state.rows = [{ ...base, auto_reply_grounding: grounding, review_text: 'Edited: they missed the garage' }];
    await expect(Runner.postNow('rh', { type: 'admin' }, { expectedDraft: text })).rejects.toMatchObject({ code: 'stale_claim', message: expect.stringMatching(/review or its customer link changed/) });
    expect(mockPublish).not.toHaveBeenCalled();
    state.rows = [{ ...base, auto_reply_grounding: grounding }];
    expect((await Runner.postNow('rh', { type: 'admin' }, { expectedDraft: text })).outcome).toBe('posted');
    // A person's own words: no account facts to re-check after the PUT; the
    // posted row keeps the review the text was written for.
    expect(mockPublish.mock.calls[0][0]).toMatchObject({ text, fromDraft: false, autoFields: { auto_reply_version: 'human', auto_reply_grounding: JSON.stringify(grounding) } });
    expect(mockPublish.mock.calls[0][0].expectedAccountFingerprint).toBeUndefined();
  });

  test('postNow re-attempts a parked manual attempt (before the sync restores it) as written, held to the grounding its attempt recorded', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const text = 'Thanks Dana, we will be back Tuesday for the garage.';
    const base = row({ id: 'rp', customer_id: 'c1', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', review_reply: null, auto_reply_draft: text, auto_reply_version: 'human', auto_reply_mode: null });
    const grounding = { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: null };
    state.rows = [{ ...base, auto_reply_grounding: grounding, review_text: 'Edited: they missed the garage' }];
    await expect(Runner.postNow('rp', { type: 'admin' }, { expectedDraft: text })).rejects.toMatchObject({ code: 'stale_claim', message: expect.stringMatching(/review or its customer link changed/) });
    expect(mockPublish).not.toHaveBeenCalled();
    // A person's own words: posted as written (the publisher's live read
    // promotes it if it had landed), the person's app-name rule, no account
    // check, its grounding kept.
    state.rows = [{ ...base, auto_reply_grounding: grounding }];
    expect((await Runner.postNow('rp', { type: 'admin' }, { expectedDraft: text })).outcome).toBe('posted');
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockPublish.mock.calls[0][0]).toMatchObject({ text, fromDraft: false, auditMeta: { version: 'human' }, autoFields: { auto_reply_draft: text, auto_reply_grounding: JSON.stringify(grounding) } });
    expect(mockPublish.mock.calls[0][0].expectedAccountFingerprint).toBeUndefined();
    // An Intelligence Bar attempt: agent text, and its account facts re-checked.
    const ib = { ...base, auto_reply_draft: 'Thanks Dana. Glad the Waves app helps.', auto_reply_version: 'agent_ops', auto_reply_grounding: { ...grounding, accountFingerprint: 'fp:Venice|new' } };
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    state.rows = [{ ...ib }];
    expect((await Runner.postNow('rp', { type: 'admin' }, { expectedDraft: ib.auto_reply_draft })).outcome).toBe('posted');
    expect(mockPublish.mock.calls[1][0]).toMatchObject({ text: ib.auto_reply_draft, fromDraft: true, expectedAccountFingerprint: 'fp:Venice|new' });
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    state.rows = [{ ...ib }];
    await expect(Runner.postNow('rp', { type: 'admin' }, { expectedDraft: ib.auto_reply_draft })).rejects.toMatchObject({ code: 'stale_claim', message: expect.stringMatching(/customer facts changed/) });
  });

  test('postNow never re-attempts a parked attempt with no recorded review as written: the park stays for the sync or the editor', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const text = 'Thanks Dana. Glad the Waves app helps.';
    // Parked before the publisher recorded the review it was written for (an older editor timeout).
    state.rows = [row({ id: 'rn', customer_id: 'c1', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', review_reply: null, auto_reply_draft: text, auto_reply_version: 'agent_ops', auto_reply_mode: null, auto_reply_grounding: null })];
    await expect(Runner.postNow('rn', { type: 'admin' }, { expectedDraft: text })).rejects.toMatchObject({ code: 'stale_claim', message: expect.stringMatching(/no record of the review/) });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(mockVerify).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', auto_reply_draft: text, auto_reply_claimed_until: null });
  });

  test('pipelineDraftGuard (Use Draft): a restored manual attempt posted verbatim meets the grounding its attempt recorded; edited text takes the human path', async () => {
    const text = 'Thanks Dana. Glad the Waves app helps.';
    const base = row({ id: 'ug', customer_id: 'c1', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain_cleared', review_reply: '[DRAFT] ' + text, auto_reply_draft: null, auto_reply_version: 'agent_ops' });
    const fresh = { ...base, auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: 'fp:Venice|new' } };
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    expect(await Runner.pipelineDraftGuard(text)(fresh)).toBeNull();
    expect(await Runner.pipelineDraftGuard(text)({ ...fresh, review_text: 'Edited: they missed the garage' })).toMatch(/review or its customer link changed/);
    // A person's own words, restored (version human): the review half only.
    const own = { ...fresh, auto_reply_version: 'human', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: null } };
    expect(await Runner.pipelineDraftGuard(text)(own)).toBeNull();
    expect(await Runner.pipelineDraftGuard(text)({ ...own, review_text: 'Edited: they missed the garage' })).toMatch(/review or its customer link changed/);
    expect(await Runner.pipelineDraftGuard(text + ' We fixed the garage too.')({ ...own, review_text: 'Edited: they missed the garage' })).toBeNull();
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    expect(await Runner.pipelineDraftGuard(text)(fresh)).toMatch(/customer facts changed/);
    expect(await Runner.pipelineDraftGuard(text + ' We fixed the garage too.')(fresh)).toBeNull();
    mockAccountFacts.mockRejectedValueOnce(new Error('db down'));
    expect(await Runner.pipelineDraftGuard(text)(fresh)).toMatch(/could not be re-read/);
  });

  test('pipelineDraftGuard (editor): a still-parked manual attempt submitted verbatim meets its own grounding, never the automatic-draft snapshot check', async () => {
    const text = 'Thanks Dana, we will be back Tuesday for the garage.';
    const base = row({ id: 'pg', customer_id: 'c1', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain', review_reply: null, auto_reply_draft: text, auto_reply_version: 'human', auto_reply_mode: null });
    const own = { ...base, auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: null } };
    mockAccountFacts.mockResolvedValue({ city: 'Venice', tenure: 'new' });
    // A person's own words: no account facts recorded, so an unchanged review passes.
    expect(await Runner.pipelineDraftGuard(text)(own)).toBeNull();
    expect(await Runner.pipelineDraftGuard(text)({ ...own, review_text: 'Edited: they missed the garage' })).toMatch(/review or its customer link changed/);
    expect(await Runner.pipelineDraftGuard(text + ' Thanks again.')({ ...own, review_text: 'Edited: they missed the garage' })).toBeNull();
    // An Intelligence Bar attempt: its account facts too.
    const ib = { ...own, auto_reply_version: 'agent_ops', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(base), accountFingerprint: 'fp:Venice|new' } };
    expect(await Runner.pipelineDraftGuard(text)(ib)).toBeNull();
    mockAccountFacts.mockResolvedValue({ city: 'Sarasota', tenure: 'new' });
    expect(await Runner.pipelineDraftGuard(text)(ib)).toMatch(/customer facts changed/);
    // An attempt parked with no recorded review (or a malformed record) is never sent again unchanged, as for Post now; edited text is the person's own.
    expect(await Runner.pipelineDraftGuard(text)({ ...base, auto_reply_grounding: null })).toMatch(/no record of the review/);
    expect(await Runner.pipelineDraftGuard(text)({ ...base, auto_reply_grounding: '{not json' })).toMatch(/no record of the review/);
    expect(await Runner.pipelineDraftGuard(text + ' Thanks again.')({ ...base, auto_reply_grounding: null })).toBeNull();
  });

  test('a malformed grounding token is never an unguarded submission (codex r47)', async () => {
    const fp = Runner.reviewFingerprint(row());
    expect(Runner.parseGroundingToken(`${fp}|${'a'.repeat(40)}`)).toEqual({ review: fp, account: 'a'.repeat(40) });
    // codex r67: optional text segment binds the approved draft.
    const tfp = Runner.replyTextFingerprint('Hi Dana, thanks.');
    expect(Runner.parseGroundingToken(`${fp}|${'a'.repeat(40)}#${tfp}`)).toEqual({ review: fp, account: 'a'.repeat(40), text: tfp });
    expect(Runner.parseGroundingToken(`${fp}|fp:Venice|new#${tfp}`)).toEqual({ review: fp, account: 'fp:Venice|new', text: tfp });
    expect(Runner.parseGroundingToken(`${fp}|${'a'.repeat(40)}#nothex`)).toBeNull();
    expect(Runner.parseGroundingToken(`|${'a'.repeat(40)}`)).toBeNull();
    expect(Runner.parseGroundingToken('|')).toBeNull();
    expect(Runner.parseGroundingToken(`${fp}|`)).toBeNull();
    expect(Runner.parseGroundingToken('not-a-token')).toBeNull();
    for (const bad of [`|${'a'.repeat(40)}`, '|', 'garbage']) {
      expect(await Runner.pipelineDraftGuard('AI text', { groundingToken: bad })(row())).toMatch(/malformed/);
    }
  });

  test('postNow does not re-verify a human [DRAFT] (the admin\'s own text is the payload)', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    const human = 'Hi Dana,\n\nThe owner wrote this.\n\nThe 🌊 Waves Pest Control Sarasota Team';
    state.rows = [row({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: `[DRAFT] ${human}`, auto_reply_draft: 'Hi Dana,\n\nOld auto draft.\n\nThe 🌊 Waves Pest Control Sarasota Team', auto_reply_version: 'reply-v1', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:none' } })];
    const r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' });
    expect(r.outcome).toBe('posted');
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockPublish.mock.calls[0][0].text).toBe(human);
  });
  test('postNow with no draft drafts fresh and publishes even in shadow', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'shadow';
    state.rows = [row({ auto_reply_due_at: '2099-01-01T00:00:00Z' })];
    const r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' });
    expect(r.outcome).toBe('posted');
    expect(mockDraft).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });
  test('postNow: PERSIST_FAILED on an existing draft parks for reconciliation, never back to the retry lane', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    const { ReviewReplyError } = require('../services/review-reply/publisher');
    mockPublish.mockRejectedValueOnce(new ReviewReplyError('persist_failed', 'live but unrecorded', { status: 500 }));
    state.rows = [row({ auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_draft: GOOD_DRAFT.text, auto_reply_version: 'reply-v1', auto_reply_mode: 'service_quality', auto_reply_grounding: { fingerprint: Runner.reviewFingerprint(row()), accountFingerprint: 'fp:none' } })];
    await expect(Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' })).rejects.toMatchObject({ code: 'persist_failed' });
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'persist_failed', auto_reply_claimed_until: null });
    // The cron must not pick it up again.
    await Runner.processDueAutoReplies();
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  test('a human [DRAFT] on a queued row is a human intervention: cron parks it untouched, Post-now publishes THAT text', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    state.rows = [row({ review_reply: '[DRAFT] Hi Dana, thank you for the kind review. - Waves Pest Control' })];
    const stats = await Runner.processDueAutoReplies();
    expect(stats).toMatchObject({ parked: 1, posted: 0 });
    expect(mockDraft).not.toHaveBeenCalled();
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'human_draft', review_reply: '[DRAFT] Hi Dana, thank you for the kind review. - Waves Pest Control' });
    const r = await Runner.postNow('rev-1', { type: 'admin', adminUserId: 'u1' });
    expect(r.outcome).toBe('posted');
    expect(mockDraft).not.toHaveBeenCalled();
    expect(mockPublish.mock.calls[0][0].text).toBe('Hi Dana, thank you for the kind review. - Waves Pest Control');
  });

  test('posted bells deep-link to the responded view and the review; parked bells to the review', async () => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    // The parked bell comes from a verifier rejection (under-4★ rows no longer park).
    state.rows = [row(), row({ id: 'low' })];
    mockDraft.mockResolvedValueOnce(GOOD_DRAFT).mockResolvedValueOnce({ ok: false, reason: 'verifier_reject', rejections: ['url'], mode: 'service_quality', version: 'reply-v1' });
    await Runner.processDueAutoReplies();
    const links = mockNotify.mock.calls.map((c) => c[3].link);
    expect(links).toContain('/admin/reviews?responded=responded&review=rev-1');
    expect(links).toContain('/admin/reviews?review=low');
  });

  test('postNow refuses a row that already has a real reply', async () => {
    state.rows = [row({ review_reply: 'Real reply' })];
    await expect(Runner.postNow('rev-1', { type: 'admin' })).rejects.toMatchObject({ code: 'already_replied' });
    expect(state.rows[0].auto_reply_claimed_until).toBeNull();
  });
  test('skipAutoReply only touches pipeline-pending rows and refuses while a publish claim is live', async () => {
    state.rows = [row(), row({ id: 'p', auto_reply_status: 'posted' }), row({ id: 'inflight', publish_claimed_until: '2099-01-01T00:00:00Z' })];
    expect(await Runner.skipAutoReply('rev-1')).toBe(true);
    expect(state.rows[0]).toMatchObject({ auto_reply_status: 'skipped', auto_reply_reason: 'admin_skip' });
    expect(await Runner.skipAutoReply('p')).toBe(false);
    expect(await Runner.skipAutoReply('inflight')).toBe(false);
    expect(state.rows[2].auto_reply_status).toBe('queued');
    // codex r67: reconciliation parks (a PUT may be live) cannot be skipped.
    state.rows.push(row({ id: 'gu', auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain' }), row({ id: 'pf', auto_reply_status: 'parked', auto_reply_reason: 'persist_failed' }), row({ id: 'lr', auto_reply_status: 'parked', auto_reply_reason: 'low_rating' }));
    expect(await Runner.skipAutoReply('gu')).toBe(false);
    expect(await Runner.skipAutoReply('pf')).toBe(false);
    expect(state.rows.find((r) => r.id === 'gu')).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'google_uncertain' });
    expect(await Runner.skipAutoReply('lr')).toBe(true);
  });
});

describe('isMachineStoredDraft — the pipeline\'s own stored text, unchanged', () => {
  const row = { auto_reply_draft: 'Hi Dana, pipeline words.', auto_reply_status: Runner.STATUS.FAILED, auto_reply_reason: 'google_uncertain_cleared', auto_reply_version: 'reply-v3' };

  test('holds for an automatic draft or kept attempt in any draft-holding status, the slot full or empty', () => {
    for (const status of [Runner.STATUS.DRAFTED, Runner.STATUS.PARKED, Runner.STATUS.FAILED, Runner.STATUS.SKIPPED]) {
      expect(Runner.isMachineStoredDraft({ ...row, auto_reply_status: status }, ' Hi Dana, pipeline words. ')).toBe(true);
    }
    expect(Runner.isMachineStoredDraft({ ...row, auto_reply_version: null }, row.auto_reply_draft)).toBe(true);
  });

  test('never for edited text, a posted or queued row, a person\'s attempt or an Agent Ops draft', () => {
    expect(Runner.isMachineStoredDraft(row, 'Hi Dana, other words.')).toBe(false);
    for (const status of [Runner.STATUS.POSTED, Runner.STATUS.QUEUED]) {
      expect(Runner.isMachineStoredDraft({ ...row, auto_reply_status: status }, row.auto_reply_draft)).toBe(false);
    }
    for (const version of ['human', 'agent_ops']) {
      expect(Runner.isMachineStoredDraft({ ...row, auto_reply_version: version }, row.auto_reply_draft)).toBe(false);
    }
    expect(Runner.isMachineStoredDraft({ ...row, auto_reply_reason: Runner.AGENT_OPS_DRAFT, auto_reply_version: null }, row.auto_reply_draft)).toBe(false);
    expect(Runner.isMachineStoredDraft({ ...row, auto_reply_draft: null }, '')).toBe(false);
    expect(Runner.isMachineStoredDraft(null, 'x')).toBe(false);
  });
});
