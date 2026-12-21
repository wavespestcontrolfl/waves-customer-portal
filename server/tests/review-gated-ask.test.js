/**
 * ReviewService.sendGatedAsk — the single entry point for every UNSCHEDULED
 * review ask (admin one-off + the customer-portal satisfaction prompt).
 *
 * The portal path used to text a bare g.page link with no review_requests row,
 * which meant it was invisible to the already-reviewed flag, the 3-ask cap, the
 * 30-day cooldown, the active-cadence block, and the outreach funnel. These
 * tests pin each of those gates, and pin that a sent ask is tokenized.
 */

const mockSendCustomerMessage = jest.fn(async () => ({ sent: true, deliveryOutcome: 'accepted', auditLogId: 'audit-1' }));

jest.mock('../models/db', () => jest.fn());
const mockGates = { reviewSequences: true, reviewDirectLink: true };
jest.mock('../config/feature-gates', () => ({
  isEnabled: (g) => !!mockGates[g],
  gates: mockGates,
}));
jest.mock('../routes/admin-sms-templates', () => ({
  // Canonical 'review_request' sms_template render — carries the
  // {reservice_line} clause #3288 wired into this template's render sites.
  getTemplate: async (key, vars) => (key === 'review_request'
    ? `Hi ${vars.first_name}! Review: ${vars.review_url}${vars.reservice_line || ''}\n\nReply STOP to opt out.`
    : null),
}));
jest.mock('../services/reservice-link', () => ({
  reserviceLineForCustomer: async () => ' Free re-service: portal.test/rs/x',
}));
jest.mock('../services/review-ask-drafter', () => ({
  draftAskBody: async () => null,
  draftEmailIntro: async () => null,
  recentUnpaidPaymentFailureFriction: async () => null,
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...a) => mockSendCustomerMessage(...a),
}));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: async (url) => url }));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: () => 'https://portal.test' }));
// The advisory lock is exercised by its own suite; here it just runs the body,
// with an opt-in "already held" mode for the concurrency case.
const lockState = { held: false };
jest.mock('../utils/cron-lock', () => ({
  // 'lease_held' = another holder is mid-send (→ concurrent); a
  // 'no_connection' skip means the body never ran and maps to 'error'.
  runExclusive: async (_key, fn) => (lockState.held ? { skipped: true, reason: 'lease_held' } : fn()),
  wasLockSkipped: result => result?.skipped === true,
}));
jest.mock('../services/customer-contact', () => ({
  getServiceContact: (c) => ({ phone: c.phone, email: c.email, name: c.first_name }),
  getServiceContactSmsRecipient: (c) => ({
    phone: c.phone !== undefined ? c.phone : '+19410000000',
    email: c.email !== undefined ? c.email : 'x@y.com',
    name: c.first_name || 'Sam',
  }),
  firstNameFrom: (v) => String(v == null ? '' : v).trim().split(/\s+/)[0] || '',
  // The review text's trust level keys on the resolved recipient's role (codex #6363 r33).
  isServiceContactRole: jest.requireActual('../services/customer-contact').isServiceContactRole,
}));

const db = require('../models/db');
db.transaction = async (fn) => fn(db);
db.raw = (sql) => ({ __raw: sql });
db.fn = { now: () => new Date() };
const ReviewService = require('../services/review-request');

const val = (row, col) => row[String(col).split('.').pop()];

function installMock(initial = {}, { onUpdate = null } = {}) {
  const state = {
    rows: {
      customers: [], review_requests: [], review_sequences: [],
      scheduled_services: [], google_reviews: [], activity_log: [], ...initial,
    },
  };
  const cmp = (l, op, v) => {
    // Postgres three-valued semantics: `NULL NOT IN (...)` is UNKNOWN, which
    // a WHERE clause treats as false — a NULL column FAILS notIn. Production
    // must pair whereNotIn with a whereNull OR-arm for nullable columns.
    if (op === 'notIn') return l != null && !v.includes(l);
    if (op === '!=') return l !== v;
    if (op === 'in') return v.includes(l);
    if (l == null) return false;
    return op === '>' ? l > v : op === '<' ? l < v : op === '>=' ? l >= v : op === '<=' ? l <= v : l === v;
  };
  // knex's .where(builder) groups the callback's clauses; whereNull/orWhere
  // inside it are OR'd, not AND'd onto the outer query. Modeling that matters
  // here: livePortalReviewUrlFor asks for "(expires_at IS NULL OR expires_at >
  // now)", and treating orWhere as a no-op would drop every row that HAS an
  // expiry — the opposite of what the query means.
  function orGroup(fn) {
    const branches = [];
    const sub = {
      whereNull(c) { branches.push((r) => val(r, c) == null); return sub; },
      whereNotNull(c) { branches.push((r) => val(r, c) != null); return sub; },
      where(c, op, v) { branches.push((r) => cmp(val(r, c), arguments.length === 3 ? op : '=', arguments.length === 3 ? v : op)); return sub; },
      orWhere(c, op, v) { return sub.where(c, op, v); },
      orWhereNull(c) { return sub.whereNull(c); },
      orWhereNotNull(c) { return sub.whereNotNull(c); },
      whereNotIn(c, vals) { branches.push((r) => cmp(val(r, c), 'notIn', vals)); return sub; },
      orWhereNotIn(c, vals) { branches.push((r) => cmp(val(r, c), 'notIn', vals)); return sub; },
      orWhereRaw() { branches.push(r => r.metadata?.finalize_only === true); return sub; },
    };
    fn.call(sub, sub);
    return (r) => branches.some((b) => b(r));
  }

  const reservedRow = (r) => (state.rows.sms_log || []).some((l) => l.status === 'sending'
    && l.metadata?.review_ask_reservation === true && String(l.metadata?.review_request_id) === String(r.id));
  const existsFrom = (fn) => {
    let from = null;
    const rec = { select() { return rec; }, from(t) { from = t; return rec; }, whereRaw() { return rec; }, where() { return rec; }, whereNotNull() { return rec; } };
    fn.call(rec);
    return from;
  };

  function filtered(q) {
    let rows = [...(state.rows[q.table] || [])];
    rows = rows.filter((r) => q.equals.every(([k, v]) => val(r, k) === v));
    rows = rows.filter((r) => q.notNull.every((k) => val(r, k) != null));
    rows = rows.filter((r) => q.nulls.every((k) => val(r, k) == null));
    rows = rows.filter((r) => q.orGroups.every((g) => g(r)));
    rows = rows.filter((r) => q.ops.every(([k, op, v]) => cmp(val(r, k), op, v)));
    if (q.order) {
      const [k, d] = q.order;
      rows.sort((a, b) => {
        const av = val(a, k); const bv = val(b, k);
        if (av === bv) return 0;
        return (av > bv ? 1 : -1) * (d === 'desc' ? -1 : 1);
      });
    }
    return q.limitValue ? rows.slice(0, q.limitValue) : rows;
  }
  function make(tbl) {
    const t = String(tbl).split(/\s+as\s+/i)[0];
    const q = {
      table: t, equals: [], notNull: [], nulls: [], ops: [], orGroups: [], order: null, limitValue: null,
      where(a, op, v) {
        if (typeof a === 'function') { this.orGroups.push(orGroup(a)); return this; }
        if (a && typeof a === 'object') { Object.entries(a).forEach(([k, x]) => this.equals.push([k, x])); return this; }
        if (arguments.length === 3) { this.ops.push([a, op, v]); return this; }
        this.equals.push([a, op]); return this;
      },
      orWhere() { return this; },
      // Only the delivered-ask clause livePortalReviewUrlFor relies on is
      // modeled; every other raw fragment stays a no-op.
      whereRaw(sql) {
        if (/sms_sent_at IS NOT NULL OR sent_at IS NOT NULL/.test(String(sql))) this.orGroups.push((r) => r.sms_sent_at != null || r.sent_at != null);
        return this;
      },
      whereIn(c, vals) { this.ops.push([c, 'in', vals]); return this; },
      whereNotIn(c, vals) { this.ops.push([c, 'notIn', vals]); return this; },
      whereNot(c, v) { this.ops.push([c, '!=', v]); return this; },
      whereNotNull(c) { this.notNull.push(c); return this; },
      whereNull(c) { this.nulls.push(c); return this; },
      leftJoin() { return this; },
      forUpdate() { return this; },
      // Only the send-reservation subquery (sms_log 'sending' review_ask_reservation
      // for this request) is modeled; other EXISTS fragments stay no-ops.
      whereExists(fn) { if (existsFrom(fn) === 'sms_log') this.orGroups.push(reservedRow); return this; },
      whereNotExists(fn) { if (existsFrom(fn) === 'sms_log') this.orGroups.push((r) => !reservedRow(r)); return this; },
      modify(fn) { fn(this); return this; },
      async pluck(c) { return filtered(this).map((r) => val(r, c)); },
      async del() {
        const hit = filtered(this);
        state.rows[t] = (state.rows[t] || []).filter((r) => !hit.includes(r));
        return hit.length;
      },
      // review-ask-history.deliveredAskRows correlates the follow-up delivery
      // subquery with joinRaw; without it the lookup THROWS and dispatch
      // fails closed on REVIEW_HISTORY_UNAVAILABLE (a 503 hold), which reads
      // as a mysterious 'deferred' instead of the send under test.
      joinRaw() { return this; },
      select() { return this; },
      orderBy(c, d = 'asc') { this.order = [c, d]; return this; },
      orderByRaw() { return this; },
      limit(n) { this.limitValue = n; return this; },
      async first() { return filtered(this)[0] || null; },
      count() {
        return { first: async () => ({ count: String(filtered(this).length) }) };
      },
      async insert(row) {
        const rows = Array.isArray(row) ? row : [row];
        const made = rows.map((r, i) => ({ id: `${t}-${(state.rows[t] || []).length + i + 1}`, ...r }));
        state.rows[t] = [...(state.rows[t] || []), ...made];
        return made;
      },
      async update(patch) {
        const hit = filtered(this);
        if (onUpdate) await onUpdate(t, patch, state, hit);
        hit.forEach((r) => Object.assign(r, patch));
        return hit.length;
      },
      then(res, rej) { return Promise.resolve(filtered(this)).then(res, rej); },
      catch(f) { return Promise.resolve(filtered(this)).catch(f); },
    };
    q.insert = (row) => {
      const p = (async () => {
        const rows = Array.isArray(row) ? row : [row];
        const made = rows.map((r, i) => ({ id: `${t}-${(state.rows[t] || []).length + i + 1}`, ...r }));
        state.rows[t] = [...(state.rows[t] || []), ...made];
        return made;
      })();
      p.returning = () => p;
      return p;
    };
    return q;
  }
  db.mockImplementation((tbl) => make(tbl));
  return state;
}

const CUSTOMER = {
  id: 'cust-1', first_name: 'Testy', last_name: 'Testerson',
  city: 'Parrish', zip: '34219', phone: '+19410000000',
  has_left_google_review: false, deleted_at: null,
};

const daysAgo = (n) => new Date(Date.now() - n * 86400000);
const sentAsk = (over = {}) => ({
  id: `rr-${Math.random().toString(36).slice(2, 8)}`,
  customer_id: 'cust-1', template_key: null, sequence_id: null,
  sms_sent_at: daysAgo(200), sent_at: null, status: 'sent',
  scheduled_for: null, token: null, expires_at: null,
  redirected_at: null, submitted_at: null, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  lockState.held = false;
  mockGates.reviewSequences = true;
  mockGates.reviewDirectLink = true;
});

describe('sendGatedAsk — gates', () => {
  test('a customer already marked as reviewed is never asked', async () => {
    installMock({ customers: [{ ...CUSTOMER, has_left_google_review: true }] });
    const r = await ReviewService.sendGatedAsk({ customerId: 'cust-1' });
    expect(r.outcome).toBe('already_reviewed');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an archived customer is never asked', async () => {
    installMock({ customers: [{ ...CUSTOMER, deleted_at: new Date() }] });
    expect((await ReviewService.sendGatedAsk({ customerId: 'cust-1' })).outcome).toBe('archived');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an unknown customer is reported, not sent to', async () => {
    installMock({ customers: [] });
    expect((await ReviewService.sendGatedAsk({ customerId: 'nope' })).outcome).toBe('no_customer');
  });

  test('no consented SMS recipient blocks the ask', async () => {
    installMock({ customers: [{ ...CUSTOMER, phone: null }] });
    expect((await ReviewService.sendGatedAsk({ customerId: 'cust-1' })).outcome).toBe('no_contact');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('3 delivered asks inside the 180-day window is at cap', async () => {
    installMock({
      customers: [CUSTOMER],
      review_requests: [
        sentAsk({ sms_sent_at: daysAgo(150) }),
        sentAsk({ sms_sent_at: daysAgo(120) }),
        sentAsk({ sms_sent_at: daysAgo(90) }),
      ],
    });
    expect((await ReviewService.sendGatedAsk({ customerId: 'cust-1' })).outcome).toBe('at_cap');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an ask inside 30 days is in cooldown', async () => {
    installMock({ customers: [CUSTOMER], review_requests: [sentAsk({ sms_sent_at: daysAgo(5) })] });
    expect((await ReviewService.sendGatedAsk({ customerId: 'cust-1' })).outcome).toBe('cooldown');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an active cadence owns the customer while the gate is on', async () => {
    installMock({
      customers: [CUSTOMER],
      review_sequences: [{ id: 'seq-1', customer_id: 'cust-1', status: 'active' }],
    });
    expect((await ReviewService.sendGatedAsk({ customerId: 'cust-1' })).outcome).toBe('in_cadence');

    // Gate off, the cadence cron is frozen — a stranded row must not lock the
    // customer out of one-off asks forever.
    mockGates.reviewSequences = false;
    installMock({
      customers: [CUSTOMER],
      review_sequences: [{ id: 'seq-1', customer_id: 'cust-1', status: 'active' }],
    });
    expect((await ReviewService.sendGatedAsk({ customerId: 'cust-1' })).outcome).toBe('sent');
  });

  test('an already-queued ask is reused, not stacked', async () => {
    const when = new Date(Date.now() + 3600000);
    installMock({
      customers: [CUSTOMER],
      review_requests: [sentAsk({ status: 'pending', sms_sent_at: null, scheduled_for: when })],
    });
    const r = await ReviewService.sendGatedAsk({ customerId: 'cust-1' });
    expect(r.outcome).toBe('already_queued');
    expect(r.nextAllowedAt).toEqual(when);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a concurrent send to the same customer is rejected, not queued', async () => {
    installMock({ customers: [CUSTOMER] });
    lockState.held = true;
    expect((await ReviewService.sendGatedAsk({ customerId: 'cust-1' })).outcome).toBe('concurrent');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('sendGatedAsk — a clean send', () => {
  test('writes a tokenized review_requests row and returns its /go link', async () => {
    const state = installMock({ customers: [CUSTOMER] });
    const r = await ReviewService.sendGatedAsk({
      customerId: 'cust-1', templateId: 'friendly_ask', triggeredBy: 'portal_satisfaction',
    });

    expect(r.outcome).toBe('sent');
    expect(state.rows.review_requests).toHaveLength(1);
    const row = state.rows.review_requests[0];
    expect(row.token).toMatch(/^[a-f0-9]{64}$/);
    expect(row.triggered_by).toBe('portal_satisfaction');
    // Routed by the shared resolver — Parrish, not the default office.
    expect(row.location_id).toBe('parrish');
    expect(r.reviewUrl).toBe(`https://portal.test/api/rate/${row.token}/go`);

    // ...and the text carries the tokenized link, never a bare g.page URL.
    const body = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(body).toContain(`https://portal.test/api/rate/${row.token}/go`);
    expect(body).not.toContain('g.page');
  });

  test('an uncertain provider result with a failed retry write stays held without promising an automatic retry', async () => {
    const state = installMock({ customers: [CUSTOMER] }, {
      onUpdate: (table, patch) => {
        if (table === 'review_requests' && patch.scheduled_for) throw new Error('retry queue unavailable');
      },
    });
    mockSendCustomerMessage.mockResolvedValueOnce({
      sent: false, deliveryOutcome: 'uncertain', retryable: true, code: 'PROVIDER_FAILURE',
    });

    const result = await ReviewService.sendGatedAsk({
      customerId: 'cust-1', templateId: 'friendly_ask', triggeredBy: 'admin', manageRetryVia: 'cron',
    });

    expect(result).toMatchObject({
      outcome: 'blocked',
      code: 'SMS_DELIVERY_UNCERTAIN',
      reason: expect.stringMatching(/may have occurred.*no automatic retry was queued/i),
      requestId: expect.any(String),
    });
    expect(result.outcome).not.toBe('deferred');
    expect(state.rows.review_requests).toHaveLength(1);
    expect(state.rows.review_requests[0]).toMatchObject({ status: 'pending' });
    expect(state.rows.review_requests[0].scheduled_for ?? null).toBeNull();
    expect(state.rows.sms_log).toHaveLength(1);
    expect(state.rows.sms_log[0]).toMatchObject({ status: 'sending', message_type: 'review' });
    expect(JSON.parse(state.rows.sms_log[0].metadata)).toMatchObject({
      review_ask_reservation: true,
      review_request_id: state.rows.review_requests[0].id,
    });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('an uncertain send whose retry write succeeds but whose verification read fails stays held, never "error" (codex #4331 P2)', async () => {
    // Distinct from the test above: THIS time the scheduled_for write
    // succeeds normally (no onUpdate throw) — only the immediate
    // verification read that follows it fails. persistedReviewRetryAt used
    // to collapse that into the same null a genuinely-missing schedule
    // returns, so this branch reported outcome: 'error' — and the
    // satisfaction route does not treat 'error' as queued/held, so it could
    // hand the customer the bare Google review URL even though
    // processScheduled still owns the pending row and will text its
    // tokenized ask later (an untracked click followed by a second
    // solicitation).
    const state = installMock({ customers: [CUSTOMER] });
    const baseImpl = db.getMockImplementation();
    db.mockImplementation((tbl) => {
      const q = baseImpl(tbl);
      if (String(tbl).split(/\s+as\s+/i)[0] === 'review_requests') {
        const realFirst = q.first.bind(q);
        q.first = (...args) => {
          if (q.notNull.includes('scheduled_for') && q.equals.some(([k]) => k === 'id')) throw new Error('pg connection reset on verification read');
          return realFirst(...args);
        };
      }
      return q;
    });
    mockSendCustomerMessage.mockResolvedValueOnce({
      sent: false, deliveryOutcome: 'uncertain', retryable: true, code: 'PROVIDER_FAILURE',
    });

    const result = await ReviewService.sendGatedAsk({
      customerId: 'cust-1', templateId: 'friendly_ask', triggeredBy: 'portal_satisfaction', manageRetryVia: 'cron',
    });

    expect(result.outcome).not.toBe('error');
    expect(result).toMatchObject({ outcome: 'blocked', code: 'SMS_DELIVERY_UNCERTAIN' });
    // The write itself DID succeed — a real pending retry is queued.
    expect(state.rows.review_requests[0]).toMatchObject({ status: 'pending' });
    expect(state.rows.review_requests[0].scheduled_for).toBeTruthy();
  });

  test('canonicalTemplate renders the review_request sms_template with the reservice clause', async () => {
    // The satisfaction fold's mode (codex #3285 r5b): a bare null templateId
    // defaults to friendly_ask, which has no {reservice_line} variable —
    // canonicalTemplate forces the canonical template and records a NULL
    // template_key like create()-minted asks.
    const state = installMock({ customers: [CUSTOMER] });
    const r = await ReviewService.sendGatedAsk({
      customerId: 'cust-1', templateId: null, canonicalTemplate: true,
      triggeredBy: 'portal_satisfaction', skipLegacyFollowup: true,
    });

    expect(r.outcome).toBe('sent');
    const row = state.rows.review_requests[0];
    expect(row.template_key ?? null).toBeNull();
    const body = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(body).toContain(`https://portal.test/api/rate/${row.token}/go`);
    expect(body).toContain('Free re-service: portal.test/rs/x');
  });

  test('skipLegacyFollowup keeps the fold from adding a Day-3 touch', async () => {
    let state = installMock({ customers: [CUSTOMER] });
    await ReviewService.sendGatedAsk({ customerId: 'cust-1', templateId: 'friendly_ask' });
    // An admin one-off still gets the legacy follow-up.
    expect(state.rows.review_requests[0].followup_sent).toBe(false);

    state = installMock({ customers: [CUSTOMER] });
    await ReviewService.sendGatedAsk({
      customerId: 'cust-1', templateId: 'friendly_ask', skipLegacyFollowup: true,
    });
    expect(state.rows.review_requests[0].followup_sent).toBe(true);
  });

  test('the customer address decides the profile, not the default office', async () => {
    // Downtown Sarasota — the case straight-line distance used to send to the
    // Bradenton profile.
    const state = installMock({
      customers: [{ ...CUSTOMER, city: 'Sarasota', zip: '34236', latitude: 27.336, longitude: -82.545 }],
    });
    await ReviewService.sendGatedAsk({ customerId: 'cust-1', templateId: 'friendly_ask' });
    expect(state.rows.review_requests[0].location_id).toBe('sarasota');
  });

  test('staffComposer=true (Quick Links SMS) skips cadence, 3-in-180 cap, 30d cooldown, 72h spacing, and click guard while keeping opt-out, already-reviewed, in-flight locks, and email hard-stop', async () => {
    const ClickGuard = require('../services/review-click-guard');
    const Dispatch = require('../services/review-ask-dispatch');
    const clickSpy = jest.spyOn(ClickGuard, 'touchSuppressedByClick').mockResolvedValue(true);
    const dispatchSpy = jest.spyOn(Dispatch, 'dispatchReviewAsk').mockImplementation(async (_cid, fn) => fn());
    const emailSpy = jest.spyOn(ReviewService, '_sendOutreachEmail').mockResolvedValue({ ok: true, sent: true, requestId: 'rr-email-1' });
    try {
      // Active cadence + 3 asks in last 10 days + click guard returning true -> staffComposer STILL sends SMS
      installMock({
        customers: [{ ...CUSTOMER, email: 'sam@example.com' }],
        notification_prefs: [{ customer_id: 'cust-1', review_request: true, sms_enabled: true, email_enabled: true }],
        review_sequences: [{ id: 'seq-1', customer_id: 'cust-1', status: 'active' }],
        review_requests: [
          sentAsk({ id: 'a1', created_at: daysAgo(2), sms_sent_at: daysAgo(2) }),
          sentAsk({ id: 'a2', created_at: daysAgo(5), sms_sent_at: daysAgo(5) }),
          sentAsk({ id: 'a3', created_at: daysAgo(9), sms_sent_at: daysAgo(9) }),
        ],
      });
      const sent = await ReviewService.sendGatedAsk({
        customerId: 'cust-1', channel: 'sms', triggeredBy: 'admin', strictChannel: true, staffComposer: true,
      });
      expect(sent.outcome).toBe('sent');
      expect(clickSpy).not.toHaveBeenCalled();
      expect(dispatchSpy).toHaveBeenCalledWith('cust-1', expect.any(Function), { skipSpacing: true });

      // Email review asks stay blocked even with staffComposer=true (owner 2026-12-21)
      const emailBlocked = await ReviewService.sendGatedAsk({
        customerId: 'cust-1', channel: 'email', triggeredBy: 'admin', strictChannel: true, staffComposer: true,
      });
      expect(emailBlocked).toMatchObject({ outcome: 'blocked', reason: 'email_review_requests_disabled' });
      expect(emailSpy).not.toHaveBeenCalled();

      // Opted-out customer is STILL blocked
      installMock({
        customers: [{ ...CUSTOMER, email: 'sam@example.com' }],
        notification_prefs: [{ customer_id: 'cust-1', review_request: true, sms_enabled: false, email_enabled: true }],
      });
      const optedOut = await ReviewService.sendGatedAsk({
        customerId: 'cust-1', channel: 'sms', triggeredBy: 'admin', strictChannel: true, staffComposer: true,
      });
      expect(optedOut).toMatchObject({ outcome: 'blocked', reason: 'opted_out' });

      // Already-reviewed customer is STILL blocked
      installMock({
        customers: [{ ...CUSTOMER, email: 'sam@example.com', has_left_google_review: true }],
        notification_prefs: [{ customer_id: 'cust-1', review_request: true, sms_enabled: true, email_enabled: true }],
      });
      const reviewed = await ReviewService.sendGatedAsk({
        customerId: 'cust-1', channel: 'sms', triggeredBy: 'admin', strictChannel: true, staffComposer: true,
      });
      expect(reviewed).toEqual({ outcome: 'already_reviewed' });

      // Busy lock is STILL enforced
      lockState.held = true;
      installMock({
        customers: [{ ...CUSTOMER, email: 'sam@example.com' }],
        notification_prefs: [{ customer_id: 'cust-1', review_request: true, sms_enabled: true, email_enabled: true }],
      });
      const busy = await ReviewService.sendGatedAsk({
        customerId: 'cust-1', channel: 'sms', triggeredBy: 'admin', strictChannel: true, staffComposer: true,
      });
      expect(busy).toEqual({ outcome: 'concurrent' });
    } finally {
      lockState.held = false;
      clickSpy.mockRestore();
      dispatchSpy.mockRestore();
      emailSpy.mockRestore();
    }
  });
});

describe('livePortalReviewUrlFor', () => {
  test('returns the newest live token', async () => {
    installMock({
      customers: [CUSTOMER],
      review_requests: [
        sentAsk({ token: 'a'.repeat(64), expires_at: new Date(Date.now() + 86400000), created_at: daysAgo(3) }),
        sentAsk({ token: 'b'.repeat(64), expires_at: new Date(Date.now() + 86400000), created_at: daysAgo(1) }),
      ],
    });
    expect(await ReviewService.livePortalReviewUrlFor('cust-1'))
      .toBe(`https://portal.test/api/rate/${'b'.repeat(64)}/go`);
  });

  test('skips expired and already-redeemed tokens', async () => {
    installMock({
      customers: [CUSTOMER],
      review_requests: [
        sentAsk({ token: 'c'.repeat(64), expires_at: daysAgo(1) }),
        sentAsk({ token: 'd'.repeat(64), expires_at: new Date(Date.now() + 86400000), redirected_at: daysAgo(2) }),
        sentAsk({ token: 'e'.repeat(64), expires_at: new Date(Date.now() + 86400000), submitted_at: daysAgo(2) }),
      ],
    });
    expect(await ReviewService.livePortalReviewUrlFor('cust-1')).toBeNull();
  });

  test('skips legacy finalized rows (rated_at / status=rated, both redeemed fields null)', async () => {
    // A delivered legacy non-promoter ask can be finalized via rated_at or
    // status='rated' with redirected_at AND submitted_at both null — handing
    // that token out would bounce the customer to the already-submitted rate
    // page instead of Google (pre-push audit r4b).
    installMock({
      customers: [CUSTOMER],
      review_requests: [
        sentAsk({ token: 'f'.repeat(64), expires_at: new Date(Date.now() + 86400000), rated_at: daysAgo(2) }),
        sentAsk({ token: 'a'.repeat(64), expires_at: new Date(Date.now() + 86400000), status: 'rated', created_at: daysAgo(3) }),
      ],
    });
    expect(await ReviewService.livePortalReviewUrlFor('cust-1')).toBeNull();
  });

  test('a live legacy row with NULL status still surfaces (NOT IN is UNKNOWN on NULL)', async () => {
    installMock({
      customers: [CUSTOMER],
      review_requests: [
        sentAsk({ token: 'a'.repeat(64), expires_at: new Date(Date.now() + 86400000), status: null }),
      ],
    });
    expect(await ReviewService.livePortalReviewUrlFor('cust-1'))
      .toBe(`https://portal.test/api/rate/${'a'.repeat(64)}/go`);
  });

  test('never mints a token — a button render is not an ask', async () => {
    const state = installMock({ customers: [CUSTOMER] });
    expect(await ReviewService.livePortalReviewUrlFor('cust-1')).toBeNull();
    expect(state.rows.review_requests).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

// Portal Google review card + the /go click's stop (owner ruling 2026-09-29).
// Real ReviewService and real visit-completion-summary. The card offers ONLY a
// live tracked /go link (never a bare URL: an untracked tap would let an ask
// enrolled a moment later still text the customer); stopFutureAsks is what a
// tracked click does about every later-ask path it can reach, and the send-time
// click guard covers the rest.
describe('portal review card link + stopFutureAsks (real states)', () => {
  const { reviewCardLinkFor } = require('../services/portal-review-card');
  const Summary = require('../services/visit-completion-summary');
  const GO = (c) => `https://portal.test/api/rate/${c.repeat(64)}/go`;
  const live = (c, daysBack) => sentAsk({
    token: c.repeat(64), expires_at: new Date(Date.now() + 86400000), sms_sent_at: daysAgo(daysBack), followup_sent: true,
  });
  const queuedOneOff = () => sentAsk({
    id: 'rr-queued', status: 'pending', sms_sent_at: null, scheduled_for: new Date(Date.now() + 3600000),
    token: 'q'.repeat(64), expires_at: new Date(Date.now() + 86400000), followup_sent: false,
  });
  const seq = (over = {}) => ({ id: 'seq-1', customer_id: 'cust-1', status: 'active', service_record_id: null, ...over });
  const summaryRows = () => ({
    service_records: [{ id: 'rec-1', customer_id: 'cust-1', status: 'completed', service_date: new Date().toISOString().slice(0, 10) }],
    visit_completion_packet_items: [{ packet_id: 'pkt-1', service_record_id: 'rec-1' }],
    visit_completion_packets: [{ id: 'pkt-1', visit_id: 'v-1' }],
    service_visits: [{ id: 'v-1', customer_id: 'cust-1' }],
    visit_effects: [{ visit_id: 'v-1', effect_type: 'completion_email', status: 'unknown_delivery' }],
  });
  const seqRow = (state, id = 'seq-1') => state.rows.review_sequences.find((r) => r.id === id);

  describe('the card link is tracked-only', () => {
    test('a live delivered token: its /go link, whatever else is pending (cooldown / cap / cadence / queued)', async () => {
      installMock({ customers: [CUSTOMER], review_requests: [live('a', 5), queuedOneOff()], review_sequences: [seq()] });
      expect(await reviewCardLinkFor('cust-1')).toBe(GO('a'));
    });

    test('no live token: NO link — the bare office URL is never offered, not even when nothing is pending (the completion race)', async () => {
      installMock({ customers: [CUSTOMER], review_requests: [] });
      expect(await reviewCardLinkFor('cust-1')).toBeNull();
      installMock({ customers: [CUSTOMER], review_requests: [queuedOneOff()] });
      expect(await reviewCardLinkFor('cust-1')).toBeNull();
    });

    test('review opt-out (notification_prefs.review_request = false) hides the card; SMS-off does not', async () => {
      installMock({ customers: [CUSTOMER], review_requests: [live('a', 5)], notification_prefs: [{ customer_id: 'cust-1', review_request: false }] });
      expect(await reviewCardLinkFor('cust-1')).toBeNull();
      installMock({ customers: [CUSTOMER], review_requests: [live('a', 5)], notification_prefs: [{ customer_id: 'cust-1', review_request: true, sms_enabled: false }] });
      expect(await reviewCardLinkFor('cust-1')).toBe(GO('a'));
    });

    test('a card tap through /go is recorded and suppresses an ask enrolled AFTER it (the late enrollment the bare URL let through)', async () => {
      const state = installMock({
        customers: [CUSTOMER], service_records: [{ id: 'rec-1', customer_id: 'cust-1', status: 'completed', service_date: daysAgo(1).toISOString().slice(0, 10) }],
        review_requests: [live('a', 0)],
      });
      const ClickGuard = require('../services/review-click-guard');
      state.rows.review_requests[0].redirected_at = new Date(); // what /go stamps
      state.rows.review_requests.push(queuedOneOff());
      expect(await ClickGuard.askSuppressedByClick({ ...queuedOneOff(), service_record_id: 'rec-1', created_at: new Date() })).toBe(true);
    });

    test('GATE_REVIEW_DIRECT_LINK off: livePortalReviewUrlFor is the /rate page, the card is still the /go URL', async () => {
      mockGates.reviewDirectLink = false;
      installMock({ customers: [CUSTOMER], review_requests: [live('a', 5)] });
      expect(await ReviewService.livePortalReviewUrlFor('cust-1')).toBe(`https://portal.test/rate/${'a'.repeat(64)}`);
      expect(await reviewCardLinkFor('cust-1')).toBe(GO('a'));
    });
  });

  describe('what a tracked click stops', () => {
    test.each([
      ['cooldown + queued', [live('a', 5), queuedOneOff()]],
      ['at_cap + queued', [live('a', 150), live('b', 120), live('c', 90), queuedOneOff()]],
    ])('%s: one click supersedes the queued ask', async (_n, rows) => {
      const state = installMock({ customers: [CUSTOMER], review_requests: rows });
      expect(await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' })).toEqual({ stopped: true, outstanding: [] });
      expect(state.rows.review_requests.find((r) => r.id === 'rr-queued').status).toBe('suppressed');
    });

    test('in_cadence + a queued one-off: one click stops the cadence AND the queued ask', async () => {
      const state = installMock({ customers: [CUSTOMER], review_sequences: [seq()], review_requests: [live('a', 2), queuedOneOff()] });
      await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
      expect(seqRow(state)).toMatchObject({ status: 'stopped', stop_reason: 'clicked', next_run_at: null });
      expect(state.rows.review_requests.find((r) => r.id === 'rr-queued').status).toBe('suppressed');
    });

    test('a /go click stops only cadences whose REMAINING steps are all asks; one with a later private check-in stays active', async () => {
      const askCheckin = JSON.stringify([{ day: 0, templateKey: 'friendly_ask' }, { day: 3, templateKey: 'resolution_check' }]);
      const asksOnly = JSON.stringify([{ day: 0, templateKey: 'friendly_ask' }, { day: 3, templateKey: 'soft_reminder' }]);
      let state = installMock({ customers: [CUSTOMER], review_sequences: [seq({ plan: askCheckin, current_step: 0 })], review_requests: [live('a', 2)] });
      await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
      expect(seqRow(state)).toMatchObject({ status: 'active' });

      state = installMock({ customers: [CUSTOMER], review_sequences: [seq({ plan: asksOnly, current_step: 0 })], review_requests: [live('a', 2)] });
      await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
      expect(seqRow(state)).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });

      // Past the check-in only an ask remains: it stops.
      state = installMock({ customers: [CUSTOMER], review_sequences: [seq({ plan: askCheckin.replace('resolution_check', 'soft_reminder'), current_step: 1 })], review_requests: [live('a', 2)] });
      await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
      expect(seqRow(state).status).toBe('stopped');
    });

    test('a parked series final (deferred) is stopped', async () => {
      const state = installMock({ customers: [CUSTOMER], review_sequences: [seq({ status: 'deferred' })], review_requests: [live('a', 2)] });
      await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
      expect(seqRow(state)).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });
    });

    test('a due Day-3 follow-up is marked handled', async () => {
      const state = installMock({
        customers: [CUSTOMER],
        review_requests: [sentAsk({ id: 'rr-legacy', status: 'sent', sms_sent_at: daysAgo(1), followup_sent: false, token: 'a'.repeat(64), expires_at: new Date(Date.now() + 86400000) })],
      });
      await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
      expect(state.rows.review_requests[0]).toMatchObject({ followup_sent: true });
    });

    describe('outreach PARKED for summary recovery (visit_summary_bounced)', () => {
      const parkedWorld = (extra = {}) => ({
        customers: [CUSTOMER], ...summaryRows(),
        review_sequences: [seq({ status: 'active', service_record_id: 'rec-1', current_step: 1, next_run_at: new Date(Date.now() + 3600000) })],
        review_requests: [live('a', 2)], ...extra,
      });

      test('park -> card -> click -> resume: the card is the tracked link, and after the click the recovery can neither resume nor re-enroll', async () => {
        const state = installMock(parkedWorld());
        expect((await Summary.parkVisitReviewOutreach('pkt-1', db)).parked).toBeGreaterThan(0);
        expect(seqRow(state)).toMatchObject({ status: 'stopped', stop_reason: 'visit_summary_bounced' });
        expect(await reviewCardLinkFor('cust-1')).toBe(GO('a'));

        await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
        expect(seqRow(state)).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });
        expect(await Summary.resumeVisitReviewOutreach('pkt-1', db)).toBe(0);
        expect(await ReviewService._priorSequenceForRecord('rec-1')).toBeTruthy(); // a fresh enrollment is refused
      });

      test('control: without the click the parked cadence really does resume', async () => {
        const state = installMock(parkedWorld());
        await Summary.parkVisitReviewOutreach('pkt-1', db);
        expect(await Summary.resumeVisitReviewOutreach('pkt-1', db)).toBe(1);
        expect(seqRow(state).status).toBe('active');
      });
    });
  });

  describe('an ask RESERVED for send (sms_log review_ask_reservation still sending)', () => {
    const reservedWorld = () => ({
      customers: [CUSTOMER],
      review_requests: [live('a', 5), { ...queuedOneOff(), scheduled_for: new Date(Date.now() - 60000) }],
      sms_log: [{ id: 'sms-1', status: 'sending', metadata: { review_ask_reservation: true, review_request_id: 'rr-queued' } }],
    });

    test('a click that finds the reservation still active stops everything else but reports NOT stopped', async () => {
      const state = installMock(reservedWorld());
      const out = await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked' });
      expect(out).toEqual({ stopped: false, outstanding: ['reserved_send'] });
      expect(state.rows.review_requests.find((r) => r.id === 'rr-queued').status).toBe('pending'); // not superseded
    });

    test('a click DURING the send waits for the dispatcher lock, then (after the send commits) stops the follow-up and reports stopped', async () => {
      const state = installMock(reservedWorld());
      lockState.held = true;
      setTimeout(() => {
        Object.assign(state.rows.review_requests.find((r) => r.id === 'rr-queued'), { status: 'sent', sms_sent_at: new Date(), followup_sent: false });
        state.rows.sms_log[0].status = 'sent';
        lockState.held = false;
      }, 350);
      const started = Date.now();
      const out = await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked', lockWaitMs: 3000 });
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(out).toEqual({ stopped: true, outstanding: [] });
      expect(state.rows.review_requests.find((r) => r.id === 'rr-queued')).toMatchObject({ status: 'sent', followup_sent: true });
    });

    test('a lock that never frees fails closed with lock_timeout and changes nothing', async () => {
      const state = installMock({ ...reservedWorld(), review_sequences: [seq()] });
      lockState.held = true;
      const out = await ReviewService.stopFutureAsks('cust-1', { reason: 'clicked', lockWaitMs: 300 });
      expect(out).toEqual({ stopped: false, outstanding: ['lock_timeout'] });
      expect(seqRow(state).status).toBe('active');
    });
  });
});
