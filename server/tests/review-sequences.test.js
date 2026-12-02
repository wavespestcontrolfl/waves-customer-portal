// Cadence-engine behavior: start → advance → auto-stop on review → complete.
const mockSendCustomerMessage = jest.fn(async () => ({ sent: true, deliveryOutcome: 'accepted', auditLogId: 'audit-1' }));
const mockEmailSendTemplate = jest.fn(async () => ({ sent: true, message: { id: 'em-1' } }));
const mockRenderSmsTemplate = jest.fn((...args) => jest.requireActual('../services/sms-template-renderer').renderSmsTemplate(...args));
jest.mock('../services/sms-template-renderer', () => ({ renderSmsTemplate: (...args) => mockRenderSmsTemplate(...args) }));

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/visit-completion-packets', () => ({
  enrollVisitCompletionReview: jest.fn(),
  enrollVisitCompletionReviewForInvoice: jest.fn(),
}));
// Mutable gate flags for the 2026-07-30 revamp tests (post-service auto-enroll
// + direct Google link). Both default OFF = pre-rollout behavior.
const mockGates = { reviewSequences: false, reviewDirectLink: false };
jest.mock('../config/feature-gates', () => ({
  isEnabled: (g) => !!mockGates[g],
  // GATE_REVIEW_ASK_AFTER_REPORT: the call-time reader, driven by the same flags object.
  reviewAskAfterReportLive: () => mockGates.reviewAskAfterReport === true,
  reviewYearlyAskLive: () => mockGates.reviewYearlyAsk === true,
  // GATE_REVIEW_ASK_RESULTS_VISIT: the call-time reader, driven by the same flags object.
  reviewAskResultsVisitLive: () => mockGates.reviewAskResultsVisit === true,
  reviewAskDay0CommsLive: () => mockGates.reviewAskDay0Comms === true,
  gates: mockGates,
}));
// Personalized-ask drafter (own suite: review-ask-drafter.test.js). Default
// null = template path, matching the gate-off production posture.
const mockDraftAskBody = jest.fn(async () => null);
const mockDraftEmailIntro = jest.fn(async () => null);
const mockDraftTechVoice = jest.fn(async () => null);
const mockHoldIfRecentFriction = jest.fn(async () => false);
// The review-ask payment hold, stood in for in every test (askHold itself
// runs for real): no hold unless a test says otherwise.
let mockPaymentHold;
jest.mock('../services/review-ask-drafter', () => ({
  // The real verifiers: the send path re-checks a reused older draft with them.
  verifyDraftBody: jest.requireActual('../services/review-ask-drafter').verifyDraftBody,
  verifyEmailIntro: jest.requireActual('../services/review-ask-drafter').verifyEmailIntro,
  HeldTouch: jest.requireActual('../services/review-ask-drafter').HeldTouch,
  draftAskBody: (...a) => mockDraftAskBody(...a),
  draftEmailIntro: (...a) => mockDraftEmailIntro(...a),
  draftTechVoice: (...a) => mockDraftTechVoice(...a),
  holdIfRecentFriction: (...a) => mockHoldIfRecentFriction(...a),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The per-customer send lock needs a real pool; its own suite covers it.
jest.mock('../utils/cron-lock', () => {
  const context = new (require('async_hooks').AsyncLocalStorage)();
  return {
    runExclusive: async (key, fn) => {
      (global.__reviewLockKeys = global.__reviewLockKeys || []).push(key);
      if (context.getStore()?.has(key)) return fn();
      const held = global.__reviewLockHeld = global.__reviewLockHeld || new Set();
      if (held.has(key)) return { skipped: true, reason: 'lease_held' };
      held.add(key);
      try { return await context.run(new Set([...(context.getStore() || []), key]), fn); }
      finally { held.delete(key); }
    },
    wasLockSkipped: result => result?.skipped === true,
  };
});
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: (...a) => mockSendCustomerMessage(...a) }));
jest.mock('../services/email-template-library', () => ({ sendTemplate: (...a) => mockEmailSendTemplate(...a) }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (url) => url), existingShortUrlFor: async () => null, allShortUrlsFor: async () => [] }));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: () => 'https://portal.test' }));
jest.mock('../services/customer-contact', () => ({
  // Honor explicit null/'' so tests can model a customer missing a channel.
  // service_contact_email models a service contact who is NOT the account
  // holder (email-intro identity-guard tests) — same pattern as the phone.
  getServiceContact: (c) => ({
    phone: c.phone !== undefined ? c.phone : '+19410000000',
    email: c.service_contact_email !== undefined
      ? c.service_contact_email
      : (c.email !== undefined ? c.email : 'x@y.com'),
    name: c.first_name || 'Stan',
  }),
  // The SMS resolver mirrors getServiceContact in these fixtures (no
  // service-contact phones are modeled, so gating never diverges).
  getServiceContactSmsRecipient: (c) => ({
    // service_contact_phone models a consented service contact who is NOT the
    // account holder (recipient-identity guard tests).
    phone: c.service_contact_phone !== undefined
      ? c.service_contact_phone
      : (c.phone !== undefined ? c.phone : '+19410000000'),
    email: c.email !== undefined ? c.email : 'x@y.com',
    name: c.first_name || 'Stan',
  }),
  firstNameFrom: (v) => String(v == null ? '' : v).trim().split(/\s+/)[0] || '',
  // The review text's trust level keys on the resolved recipient's role (codex #6363 r33).
  isServiceContactRole: jest.requireActual('../services/customer-contact').isServiceContactRole,
}));

const db = require('../models/db');
// Passthrough transaction: the callback gets the db fn itself, which routes
// to whichever mock is currently installed (no rollback semantics — tests
// assert outcomes, not isolation).
db.transaction = async (fn) => fn(db);
const ReviewService = require('../services/review-request');

function valueFor(row, column) { return row[String(column).split('.').pop()]; }

function makeMock(initial = {}, opts = {}) {
  const state = { rows: { customers: [], review_sequences: [], review_requests: [], notification_prefs: [], google_reviews: [], scheduled_services: [], activity_log: [], ...initial } };
  const throwUpdateFor = new Set(opts.throwUpdateFor || []);
  // Fail one specific SELECT: a predicate over the built query (table,
  // equals/ops/raws/selected) so a test can break a single lookup and leave
  // the rest of the runner alone.
  const throwSelectWhen = typeof opts.throwSelectWhen === 'function' ? opts.throwSelectWhen : null;
  const throwDeleteFor = new Set(opts.throwDeleteFor || []);
  function filtered(q) {
    let rows = q.matchNone ? [] : [...(state.rows[q.table] || [])];
    rows = rows.filter((r) => q.equals.every(([k, v]) => valueFor(r, k) === v));
    rows = rows.filter((r) => q.notEquals.every(([k, v]) => valueFor(r, k) !== v));
    rows = rows.filter((r) => q.notNull.every((k) => valueFor(r, k) != null));
    rows = rows.filter((r) => q.nulls.every((k) => valueFor(r, k) == null));
    rows = rows.filter((r) => q.ins.every(([k, vs]) => vs.includes(valueFor(r, k))));
    rows = rows.filter((r) => q.notIns.every(([k, vs]) => !vs.includes(valueFor(r, k))));
    rows = rows.filter((r) => q.ops.every(([k, op, v]) => {
      const l = valueFor(r, k); if (l == null) return false;
      return op === '>=' ? l >= v : op === '<=' ? l <= v : op === '>' ? l > v : op === '<' ? l < v : l === v;
    }));
    if (q.greatest) {
      const since = new Date(q.greatest.since).getTime();
      rows = rows.filter(r => Math.max(...q.greatest.columns.map(column => {
        const value = valueFor(r, column);
        return value ? new Date(value).getTime() : 0;
      })) > since);
    }
    if (q.followupRetryAt) rows = rows.filter(r => !r.followup_next_attempt_at || new Date(r.followup_next_attempt_at) <= q.followupRetryAt);
    if (q.order) { const [k, d] = q.order; rows.sort((a, b) => { const av = valueFor(a, k), bv = valueFor(b, k); if (av === bv) return 0; const x = av > bv ? 1 : -1; return d === 'desc' ? -x : x; }); }
    return q.limitValue ? rows.slice(0, q.limitValue) : rows;
  }
  function make(tbl) {
    const t = String(tbl).split(/\s+as\s+/i)[0];
    const q = {
      table: t, equals: [], notEquals: [], notNull: [], nulls: [], ops: [], ins: [], notIns: [], raws: [], greatest: null, order: null, limitValue: null,
      where(a, op, v) {
        if (typeof a === 'function') { a.call(this, this); return this; } // knex passes the builder as both `this` and the argument
        if (a && typeof a === 'object') { Object.entries(a).forEach(([k, val]) => this.equals.push([k, val])); return this; }
        if (arguments.length === 3) { if (op === '!=') this.notEquals.push([a, v]); else this.ops.push([a, op, v]); return this; }
        this.equals.push([a, op]); return this;
      },
      orWhere() { return this; },
      orWhereRaw() { return this; },
      orWhereNull() { return this; },
      whereRaw(sql, bindings) {
        this.raws.push(sql);
        if (sql.includes('is_callback IS DISTINCT FROM true')) this.notEquals.push(['is_callback', true]);
        if (sql.includes("followup_next_attempt_at")) this.followupRetryAt = bindings[0];
        const greatest = sql.match(/GREATEST\(([^)]+)\) > \?/);
        if (greatest && bindings?.length) {
          this.greatest = { columns: greatest[1].split(',').map(column => column.trim()), since: bindings[0] };
        }
        return this;
      },
      whereNot(c, v) { this.notEquals.push([c, v]); return this; },
      whereIn(c, vs) { this.ins.push([c, vs]); return this; },
      whereNotIn(c, vs) { this.notIns.push([c, vs]); return this; },
      whereNotNull(c) { this.notNull.push(c); return this; },
      // processScheduled's soft-deleted-customer subqueries: fixture customers are
      // never deleted, so EXISTS matches nothing and NOT EXISTS everything.
      whereExists() { this.matchNone = true; return this; },
      whereNotExists() { return this; },
      forUpdate() { return this; },
      skipLocked() { return this; },
      whereNull(c) { this.nulls.push(c); return this; },
      leftJoin() { return this; }, joinRaw() { return this; }, select(...cols) { this.selected = cols; return this; },
      orderBy(c, d = 'asc') { this.order = [c, d]; return this; },
      orderByRaw() { return this; }, groupBy() { return this; }, groupByRaw() { return this; },
      limit(n) { this.limitValue = n; return this; },
      async first() { if (opts.onFirst) opts.onFirst(this.table, this, state); return filtered(this)[0] || null; },
      count() { return { first: async () => ({ count: String(filtered(this).length), c: String(filtered(this).length) }) }; },
      insert(row) {
        if (!state.rows[this.table]) state.rows[this.table] = [];
        if (opts.onInsert) { const veto = opts.onInsert(this.table, row, state); if (veto) return { returning: async () => { throw veto; } }; }
        const inserted = { id: row.id || `${this.table}-${state.rows[this.table].length + 1}`, ...row };
        state.rows[this.table].push(inserted);
        return { returning: async () => [inserted] };
      },
      async update(patch) { if (opts.onUpdate) opts.onUpdate(this.table, patch, state); if (throwUpdateFor.has(this.table)) throw new Error('pg blip on update'); const rows = filtered(this); rows.forEach((r) => Object.assign(r, patch)); return rows.length; },
      async del() { if (throwDeleteFor.has(this.table)) throw new Error('pg blip on delete'); if (opts.onDelete) opts.onDelete(this.table, this, state); const rows = filtered(this); const arr = state.rows[this.table] || []; rows.forEach((r) => { const i = arr.indexOf(r); if (i >= 0) arr.splice(i, 1); }); return rows.length; },
      then(res, rej) {
        if (throwSelectWhen && throwSelectWhen(this)) {
          return Promise.reject(new Error('pg blip on select')).then(res, rej);
        }
        return Promise.resolve(filtered(this)).then(res, rej);
      },
    };
    return q;
  }
  const conn = jest.fn(make);
  conn.__state = state;
  return conn;
}

beforeEach(() => {
  mockSendCustomerMessage.mockReset().mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', auditLogId: 'audit-1' });
  mockEmailSendTemplate.mockClear();
  mockRenderSmsTemplate.mockReset().mockImplementation((...args) => jest.requireActual('../services/sms-template-renderer').renderSmsTemplate(...args));
  mockGates.reviewSequences = false;
  mockGates.reviewDirectLink = false;
  mockGates.reviewAskAfterReport = false;
  mockGates.reviewYearlyAsk = false;
  mockGates.reviewAskResultsVisit = false;
  mockDraftAskBody.mockReset().mockResolvedValue(null);
  mockDraftEmailIntro.mockReset().mockResolvedValue(null);
  mockDraftTechVoice.mockReset().mockResolvedValue(null);
  mockHoldIfRecentFriction.mockReset().mockResolvedValue(false);
  const Holds = require('../services/review-ask-holds');
  mockPaymentHold?.mockRestore();
  mockPaymentHold = jest.spyOn(Holds, 'paymentHold').mockResolvedValue(null);
  delete mockGates.reviewAskTechVoice;
  delete mockGates.reviewAskDay0Comms;
});

describe('review sequences — cadence engine', () => {
  test('startReviewSequence fires step 0, advances to step 1, and records the touch', async () => {
    const mock = makeMock({
      customers: [{ id: 'cust-1', first_name: 'Stan', last_name: 'S', nearest_location_id: 'bradenton' }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.startReviewSequence({ customerId: 'cust-1', serviceType: 'pest control', techName: 'Adam', startedBy: 'admin-1' });

    expect(result.started).toBe(true);
    expect(result.sequence.current_step).toBe(1);
    expect(result.sequence.touches_sent).toBe(1);
    expect(result.sequence.status).toBe('active');

    // One SMS touch went out via the messaging middleware.
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage.mock.calls[0][0]).toMatchObject({ channel: 'sms', purpose: 'review_request', customerId: 'cust-1' });

    // The touch is recorded in review_requests with channel + template + sequence linkage,
    // and marked followup_sent so the legacy Day-3 auto-followup skips it.
    const touch = mock.__state.rows.review_requests[0];
    expect(touch).toMatchObject({ channel: 'sms', template_key: 'day0_ask', sequence_step: 0, followup_sent: true, status: 'sent' });
    expect(touch.sequence_id).toBe(result.sequence.id);
  });

  test('a sequence auto-stops (no send) once the customer has left a review', async () => {
    const mock = makeMock({
      customers: [{ id: 'cust-2', first_name: 'Mae', last_name: 'R', has_left_google_review: true, nearest_location_id: 'venice' }],
      review_sequences: [{
        id: 'seq-2', customer_id: 'cust-2', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 5 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    const seq = mock.__state.rows.review_sequences[0];
    expect(seq.status).toBe('stopped');
    expect(seq.stop_reason).toBe('reviewed');
  });

  test('a cadence stops after the customer submits private feedback (no further asks)', async () => {
    const mock = makeMock({
      customers: [{ id: 'f1', first_name: 'Fee', last_name: 'D', phone: '+19410000020', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seqF', customer_id: 'f1', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 4 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
      // The Day-0 touch was submitted as a detractor (score, no Google redirect,
      // no has_left_google_review / google_reviews row).
      review_requests: [{ id: 'rrF', sequence_id: 'seqF', customer_id: 'f1', channel: 'sms', sms_sent_at: new Date(Date.now() - 3 * 86400000), submitted_at: new Date(Date.now() - 2 * 86400000), score: 4, category: 'detractor' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    const seq = mock.__state.rows.review_sequences[0];
    expect(seq.status).toBe('stopped');
    expect(seq.stop_reason).toBe('responded');
  });

  test('a cadence stops once the lifetime 3-ask cap is reached', async () => {
    const mock = makeMock({
      customers: [{ id: 'cap1', first_name: 'Max', last_name: 'A', phone: '+19410000030', nearest_location_id: 'venice' }],
      review_sequences: [{
        id: 'seqCap', customer_id: 'cap1', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 4 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
      // 3 delivered review asks already exist inside the 180-day cap window
      // (e.g. 2 prior + the cadence Day-0). Use dates relative to now so the
      // oldest ask does not age past the rolling 180-day cap window.
      review_requests: [
        { customer_id: 'cap1', channel: 'sms', sms_sent_at: new Date(Date.now() - 30 * 86400000) },
        { customer_id: 'cap1', channel: 'sms', sms_sent_at: new Date(Date.now() - 20 * 86400000) },
        { customer_id: 'cap1', sequence_id: 'seqCap', channel: 'sms', sms_sent_at: new Date(Date.now() - 4 * 86400000) },
      ],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('capped');
  });

  test('stopReviewSequence reaches a parked (deferred) series final, leaves a redeeming lease alone (codex #4140 r18 P2)', async () => {
    const mock = makeMock({
      review_sequences: [
        { id: 'seqParked', customer_id: 'p1', status: 'deferred', next_run_at: new Date(Date.now() + 30 * 60000), plan: JSON.stringify([{ channel: 'sms' }]), current_step: 0 },
        { id: 'seqLease', customer_id: 'p2', status: 'redeeming', next_run_at: null, plan: JSON.stringify([{ channel: 'sms' }]), current_step: 0 },
        { id: 'seqActive', customer_id: 'p3', status: 'active', next_run_at: new Date(), plan: JSON.stringify([{ channel: 'sms' }]), current_step: 0 },
      ],
    });
    db.mockImplementation(mock);

    expect(await ReviewService.stopReviewSequence('seqParked')).toEqual({ stopped: true });
    expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'stopped', stop_reason: 'manual', next_run_at: null });
    expect(await ReviewService.stopReviewSequence('seqLease')).toEqual({ stopped: false });
    expect(mock.__state.rows.review_sequences[1].status).toBe('redeeming');
    expect(await ReviewService.stopReviewSequence('seqActive')).toEqual({ stopped: true });
    // A stopped parked row no longer reads as an enrollment on the Reviews page.
    expect(await ReviewService.getActiveSequencesForCustomers(['p1', 'p2', 'p3'])).toEqual(expect.objectContaining({ p2: expect.anything() }));
    expect(Object.keys(await ReviewService.getActiveSequencesForCustomers(['p1', 'p2', 'p3']))).toEqual(['p2']);
  });

  test('getActiveSequencesForCustomers promises no tick for an active row the runner will retire as stale (codex #4140 r24 P2)', async () => {
    const mock = makeMock({
      review_sequences: [
        { id: 'seqStale', customer_id: 's1', status: 'active', next_run_at: new Date(Date.now() - 8 * 86400000), plan: JSON.stringify([{ channel: 'sms' }]), current_step: 0 },
        { id: 'seqLate', customer_id: 's2', status: 'active', next_run_at: new Date(Date.now() - 60 * 60000), plan: JSON.stringify([{ channel: 'sms' }]), current_step: 0 },
      ],
    });
    db.mockImplementation(mock);

    const map = await ReviewService.getActiveSequencesForCustomers(['s1', 's2']);
    expect(map.s1).toMatchObject({ staleRetire: true, nextSendTickAt: null });
    expect(map.s2.staleRetire).toBe(false);
    expect(map.s2.nextSendTickAt).toBeTruthy();
  });

  test('a cadence stops on a non-promoter draft score tap (no submit)', async () => {
    const mock = makeMock({
      customers: [{ id: 'lo1', first_name: 'Lo', last_name: 'W', phone: '+19410000031', nearest_location_id: 'parrish' }],
      review_sequences: [{
        id: 'seqLo', customer_id: 'lo1', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 4 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
      // Day-0 touch: a detractor tapped score 3 but never hit submit (no submitted_at).
      review_requests: [{ id: 'rrLo', sequence_id: 'seqLo', customer_id: 'lo1', channel: 'sms', sms_sent_at: new Date(Date.now() - 3 * 86400000), score: 3, category: 'detractor' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('responded');
  });

  test('the final email step completes the sequence', async () => {
    const mock = makeMock({
      customers: [{ id: 'cust-3', first_name: 'Lee', last_name: 'P', email: 'lee@x.com', nearest_location_id: 'sarasota' }],
      // Email fails closed without a prefs row, so model the backfilled row.
      notification_prefs: [{ customer_id: 'cust-3', review_request: true, email_enabled: true, sms_enabled: true }],
      review_sequences: [{
        id: 'seq-3', customer_id: 'cust-3', status: 'active', current_step: 2, touches_sent: 2,
        plan: JSON.stringify([
          { day: 0, channel: 'sms', templateKey: 'friendly_ask' },
          { day: 3, channel: 'sms', templateKey: 'soft_reminder' },
          { day: 7, channel: 'email', templateKey: 'final_nudge' },
        ]),
        started_at: new Date(Date.now() - 8 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockEmailSendTemplate).toHaveBeenCalledTimes(1);
    expect(mockEmailSendTemplate.mock.calls[0][0]).toMatchObject({ templateKey: 'review_request_email', to: 'lee@x.com' });
    expect(out.completed).toBe(1);
    const seq = mock.__state.rows.review_sequences[0];
    expect(seq.status).toBe('completed');
    expect(seq.stop_reason).toBe('completed');
  });

  test('manual SMS send with no template defaults to the friendly ask (audit P1)', async () => {
    const mock = makeMock({ customers: [{ id: 'm1', first_name: 'Stan', last_name: 'S', phone: '+19410000001', nearest_location_id: 'bradenton' }] });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: null, manageRetryVia: 'cron' });

    expect(out.ok).toBe(true);
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    // Body is the friendly-ask copy, not an empty/no_template failure.
    expect(mockSendCustomerMessage.mock.calls[0][0].body).toMatch(/share how it went/i);
    expect(mockSendCustomerMessage.mock.calls[0][0].body).not.toMatch(/google review/i);
    expect(mock.__state.rows.review_requests[0].template_key).toBe('friendly_ask');
  });

  test('a suppressed outreach ask does not enter the retry queue', async () => {
    const mock = makeMock({ customers: [{ id: 'suppressed-ask', first_name: 'Sam', phone: '+19410000001', nearest_location_id: 'bradenton' }] });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockResolvedValueOnce({
      sent: true, deliveryOutcome: 'not_sent', providerMessageId: 'template-disabled',
    });

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', manageRetryVia: 'cron',
    });

    expect(out).toMatchObject({ ok: false, blocked: true, terminal: true, code: 'template-disabled' });
    expect(mock.__state.rows.review_requests[0].status).toBe('suppressed');
    expect(mock.__state.rows.review_requests[0].scheduled_for ?? null).toBeNull();
    expect(mock.__state.rows.sms_log || []).not.toContainEqual(expect.objectContaining({ status: 'sending' }));
  });

  test('an SMS-opted-out customer who allows email gets the email touch instead of stalling', async () => {
    const mock = makeMock({
      customers: [{ id: 'm2', first_name: 'Eve', last_name: 'M', phone: '+19410000002', email: 'eve@x.com', nearest_location_id: 'venice' }],
      notification_prefs: [{ customer_id: 'm2', sms_enabled: false, email_enabled: true, review_request: true }],
    });
    db.mockImplementation(mock);

    // Intended channel is SMS (default Day-0 step), but SMS is opted out.
    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', manageRetryVia: 'sequence' });

    expect(out.ok).toBe(true);
    expect(out.channel).toBe('email');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockEmailSendTemplate).toHaveBeenCalledTimes(1);
    // Email touches are recorded under the email template for honest attribution.
    expect(mock.__state.rows.review_requests[0]).toMatchObject({ channel: 'email', template_key: 'review_request_email' });
  });

  test('start is blocked when the customer is at the 3-ask cap (counts both channels)', async () => {
    const mock = makeMock({
      customers: [{ id: 'm3', first_name: 'Cap', last_name: 'T', phone: '+19410000003', nearest_location_id: 'parrish' }],
      // 2 SMS asks + 1 email ask, all delivered INSIDE the rolling 180-day
      // window (the count is window-scoped in JS now, so the fixture must be
      // recent) — the cap counts review_requests across channels, not just
      // sms_log.
      review_requests: [
        { customer_id: 'm3', channel: 'sms', sms_sent_at: new Date(Date.now() - 90 * 86400000) },
        { customer_id: 'm3', channel: 'sms', sms_sent_at: new Date(Date.now() - 60 * 86400000) },
        { customer_id: 'm3', channel: 'email', sent_at: new Date(Date.now() - 45 * 86400000) },
      ],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.startReviewSequence({ customerId: 'm3', serviceType: 'pest control', techName: 'Adam' });
    expect(out.started).toBe(false);
    expect(out.reason).toBe('at_cap');
    expect(mock.__state.rows.review_sequences).toHaveLength(0);
  });

  test('an explicit "email" channel preference does NOT fall back to SMS', async () => {
    const mock = makeMock({
      customers: [{ id: 'p1', first_name: 'Pat', last_name: 'C', phone: '+19410000010', email: null, nearest_location_id: 'venice' }],
      notification_prefs: [{ customer_id: 'p1', review_request: true, review_request_channel: 'email' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', manageRetryVia: 'cron' });

    // Deliberately chose email, has no email on file → no contact, NOT an SMS.
    expect(out.ok).toBeFalsy();
    expect(out.reason).toBe('no_contact');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
  });

  test('a default "sms" channel pref still allows the email step (not a deliberate opt-out)', async () => {
    const mock = makeMock({
      customers: [{ id: 'p2', first_name: 'Deb', last_name: 'D', phone: '+19410000011', email: 'deb@x.com', nearest_location_id: 'sarasota' }],
      // The prefs backfill sets review_request_channel='sms' by DEFAULT.
      notification_prefs: [{ customer_id: 'p2', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'sms' }],
    });
    db.mockImplementation(mock);

    // An email-channel touch (Day 7) must still send via email.
    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'email', templateId: 'final_nudge', manageRetryVia: 'sequence' });

    expect(out.ok).toBe(true);
    expect(out.channel).toBe('email');
    expect(mockEmailSendTemplate).toHaveBeenCalledTimes(1);
  });

  test('a cadence email touch uses the personalized intro when the drafter verifies one', async () => {
    const intro = 'Hi Deb, hope the ants along the lanai have finally packed up since our visit. If anything still looks off, just reply here. Otherwise, a quick review would mean the world to our little crew.';
    mockDraftEmailIntro.mockResolvedValue(intro);
    const mock = makeMock({
      email_templates: [{ id: 'tpl-rre', template_key: 'review_request_email', active_version_id: 'ver-rre' }],
      email_template_versions: [{ id: 'ver-rre', blocks: '[{"type":"paragraph","content":"{{intro_paragraph}}"}]' }],
      customers: [{ id: 'pe-1', first_name: 'Deb', last_name: 'D', phone: '+19410000013', email: 'x@y.com', nearest_location_id: 'sarasota' }],
      notification_prefs: [{ customer_id: 'pe-1', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'sms' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'email', templateId: 'final_nudge',
      sequenceId: 'seq-pe', sequenceStep: 2, manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(true);
    expect(mockDraftEmailIntro).toHaveBeenCalledTimes(1);
    const payload = mockEmailSendTemplate.mock.calls[0][0].payload;
    expect(payload.intro_paragraph).toBe(intro);
    const row = mock.__state.rows.review_requests[0];
    expect(row.template_key).toBe('review_request_email_personalized');
    expect(row.custom_body).toBe(intro); // persisted for retry reuse
  });

  test('tech voice on: a cadence EMAIL touch keeps the fixed company-voice email (owner 2026-10-02: texts only for now)', async () => {
    mockGates.reviewAskTechVoice = true;
    const intro = 'Deb, you asked whether the ants would come back along the lanai. A Google review would help us a lot.';
    mockDraftTechVoice.mockResolvedValue(intro);
    const mock = makeMock({
      email_templates: [{ id: 'tpl-rre', template_key: 'review_request_email', active_version_id: 'ver-rre' }],
      email_template_versions: [{ id: 'ver-rre', blocks: '[{"type":"paragraph","content":"{{intro_paragraph}}"}]' }],
      customers: [{ id: 'pe-tv', first_name: 'Deb', last_name: 'D', phone: '+19410000015', email: 'x@y.com', nearest_location_id: 'sarasota' }],
      // A recent completed visit: tech voice drafts about a visit (visit-less cadences use fixed copy).
      service_records: [{ id: 'sr-pe-tv', customer_id: 'pe-tv', technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date() }],
      notification_prefs: [{ customer_id: 'pe-tv', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'sms' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      serviceRecordId: 'sr-pe-tv',
      customer: mock.__state.rows.customers[0],
      channel: 'email', templateId: 'final_nudge',
      sequenceId: 'seq-pe-tv', sequenceStep: 2, manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(true);
    // No drafted paragraph of either kind: the fixed generic intro sends.
    expect(mockDraftEmailIntro).not.toHaveBeenCalled();
    expect(mockDraftTechVoice).not.toHaveBeenCalled();
    expect(mockEmailSendTemplate.mock.calls[0][0].payload.intro_paragraph).not.toBe(intro);
    expect(mockEmailSendTemplate.mock.calls[0][0].payload.intro_paragraph).toMatch(/Google review/);
    expect(mock.__state.rows.review_requests[0].template_key).toBe('review_request_email');
  });

  test('a cadence email touch falls back to the generic intro when the drafter declines', async () => {
    const mock = makeMock({
      email_templates: [{ id: 'tpl-rre', template_key: 'review_request_email', active_version_id: 'ver-rre' }],
      email_template_versions: [{ id: 'ver-rre', blocks: '[{"type":"paragraph","content":"{{intro_paragraph}}"}]' }],
      customers: [{ id: 'pe-2', first_name: 'Gil', last_name: 'E', phone: '+19410000014', email: 'x@y.com', nearest_location_id: 'sarasota' }],
      notification_prefs: [{ customer_id: 'pe-2', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'sms' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'email', templateId: 'final_nudge',
      sequenceId: 'seq-pe2', sequenceStep: 2, manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(true);
    const payload = mockEmailSendTemplate.mock.calls[0][0].payload;
    expect(payload.intro_paragraph).toMatch(/small, family-owned/);
    expect(mock.__state.rows.review_requests[0].template_key).toBe('review_request_email');
  });

  test('the email intro is NOT drafted for a recipient who is not the account holder', async () => {
    mockDraftEmailIntro.mockResolvedValue('should never send');
    const mock = makeMock({
      // The resolved service contact is a different person than the account holder.
      email_templates: [{ id: 'tpl-rre', template_key: 'review_request_email', active_version_id: 'ver-rre' }],
      email_template_versions: [{ id: 'ver-rre', blocks: '[{"type":"paragraph","content":"{{intro_paragraph}}"}]' }],
      customers: [{ id: 'pe-3', first_name: 'Ana', last_name: 'F', phone: '+19410000015', email: 'owner@elsewhere.com', service_contact_email: 'tenant@rental.com', nearest_location_id: 'sarasota' }],
      notification_prefs: [{ customer_id: 'pe-3', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'sms' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'email', templateId: 'final_nudge',
      sequenceId: 'seq-pe3', sequenceStep: 2, manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(true);
    expect(mockDraftEmailIntro).not.toHaveBeenCalled();
    const payload = mockEmailSendTemplate.mock.calls[0][0].payload;
    expect(payload.intro_paragraph).toMatch(/small, family-owned/);
  });

  test('a no-link template is recorded with followup_sent=true (no legacy Day-3 ask)', async () => {
    const mock = makeMock({ customers: [{ id: 'nl1', first_name: 'No', last_name: 'L', phone: '+19410000012', nearest_location_id: 'parrish' }] });
    db.mockImplementation(mock);

    await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'resolution_check', manageRetryVia: 'cron' });

    expect(mock.__state.rows.review_requests[0].followup_sent).toBe(true);
  });

  test('a no-link template (resolution_check) sends without a /rate link', async () => {
    const mock = makeMock({ customers: [{ id: 'n1', first_name: 'Ron', last_name: 'R', phone: '+19410000009', nearest_location_id: 'parrish' }] });
    db.mockImplementation(mock);

    await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'resolution_check', manageRetryVia: 'cron' });

    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    const body = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(body).not.toMatch(/\/rate\//);
    expect(body).not.toMatch(/portal\.test/);
  });

  test('a no-link check-in never falls back to email (would add a /rate link)', async () => {
    const mock = makeMock({
      customers: [{ id: 'c5', first_name: 'Cara', last_name: 'R', phone: null, email: 'cara@x.com', nearest_location_id: 'venice' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'resolution_check', manageRetryVia: 'cron' });

    // No phone + a private check-in must NOT be emailed (the only email template
    // carries a review link) → no contact, no email send.
    expect(out.ok).toBeFalsy();
    expect(out.reason).toBe('no_contact');
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a DNC phone (stored E.164) falls back to email even when contact phone is formatted', async () => {
    const mock = makeMock({
      customers: [{ id: 'dnc1', first_name: 'Dan', last_name: 'C', phone: '(941) 555-1234', email: 'dan@x.com', nearest_location_id: 'bradenton' }],
      notification_prefs: [{ customer_id: 'dnc1', review_request: true, sms_enabled: true, email_enabled: true }],
      messaging_suppression: [{ phone: '+19415551234', active: true, reason: 'dnc' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', manageRetryVia: 'sequence' });

    // Phone is on the DNC list (matched after E.164 normalization) → email.
    expect(out.ok).toBe(true);
    expect(out.channel).toBe('email');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockEmailSendTemplate).toHaveBeenCalledTimes(1);
  });

  test('an edited no-link check-in never renders a review link even if {review_url} is left in', async () => {
    const mock = makeMock({ customers: [{ id: 'edit1', first_name: 'Ed', last_name: 'T', phone: '+19410000040', nearest_location_id: 'venice' }] });
    db.mockImplementation(mock);

    await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'sms',
      templateId: 'resolution_check',
      body: 'Hi {first}, sorry about that — here {review_url} if you want.',
      manageRetryVia: 'cron',
    });

    const body = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(body).not.toMatch(/\/rate\//);
    expect(body).not.toMatch(/portal\.test/);
    expect(body).not.toContain('{review_url}');
  });

  test('a post-send DB failure does NOT requeue an already-accepted SMS (audit P1)', async () => {
    // Twilio accepts (sent:true), but the post-send review_requests UPDATE throws.
    const mock = makeMock(
      { customers: [{ id: 'bk1', first_name: 'Bo', last_name: 'K', phone: '+19410000050', nearest_location_id: 'bradenton' }] },
      { throwUpdateFor: ['review_requests'] },
    );
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', manageRetryVia: 'cron' });

    // The SMS already went out — must be reported sent, NOT retryable.
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(out.ok).toBe(true);
    expect(out.sent).toBe(true);
    expect(out.retryable).toBeFalsy();
  });

  test('a NOT-sent result whose bookkeeping fails stays retryable (no false terminal)', async () => {
    // Provider returned a transient non-send (not delivered), and the post-send
    // status update throws → must remain retryable, not become terminal.
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', retryable: true, code: 'PROVIDER_FAILURE' });
    const mock = makeMock(
      { customers: [{ id: 'bk2', first_name: 'Bea', last_name: 'K', phone: '+19410000051', nearest_location_id: 'venice' }] },
      { throwUpdateFor: ['review_requests'] },
    );
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', manageRetryVia: 'sequence' });

    expect(out.sent).toBeFalsy();
    expect(out.retryable).toBe(true);
    expect(out.terminal).toBeFalsy();
  });

  test('a non-ask uncertain result with failed bookkeeping surfaces as uncertain, never the retry path (codex #4338 P1 r3)', async () => {
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'uncertain', retryable: true, code: 'PROVIDER_FAILURE' });
    const mock = makeMock(
      { customers: [{ id: 'bk-checkin', first_name: 'Bea', phone: '+19410000052', nearest_location_id: 'venice' }] },
      { throwUpdateFor: ['review_requests'] },
    );
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'resolution_check', manageRetryVia: 'sequence' });

    // The provider may already hold the text — a bookkeeping blip must not
    // put an explicitly-uncertain check-in back on the retry rail.
    expect(out).toMatchObject({ ok: false, deferred: true, uncertain: true });
    expect(out.retryable).toBeUndefined();
  });

  test('a terminal SMS failure (invalid number) is suppressed, not retried forever', async () => {
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', terminal: true, retryable: false, code: 'INVALID_NUMBER' });
    const mock = makeMock({ customers: [{ id: 't1', first_name: 'Bad', last_name: 'N', phone: '+10000000000', nearest_location_id: 'bradenton' }] });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', manageRetryVia: 'cron' });

    expect(out.terminal).toBe(true);
    const row = mock.__state.rows.review_requests[0];
    expect(row.status).toBe('suppressed');
    expect(row.scheduled_for).toBeUndefined(); // not requeued
  });

  test('startReviewSequence reports started:false when the first touch immediately stops', async () => {
    const mock = makeMock({
      customers: [{ id: 's5', first_name: 'Opt', last_name: 'O', phone: '+19410000005', nearest_location_id: 'sarasota' }],
      notification_prefs: [{ customer_id: 's5', review_request: false }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.startReviewSequence({ customerId: 's5', serviceType: 'pest control', techName: 'Adam' });

    expect(out.started).toBe(false);
    expect(out.reason).toBe('opted_out');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0].status).toBe('stopped');
  });

  test('an opted-out customer stops the sequence without sending', async () => {
    const mock = makeMock({
      customers: [{ id: 'cust-4', first_name: 'Ada', last_name: 'B', nearest_location_id: 'parrish' }],
      notification_prefs: [{ customer_id: 'cust-4', review_request: false }],
      review_sequences: [{
        id: 'seq-4', customer_id: 'cust-4', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 4 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('opted_out');
  });

  test('a step parked by a summary bounce after the provider accepted it is still advanced, so recovery resumes the next step', async () => {
    const Summary = require('../services/visit-completion-summary');
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'cust-pk', first_name: 'Pia', last_name: 'K', nearest_location_id: 'venice' }],
      review_sequences: [{
        id: 'seq-pk', customer_id: 'cust-pk', service_record_id: 'sr-pk', status: 'active', current_step: 0, touches_sent: 0,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 60000), next_run_at: new Date(Date.now() - 60000),
      }],
    });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockImplementationOnce(async () => {
      // The bounce reconciliation parks the sequence between the provider's
      // return and this step's bookkeeping (the packet handoff ends at return).
      Object.assign(mock.__state.rows.review_sequences[0], { status: 'stopped', stop_reason: Summary.PARKED_REVIEW_REASON, completed_at: new Date() });
      return { sent: true, deliveryOutcome: 'accepted', auditLogId: 'audit-pk' };
    });

    await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    const seq = mock.__state.rows.review_sequences[0];
    // Parked stays parked (never re-activated here), but the delivered step is
    // recorded so a resume schedules step 1 instead of replaying step 0.
    expect(seq).toMatchObject({ status: 'stopped', stop_reason: Summary.PARKED_REVIEW_REASON, current_step: 1, touches_sent: 1 });
    expect(seq.next_run_at).toBeInstanceOf(Date);
  });
});

describe('cadence scheduling + post-service enrollment (2026-07-30 revamp)', () => {
  const { nextTouchRunAt, shiftToWeekdayMorning, buildReviewUrl } = ReviewService.__private;

  // 2026-08-01 is a Saturday, 2026-08-02 a Sunday, 2026-08-03 a Monday (EDT).
  const SAT = new Date('2026-08-01T14:00:00-04:00');
  const SUN = new Date('2026-08-02T09:00:00-04:00');
  const WED = new Date('2026-07-29T14:00:00-04:00');
  const MON_10 = new Date('2026-08-03T10:00:00-04:00').getTime();
  const MON_1030 = new Date('2026-08-03T10:30:00-04:00').getTime();

  test('shiftToWeekdayMorning moves Sat and Sun sends to Monday 10:00-10:30 ET, leaves weekdays alone', () => {
    for (const weekend of [SAT, SUN]) {
      const shifted = shiftToWeekdayMorning(weekend);
      expect(shifted.getTime()).toBeGreaterThanOrEqual(MON_10);
      expect(shifted.getTime()).toBeLessThanOrEqual(MON_1030);
    }
    expect(shiftToWeekdayMorning(WED)).toBe(WED);
  });

  test('a weekdaysOnly Day-3 step landing on Saturday fires Monday morning instead', () => {
    const at = nextTouchRunAt({
      startedAt: WED, // Wed + 3d = Sat
      step: { day: 3, channel: 'sms', weekdaysOnly: true },
      now: new Date(WED.getTime() + 60000),
    });
    expect(at.getTime()).toBeGreaterThanOrEqual(MON_10);
    expect(at.getTime()).toBeLessThanOrEqual(MON_1030);
  });

  test('an already-due later step keeps the 3-day rule after the touch that just sent (owner ruling 2026-09-07)', () => {
    // Weekend-shifted Day-4 SMS just fired Monday 8:00 AM; the email's base
    // time is already past — it must NOT fire before Thursday 8:00 AM.
    const now = new Date('2026-08-03T08:00:00-04:00');
    const at = nextTouchRunAt({ startedAt: WED, step: { day: 4, channel: 'email' }, now });
    expect(at.getTime()).toBe(new Date('2026-08-06T08:00:00-04:00').getTime());
  });

  test('a private no-link check-in on a later day keeps its day — the 3-day minimum spaces asks only (codex #4141 r2)', () => {
    const now = new Date(WED.getTime() + 60000);
    const at = nextTouchRunAt({ startedAt: WED, step: { day: 1, channel: 'sms', templateKey: 'resolution_check' }, now });
    expect(at.getTime()).toBe(WED.getTime() + 86400000);
    const ask = nextTouchRunAt({ startedAt: WED, step: { day: 1, channel: 'sms', templateKey: 'soft_reminder' }, now });
    expect(ask.getTime()).toBe(now.getTime() + 72 * 3600000);
  });

  test('an ask that follows a private check-in is not pushed 72 h past the check-in; after an ask it still is (codex #4141 r4 P2)', () => {
    const startedAt = new Date('2026-05-26T14:00:00Z');
    const now = new Date('2026-05-27T14:00:00Z');
    const afterCheckIn = nextTouchRunAt({ startedAt, step: { day: 2, channel: 'sms', templateKey: 'soft_reminder' }, previousStep: { day: 1, channel: 'sms', templateKey: 'resolution_check' }, now });
    expect(afterCheckIn.getTime()).toBe(startedAt.getTime() + 2 * 86400000);
    const afterAsk = nextTouchRunAt({ startedAt, step: { day: 2, channel: 'sms', templateKey: 'soft_reminder' }, previousStep: { day: 0, channel: 'sms', templateKey: 'day0_ask' }, now });
    expect(afterAsk.getTime()).toBe(now.getTime() + 72 * 3600000);
  });

  test('a future step is scheduled exactly at started_at + day offset', () => {
    const at = nextTouchRunAt({ startedAt: WED, step: { day: 3, channel: 'sms' }, now: WED });
    expect(at.getTime()).toBe(WED.getTime() + 3 * 86400000);
  });

  test('buildReviewUrl resolves to the rate page by default and to the tracked Google redirect under GATE_REVIEW_DIRECT_LINK', async () => {
    const request = { id: 'rr-9', token: 'ab'.repeat(32) };
    expect(await buildReviewUrl(request, 'cust-9')).toBe(`https://portal.test/rate/${request.token}`);
    mockGates.reviewDirectLink = true;
    expect(await buildReviewUrl(request, 'cust-9')).toBe(`https://portal.test/api/rate/${request.token}/go`);
  });

  test('enrollPostService with the gate OFF queues the legacy single ask (no sequence)', async () => {
    const mock = makeMock({
      customers: [{ id: 'en-1', first_name: 'Lee', last_name: 'K', phone: '+19410000031', nearest_location_id: 'parrish' }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'en-1', delayMinutes: 120 });

    expect(mock.__state.rows.review_sequences).toHaveLength(0);
    expect(mock.__state.rows.review_requests).toHaveLength(1);
    expect(mock.__state.rows.review_requests[0]).toMatchObject({ customer_id: 'en-1', status: 'pending', triggered_by: 'auto' });
    expect(mock.__state.rows.review_requests[0].scheduled_for).toBeInstanceOf(Date);
    expect(result.id).toBe(mock.__state.rows.review_requests[0].id);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('enrollPostService with the gate ON starts a cadence scheduled at the smart send window (nothing sends inline)', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'en-2', first_name: 'Ana', last_name: 'M', phone: '+19410000032', nearest_location_id: 'sarasota' }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({
      customerId: 'en-2',
      serviceType: 'Quarterly Pest Control',
      techName: 'Adam',
      completedAt: new Date(),
    });

    expect(result.started).toBe(true);
    expect(result.scheduledFor).toBeInstanceOf(Date);
    expect(mock.__state.rows.review_requests).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const seq = mock.__state.rows.review_sequences[0];
    expect(seq).toMatchObject({ customer_id: 'en-2', status: 'active', current_step: 0, touches_sent: 0, started_by: 'post_service' });
    expect(seq.next_run_at).toBeInstanceOf(Date);
    // The cron picks it up at next_run_at — never more than ~26h out (the
    // smart window's worst case is "next morning 10 AM" + Sat→Sun overrides).
    expect(seq.next_run_at.getTime()).toBeGreaterThan(Date.now() - 1000);
    expect(seq.next_run_at.getTime()).toBeLessThan(Date.now() + 48 * 3600000);
  });

  describe('decision record (owner directive 2026-09-07: panel and Reviews page explain the same decision)', () => {
    const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

    test('a smart-window enrollment records the planned Day-0 send with owner action none', async () => {
      mockGates.reviewSequences = true;
      const mock = makeMock({ customers: [{ id: 'dc-1', first_name: 'Ana', last_name: 'M', phone: '+19410000132', nearest_location_id: 'sarasota' }] });
      db.mockImplementation(mock);

      const result = await ReviewService.enrollPostService({ customerId: 'dc-1', serviceType: 'Quarterly Pest Control', completedAt: new Date() });

      expect(result.started).toBe(true);
      const seq = mock.__state.rows.review_sequences[0];
      const d = parse(seq.decision);
      expect(d).toMatchObject({ reason: 'smart_window', ownerAction: 'none' });
      expect(new Date(d.plannedAt).getTime()).toBe(seq.next_run_at.getTime());
      expect(seq.customer_requested == null).toBe(true);
    });

    test('"Customer asked for the link" is recorded (who/when/source) and the ask waits for the next tick — not an instant send', async () => {
      mockGates.reviewSequences = true;
      const mock = makeMock({ customers: [{ id: 'dc-2', first_name: 'Dana', last_name: 'Q', phone: '+19410000133', nearest_location_id: 'bradenton' }] });
      db.mockImplementation(mock);
      const requested = { by: 'tech-1', byName: 'Adam', at: new Date().toISOString(), source: 'completion_panel' };

      const result = await ReviewService.enrollPostService({ customerId: 'dc-2', serviceType: 'pest control', completedAt: new Date(), delayMinutes: 0, customerRequested: requested });

      expect(result.started).toBe(true);
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const seq = mock.__state.rows.review_sequences[0];
      expect(parse(seq.customer_requested)).toEqual(requested);
      expect(parse(seq.decision)).toMatchObject({ reason: 'customer_requested', ownerAction: 'none' });
      expect(seq.next_run_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    test('an operator-picked time records operator_timing', async () => {
      mockGates.reviewSequences = true;
      const mock = makeMock({ customers: [{ id: 'dc-3', first_name: 'Lee', last_name: 'K', phone: '+19410000134', nearest_location_id: 'parrish' }] });
      db.mockImplementation(mock);

      await ReviewService.enrollPostService({ customerId: 'dc-3', completedAt: new Date(), delayMinutes: 600 });

      expect(parse(mock.__state.rows.review_sequences[0].decision)).toMatchObject({ reason: 'operator_timing' });
    });

    test('a send-window hold records the planned send; a sent touch records the scheduled follow-up', async () => {
      mockGates.reviewSequences = true;
      const nextAllowedAt = new Date(Date.now() + 9 * 3600000);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', deferred: true, nextAllowedAt: nextAllowedAt.toISOString(), code: 'QUIET_HOURS_HOLD' });
      const mock = makeMock({
        customers: [{ id: 'dc-4', first_name: 'Mae', last_name: 'R', phone: '+19410000135', nearest_location_id: 'venice' }],
        review_sequences: [{
          id: 'seq-dc4', customer_id: 'dc-4', status: 'active', current_step: 0, touches_sent: 0, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);

      await ReviewService.processReviewSequences();
      const held = mock.__state.rows.review_sequences[0];
      expect(parse(held.decision)).toMatchObject({ reason: 'send_window', plannedAt: nextAllowedAt.toISOString(), ownerAction: 'none' });
      expect(held.next_run_at.getTime()).toBe(nextAllowedAt.getTime());

      held.next_run_at = new Date(Date.now() - 1000);
      await ReviewService.processReviewSequences();
      const sent = mock.__state.rows.review_sequences[0];
      expect(sent.current_step).toBe(1);
      const d = parse(sent.decision);
      expect(d.reason).toBe('follow_up_scheduled');
      expect(new Date(d.plannedAt).getTime()).toBe(sent.next_run_at.getTime());
    });

    test('a provider blip with a synthesized retry time is a re-check, not a send-window hold (codex #4140 r1)', async () => {
      mockGates.reviewSequences = true;
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', deferred: true, retryable: true, nextAllowedAt: new Date(Date.now() + 5 * 60000).toISOString(), code: 'PROVIDER_FAILURE' });
      const mock = makeMock({
        customers: [{ id: 'dc-6', first_name: 'Mae', last_name: 'R', phone: '+19410000136', nearest_location_id: 'venice' }],
        review_sequences: [{
          id: 'seq-dc6', customer_id: 'dc-6', status: 'active', current_step: 0, touches_sent: 0, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);

      await ReviewService.processReviewSequences();
      const d = parse(mock.__state.rows.review_sequences[0].decision);
      expect(d.reason).not.toBe('send_window');
      expect(d.plannedAt).toBeNull();
      expect(d.nextEvalAt).toBeTruthy();
    });

    test('a stale send claim reads as stranded, a fresh one as sending (codex #4140 r1)', async () => {
      const mock = makeMock({
        review_sequences: [
          { id: 'seq-dc7', customer_id: 'dc-7', status: 'active', current_step: 0, plan: JSON.stringify([{ day: 0 }]), next_run_at: null, updated_at: new Date(Date.now() - 20 * 60000) },
          { id: 'seq-dc8', customer_id: 'dc-8', status: 'active', current_step: 0, plan: JSON.stringify([{ day: 0 }]), next_run_at: null, updated_at: new Date() },
        ],
      });
      db.mockImplementation(mock);

      const map = await ReviewService.getActiveSequencesForCustomers(['dc-7', 'dc-8']);
      expect(map['dc-7']).toMatchObject({ sending: false, stranded: true });
      expect(map['dc-8']).toMatchObject({ sending: true, stranded: false });
    });

    test('"Customer asked for the link" survives a parked series final and its redemption (codex #4140 r1)', async () => {
      mockGates.reviewSequences = true;
      const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
      const mock = makeMock({
        customers: [{ id: 'pk2', first_name: 'Ann', last_name: 'Q', phone: '+19410000168', nearest_location_id: 'bradenton' }],
        service_records: [{ id: 'sr-pk2', customer_id: 'pk2', scheduled_service_id: 'pk2-2' }],
        scheduled_services: [
          { id: 'pk2-1', customer_id: 'pk2', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
          { id: 'pk2-2', customer_id: 'pk2', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
        ],
        review_sequences: [{ id: 'seq-stuck2', customer_id: 'pk2', scheduled_service_id: 'pk2-1', status: 'active', current_step: 0, next_run_at: null, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
      });
      db.mockImplementation(mock);
      const prev = ReviewService._SUPERSEDE_RETRY_DELAY_MS;
      ReviewService._SUPERSEDE_RETRY_DELAY_MS = 1;
      const requested = { by: 'tech-1', byName: 'Adam', at: new Date().toISOString(), source: 'completion_panel' };
      let res;
      try {
        res = await ReviewService.enrollPostService({ customerId: 'pk2', serviceRecordId: 'sr-pk2', completedAt: new Date(), delayMinutes: 0, customerRequested: requested });
      } finally {
        ReviewService._SUPERSEDE_RETRY_DELAY_MS = prev;
      }
      expect(res.reason).toBe('deferred_inflight');
      const parked = mock.__state.rows.review_sequences.find((r) => r.status === 'deferred');
      expect(parse(parked.customer_requested)).toMatchObject({ by: 'tech-1', source: 'completion_panel' });
      expect(parse(parked.decision)).toMatchObject({ reason: 'opener_in_flight', enrollmentReason: 'customer_requested' });

      mock.__state.rows.review_sequences.find((r) => r.id === 'seq-stuck2').status = 'completed';
      parked.next_run_at = new Date(Date.now() - 1000);
      const out = await ReviewService.processReviewSequences();
      expect(out.redeemed).toBe(1);
      const active = mock.__state.rows.review_sequences.find((r) => r.status === 'active');
      expect(parse(active.customer_requested)).toMatchObject({ by: 'tech-1', source: 'completion_panel' });
      // The redeemed Day-0 was already due, so the runner may have sent it in
      // the same sweep and moved the decision on — never to operator_timing.
      expect(['customer_requested', 'follow_up_scheduled']).toContain(parse(active.decision).reason);
    });

    test('getActiveSequencesForCustomers exposes the parsed decision and the request capture', async () => {
      const mock = makeMock({
        review_sequences: [{ id: 'seq-dc5', customer_id: 'dc-5', status: 'active', current_step: 1, plan: JSON.stringify([{ day: 0 }, { day: 4 }]), next_run_at: new Date(), decision: JSON.stringify({ reason: 'follow_up_scheduled', ownerAction: 'none' }), customer_requested: JSON.stringify({ by: 'tech-1', source: 'completion_panel' }) }],
      });
      db.mockImplementation(mock);

      const map = await ReviewService.getActiveSequencesForCustomers(['dc-5']);
      expect(map['dc-5']).toMatchObject({ currentStep: 1, totalSteps: 2, sending: false, decision: { reason: 'follow_up_scheduled' }, customerRequested: { source: 'completion_panel' } });
    });
  });

  describe('3-day rule at dispatch (owner ruling 2026-09-07)', () => {
    const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
    function fixture(id, { lastAskAgoMs, step = { day: 4, channel: 'sms', templateKey: 'soft_reminder' } }) {
      return {
        customers: [{ id: `${id}-c`, first_name: 'Dana', last_name: 'Q', phone: '+19410000150', nearest_location_id: 'bradenton' }],
        review_sequences: [{
          id, customer_id: `${id}-c`, status: 'active', current_step: 1, touches_sent: 1, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }, step]),
          started_at: new Date(Date.now() - 4 * 86400000), next_run_at: new Date(Date.now() - 60000),
        }],
        // The Day-0 ask actually went out lastAskAgoMs ago (held by the send
        // window, retried, etc. — the plan's day offset no longer tells).
        review_requests: [{ id: `${id}-d0`, sequence_id: id, sequence_step: 0, customer_id: `${id}-c`, channel: 'sms', template_key: 'day0_ask', status: 'sent', sms_sent_at: new Date(Date.now() - lastAskAgoMs), created_at: new Date(Date.now() - lastAskAgoMs) }],
      };
    }

    test('an uncertain reservation spaces the cadence without permanently stopping it', async () => {
      const rows = fixture('seq-reservation', { lastAskAgoMs: 73 * 3600000 });
      rows.sms_log = [{ id: 'reserved-attempt', customer_id: 'seq-reservation-c', direction: 'outbound',
        status: 'sending', message_body: 'Please leave a Google review.',
        metadata: { review_ask_reservation: true }, created_at: new Date(Date.now() - 3600000) }];
      const mock = makeMock(rows);
      db.mockImplementation(mock);

      await ReviewService.processReviewSequences();

      const seq = mock.__state.rows.review_sequences[0];
      expect(seq.status).toBe('active');
      expect(seq.current_step).toBe(1);
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(seq.next_run_at.getTime()).toBeGreaterThanOrEqual(Date.now() + 71 * 3600000 - 1000);
      jest.useFakeTimers().setSystemTime(new Date(seq.next_run_at.getTime() + 1000));
      try {
        expect((await ReviewService.processReviewSequences()).sent).toBe(1);
        expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    test('an uncertain legacy follow-up holds 72h without permanently superseding the cadence', async () => {
      const rows = fixture('seq-legacy-reservation', { lastAskAgoMs: 73 * 3600000 });
      const reservedAt = new Date(Date.now() - 3600000);
      rows.review_requests.push({
        id: 'legacy-uncertain',
        customer_id: 'seq-legacy-reservation-c',
        status: 'sent',
        template_key: 'day0_ask',
        sms_sent_at: new Date(Date.now() - 40 * 86400000),
        followup_sent: true,
        followup_reserved_at: reservedAt,
        followup_delivered_at: null,
        created_at: new Date(Date.now() - 40 * 86400000),
      });
      const mock = makeMock(rows);
      db.mockImplementation(mock);

      expect(await ReviewService.processReviewSequences()).toMatchObject({ sent: 0, deferred: 1 });

      const seq = mock.__state.rows.review_sequences[0];
      expect(seq.status).toBe('active');
      expect(seq.stop_reason).toBeUndefined();
      expect(seq.current_step).toBe(1);
      expect(seq.next_run_at.getTime()).toBe(reservedAt.getTime() + 72 * 3600000);
      expect(parse(seq.decision)).toMatchObject({ reason: 'spacing', ownerAction: 'none' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();

      jest.useFakeTimers().setSystemTime(new Date(seq.next_run_at.getTime() + 1000));
      try {
        expect((await ReviewService.processReviewSequences()).sent).toBe(1);
        expect(seq.status).toBe('completed');
        expect(seq.stop_reason).toBe('completed');
        expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    test('a follow-up due by the plan but under 72h after the last delivered ask is held to lastSent + 72h, nothing dropped', async () => {
      const lastAskAgoMs = 40 * 3600000;
      const mock = makeMock(fixture('seq-3d1', { lastAskAgoMs }));
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(out.sent).toBe(0);
      const seq = mock.__state.rows.review_sequences[0];
      expect(seq.status).toBe('active');
      expect(seq.current_step).toBe(1);
      const expected = Date.now() - lastAskAgoMs + 72 * 3600000;
      expect(Math.abs(seq.next_run_at.getTime() - expected)).toBeLessThan(5000);
      expect(parse(seq.decision)).toMatchObject({ reason: 'spacing', ownerAction: 'none' });
      expect(new Date(parse(seq.decision).plannedAt).getTime()).toBe(seq.next_run_at.getTime());
    });

    test('a follow-up 72h or more after the last delivered ask sends', async () => {
      const mock = makeMock(fixture('seq-3d2', { lastAskAgoMs: 73 * 3600000 }));
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    test('an uncertain cadence handoff keeps durable evidence and waits 72h before retrying the step', async () => {
      const mock = makeMock(fixture('seq-uncertain', { lastAskAgoMs: 73 * 3600000 }));
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({
        sent: false,
        deliveryOutcome: 'uncertain',
        retryable: true,
        code: 'PROVIDER_FAILURE',
      });

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(0);
      const seq = mock.__state.rows.review_sequences[0];
      expect(seq.current_step).toBe(1);
      expect(seq.next_run_at.getTime()).toBeGreaterThanOrEqual(Date.now() + 72 * 3600000 - 1000);
      const attempt = mock.__state.rows.review_requests.find(row => row.sequence_step === 1);
      expect(attempt.status).toBe('failed');
      expect(attempt.sms_sent_at).toBeUndefined();
      const reservation = mock.__state.rows.sms_log[0];
      expect(reservation.status).toBe('sending');
      expect(JSON.parse(reservation.metadata)).toMatchObject({
        review_ask_reservation: true,
        review_request_id: attempt.id,
      });
    });

    test('a weekdays-only step whose quiet-hours hold names Saturday morning retries Monday morning instead (codex #4330 P2)', async () => {
      // Friday 19:30 ET: the 72h floor is satisfied, the provider defers to
      // the next send window — Saturday 08:00. weekdaysOnly must reapply.
      const fri = new Date('2026-08-07T19:30:00-04:00');
      const realNow = Date.now;
      Date.now = () => fri.getTime();
      try {
        const mock = makeMock(fixture('seq-wk-sat', { lastAskAgoMs: 80 * 3600000, step: { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true } }));
        db.mockImplementation(mock);
        const sat8 = new Date('2026-08-08T08:00:00-04:00');
        // A quiet-hours hold is a DEFINITE not-sent (the real sender names it so).
        mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, blocked: true, deferred: true, retryable: true, deliveryOutcome: 'not_sent', code: 'QUIET_HOURS_HOLD', nextAllowedAt: sat8.toISOString() });

        const out = await ReviewService.processReviewSequences();

        expect(out.sent).toBe(0);
        const seq = mock.__state.rows.review_sequences[0];
        expect(seq.status).toBe('active');
        const { etParts } = require('../utils/datetime-et');
        expect(etParts(seq.next_run_at)).toMatchObject({ dayOfWeek: 1, hour: 10 });
        expect(parse(seq.decision).reason).toBe('send_window');
      } finally {
        Date.now = realNow;
      }
    });

    test('a weekdays-only follow-up held by the rule lands on a weekday morning', async () => {
      // Force lastSent + 72h onto a Saturday: pick lastSent = Wednesday 09:00 ET.
      const wed = new Date('2026-08-05T09:00:00-04:00');
      const realNow = Date.now;
      Date.now = () => wed.getTime() + 60 * 3600000; // Friday 21:00 ET
      try {
        const mock = makeMock(fixture('seq-3d3', { lastAskAgoMs: 60 * 3600000, step: { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true } }));
        db.mockImplementation(mock);

        await ReviewService.processReviewSequences();

        const seq = mock.__state.rows.review_sequences[0];
        expect(mockSendCustomerMessage).not.toHaveBeenCalled();
        // Saturday 09:00 → Monday 10:00–10:30 ET
        const { etParts } = require('../utils/datetime-et');
        expect(etParts(seq.next_run_at)).toMatchObject({ dayOfWeek: 1, hour: 10 });
      } finally {
        Date.now = realNow;
      }
    });

    test('a private no-link check-in at the next step is not held behind the 3-day rule (codex #4141 r1)', async () => {
      const mock = makeMock(fixture('seq-3d4', { lastAskAgoMs: 20 * 3600000, step: { day: 1, channel: 'sms', templateKey: 'resolution_check' } }));
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
      expect(mockSendCustomerMessage.mock.calls[0][0].body).not.toContain('/rate/');
    });

    test('an unavailable last-ask lookup defers the ask instead of sending inside 72h (codex #4141 r1 P1)', async () => {
      const mock = makeMock(fixture('seq-3d5', { lastAskAgoMs: 20 * 3600000 }), {
        // The runner's own last-ask lookup: review_requests, delivered asks,
        // bounded by delivery time (the cap-stats read has no such bound).
        throwSelectWhen: (q) => q.table === 'review_requests' && (q.raws || []).some((r) => /GREATEST\(review_requests\.sms_sent_at, review_requests\.sent_at/.test(String(r))) && (q.selected || []).includes('review_requests.sequence_id'),
      });
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(out.sent).toBe(0);
      const seq = mock.__state.rows.review_sequences[0];
      expect(seq.status).toBe('active');
      expect(parse(seq.decision)).toMatchObject({ reason: 'spacing_lookup_unavailable', ownerAction: 'none' });
      expect(seq.next_run_at.getTime()).toBeGreaterThan(Date.now() + 25 * 60000);
    });

    test('the spacing anchor is the DELIVERY time — a row created 40 days ago and texted an hour ago is an hour-old ask (codex #4141 r3 P2)', async () => {
      const sentAt = new Date(Date.now() - 3600000);
      const mock = makeMock({
        review_requests: [{ id: 'rr-old', customer_id: 'la-1', channel: 'sms', status: 'sent', template_key: 'day0_ask', created_at: new Date(Date.now() - 40 * 86400000), sms_sent_at: sentAt }],
      });
      db.mockImplementation(mock);

      const at = await ReviewService.__private.lastDeliveredAskAt('la-1');
      expect(at.getTime()).toBe(sentAt.getTime());
    });

    test('an email-labelled private check-in in an admin plan is not held behind the 3-day rule either (codex #4141 r3 P2)', async () => {
      const mock = makeMock(fixture('seq-3d4e', { lastAskAgoMs: 20 * 3600000, step: { day: 1, channel: 'email', templateKey: 'resolution_check' } }));
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
      expect(mockSendCustomerMessage.mock.calls[0][0].body).not.toContain('/rate/');
    });

    test('a due step runs under the per-customer review-send lock; a held lock leaves the row due for the next tick (codex #4141 r4 P1)', async () => {
      const dueAt = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'lk-c', first_name: 'Ana', last_name: 'M', phone: '+19410000160', nearest_location_id: 'sarasota' }],
        review_sequences: [{
          id: 'seq-lk', customer_id: 'lk-c', status: 'active', current_step: 0, touches_sent: 0, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }]),
          started_at: new Date(Date.now() - 600000), next_run_at: dueAt,
        }],
      });
      db.mockImplementation(mock);
      global.__reviewLockKeys = [];
      global.__reviewLockHeld = new Set(['review-send:lk-c']);
      try {
        const out = await ReviewService.processReviewSequences();
        expect(global.__reviewLockKeys).toContain('review-send:lk-c');
        expect(out).toMatchObject({ sent: 0, deferred: 1 });
        expect(mockSendCustomerMessage).not.toHaveBeenCalled();
        expect(mock.__state.rows.review_sequences[0].next_run_at).toBe(dueAt);
      } finally {
        global.__reviewLockHeld = null;
      }
      const again = await ReviewService.processReviewSequences();
      expect(again.sent).toBe(1);
    });

    test('an immediate start skipped by the customer lock is durably picked up by the next cadence tick', async () => {
      const mock = makeMock({ customers: [{ id: 'immediate-lock', first_name: 'Ana', nearest_location_id: 'sarasota' }] });
      db.mockImplementation(mock);
      global.__reviewLockHeld = new Set(['review-send:immediate-lock']);
      try {
        const result = await ReviewService.startReviewSequence({ customerId: 'immediate-lock', serviceType: 'pest control', techName: 'Bea' });
        expect(result).toMatchObject({ started: true, firstTouch: { deferred: true, reason: 'customer_lock_held' } });
        expect(result.sequence.next_run_at).toBeInstanceOf(Date);
        expect(result.sequence.next_run_at.getTime()).toBeLessThanOrEqual(Date.now());
        expect(parse(result.sequence.decision)).toMatchObject({ reason: 'customer_lock_held', ownerAction: 'none' });
        expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      } finally {
        global.__reviewLockHeld = null;
      }
      const nextTick = await ReviewService.processReviewSequences();
      expect(nextTick.sent).toBe(1);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    test('a failed immediate-start retry write never reports a queued cadence', async () => {
      const mock = makeMock({ customers: [{ id: 'immediate-lock-write', nearest_location_id: 'sarasota' }] }, { throwUpdateFor: ['review_sequences'] });
      db.mockImplementation(mock);
      global.__reviewLockHeld = new Set(['review-send:immediate-lock-write']);
      try {
        const result = await ReviewService.startReviewSequence({ customerId: 'immediate-lock-write', serviceType: 'pest control', techName: 'Bea' });
        expect(result).toMatchObject({ started: false, reason: 'send_failed' });
        expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      } finally {
        global.__reviewLockHeld = null;
      }
    });

    test('a held customer lock does not reschedule an existing in-flight claim', async () => {
      const mock = makeMock({ review_sequences: [{ id: 'live-claim', customer_id: 'live-claim-customer', status: 'active', next_run_at: null }] });
      db.mockImplementation(mock);
      global.__reviewLockHeld = new Set(['review-send:live-claim-customer']);
      try {
        expect(await ReviewService._runSequenceStep('live-claim')).toMatchObject({ deferred: true, reason: 'customer_lock_held' });
        expect(mock.__state.rows.review_sequences[0].next_run_at).toBeNull();
      } finally {
        global.__reviewLockHeld = null;
      }
    });

    test.each([2, 72])('an operator-started cadence spaces from a staff ask sent %s hours BEFORE enrollment', async (hoursAgo) => {
      jest.useFakeTimers().setSystemTime(new Date('2030-01-01T16:00:00Z'));
      try {
        const manualAt = new Date(Date.now() - hoursAgo * 3600000);
        const mock = makeMock({
          customers: [{ id: 'prior-staff-ask', first_name: 'Ana', nearest_location_id: 'sarasota' }],
          sms_log: [{ customer_id: 'prior-staff-ask', direction: 'outbound', status: 'sent', created_at: manualAt, message_body: 'Please leave a review: https://g.page/r/example/review' }],
        });
        db.mockImplementation(mock);
        const result = await ReviewService.startReviewSequence({ customerId: 'prior-staff-ask', serviceType: 'pest control', techName: 'Bea' });
        expect(result.started).toBe(true);
        if (hoursAgo < 72) {
          expect(result.firstTouch).toMatchObject({ deferred: true, reason: 'spacing' });
          expect(result.sequence.next_run_at.getTime()).toBe(manualAt.getTime() + 72 * 3600000);
          expect(mockSendCustomerMessage).not.toHaveBeenCalled();
        } else {
          expect(result.firstTouch.sent).toBe(true);
          expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
        }
      } finally {
        jest.useRealTimers();
      }
    });

    test('a pre-enrollment staff ask does not space a private check-in', async () => {
      const mock = makeMock({
        customers: [{ id: 'staff-checkin', first_name: 'Ana', nearest_location_id: 'sarasota' }],
        sms_log: [{ customer_id: 'staff-checkin', direction: 'outbound', status: 'sent', created_at: new Date(Date.now() - 2 * 3600000), message_body: 'Please leave a review: https://g.page/r/example/review' }],
      });
      db.mockImplementation(mock);
      const result = await ReviewService.startReviewSequence({ customerId: 'staff-checkin', serviceType: 'pest control', techName: 'Bea', plan: [{ day: 0, channel: 'sms', templateKey: 'resolution_check' }] });
      expect(result.firstTouch.sent).toBe(true);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    test('a failed 72-hour staff-ask lookup defers even when the since-enrollment lookup succeeds', async () => {
      const mock = makeMock({ customers: [{ id: 'staff-spacing-error', nearest_location_id: 'sarasota' }] });
      db.mockImplementation(mock);
      const lookup = jest.spyOn(ReviewService, 'manualReviewAskSentRecently').mockImplementation(async (_id, opts) => {
        if (opts.returnAt) throw new Error('staff lookup unavailable');
        return false;
      });
      try {
        const result = await ReviewService.startReviewSequence({ customerId: 'staff-spacing-error', serviceType: 'pest control', techName: 'Bea' });
        expect(result.firstTouch).toMatchObject({ deferred: true, reason: 'spacing_lookup_unavailable' });
        expect(result.sequence.next_run_at.getTime()).toBeGreaterThan(Date.now() + 25 * 60000);
        expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      } finally {
        lookup.mockRestore();
      }
    });

    test('a failed staff-sent-ask lookup defers an ask step instead of sending inside 72h (codex #4141 r4 P1)', async () => {
      const mock = makeMock(fixture('seq-sl', { lastAskAgoMs: 100 * 3600000 }), { throwSelectWhen: (q) => q.table === 'sms_log' });
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(out).toMatchObject({ sent: 0, deferred: 1 });
      const seq = mock.__state.rows.review_sequences[0];
      expect(seq.status).toBe('active');
      expect(parse(seq.decision)).toMatchObject({ reason: 'spacing_lookup_unavailable' });
    });

    test('the shared sender holds a legacy queued ask inside 72h of another delivered ask, and behind a staff-sent link (codex #4141 r2 P1)', async () => {
      const mock = makeMock({
        customers: [
          { id: 'lq-1', first_name: 'Bo', last_name: 'Q', phone: '+19410000152', nearest_location_id: 'bradenton' },
          { id: 'lq-2', first_name: 'Cy', last_name: 'Q', phone: '+19410000153', nearest_location_id: 'bradenton' },
          { id: 'lq-3', first_name: 'Di', last_name: 'Q', phone: '+19410000154', nearest_location_id: 'bradenton' },
        ],
        review_requests: [
          // Two completions for one customer: the first ask went 10 h ago, the second is queued now.
          { id: 'rr-lq1a', customer_id: 'lq-1', channel: 'sms', status: 'sent', template_key: 'day0_ask', sms_sent_at: new Date(Date.now() - 10 * 3600000), created_at: new Date(Date.now() - 10 * 3600000), token: 't1a' },
          { id: 'rr-lq1b', customer_id: 'lq-1', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 't1b', location_id: 'bradenton', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() },
          // Staff texted a review link 3 h ago; the queued ask has no sibling row.
          { id: 'rr-lq2', customer_id: 'lq-2', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 't2', location_id: 'bradenton', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() },
          // No prior ask at all: sends.
          { id: 'rr-lq3', customer_id: 'lq-3', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 't3', location_id: 'bradenton', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() },
          // A private check-in retrying for lq-1 is a support message, not an ask: sends.
          { id: 'rr-lq1c', customer_id: 'lq-1', channel: 'sms', status: 'pending', template_key: 'resolution_check', token: 't1c', location_id: 'bradenton', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() },
        ],
        sms_log: [{ id: 'sms-lq2', customer_id: 'lq-2', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const held = await ReviewService.sendSMS('rr-lq1b');
      const heldManual = await ReviewService.sendSMS('rr-lq2');
      const sent = await ReviewService.sendSMS('rr-lq3');
      const checkIn = await ReviewService.sendSMS('rr-lq1c');

      expect(held).toMatchObject({ deferred: 'spacing' });
      expect(Math.abs(new Date(held.nextAllowedAt).getTime() - (Date.now() + 62 * 3600000))).toBeLessThan(5000);
      const row = mock.__state.rows.review_requests.find((r) => r.id === 'rr-lq1b');
      expect(row.status).toBe('pending');
      expect(row.scheduled_for.getTime()).toBe(new Date(held.nextAllowedAt).getTime());
      expect(heldManual).toMatchObject({ deferred: 'spacing' });
      // Anchored to the staff text's actual send (3 h ago), not to now.
      expect(Math.abs(new Date(heldManual.nextAllowedAt).getTime() - (Date.now() + 69 * 3600000))).toBeLessThan(5000);
      expect(sent === undefined || sent.deferred === undefined).toBe(true);
      expect(checkIn === undefined || checkIn.deferred === undefined).toBe(true);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(2);
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('Hi Di!');
      expect(mockSendCustomerMessage.mock.calls[1][0].body).not.toContain('/rate/');
    });

    test('an unavailable staff-sent-ask lookup holds a queued ask 30 min instead of sending (codex #4141 r2, local P1)', async () => {
      const mock = makeMock({
        customers: [{ id: 'lq-4', first_name: 'Ed', last_name: 'Q', phone: '+19410000155', nearest_location_id: 'bradenton' }],
        review_requests: [{ id: 'rr-lq4', customer_id: 'lq-4', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 't4', location_id: 'bradenton', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() }],
      }, { throwSelectWhen: (q) => q.table === 'sms_log' });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-lq4');

      expect(out).toMatchObject({ deferred: 'spacing_lookup_unavailable' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending');
      expect(row.scheduled_for.getTime()).toBeGreaterThan(Date.now() + 25 * 60000);
    });

    test('the pinned-recipient check runs before the spacing hold: a drifted number is refused, never left queued (codex #4141 r4 P1)', async () => {
      const mock = makeMock({
        customers: [{ id: 'pd-1', first_name: 'Ida', last_name: 'V', phone: '+19410000159', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-pd1', customer_id: 'pd-1', status: 'pending', channel: 'sms', token: 'tpd1', created_at: new Date() }],
        sms_log: [{ id: 'sms-pd1', customer_id: 'pd-1', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-pd1', { expectedPhone: '+15550001111' });

      expect(out).toEqual({ refused: 'approved_phone_drift' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const row = mock.__state.rows.review_requests[0];
      expect(row.scheduled_for == null).toBe(true); // not rescheduled for a number the operator never approved
      expect(row.status).toBe('pending');
    });

    test('a tech-triggered immediate ask held by the 3-day rule reports itself as NOT sent (codex #4141 r3 P2)', async () => {
      const mock = makeMock({
        customers: [{ id: 'ct-1', first_name: 'Sam', last_name: 'R', phone: '+19410000158', nearest_location_id: 'venice' }],
        // A staff-sent link with no request row — the gate stack does not see it; the shared sender does.
        sms_log: [{ id: 'sms-ct1', customer_id: 'ct-1', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const request = await ReviewService.create({ customerId: 'ct-1', triggeredBy: 'tech' });

      expect(request.sendOutcome).toMatchObject({ sent: false, deferred: 'spacing' });
      expect(Math.abs(new Date(request.sendOutcome.nextAllowedAt).getTime() - (Date.now() + 69 * 3600000))).toBeLessThan(5000);
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending');
      expect(new Date(row.scheduled_for).getTime()).toBe(new Date(request.sendOutcome.nextAllowedAt).getTime());
    });

    test('a tech-triggered RESEND of a pending row held by the 3-day rule also reports itself as NOT sent (codex #4141 r4 P2)', async () => {
      const mock = makeMock({
        customers: [{ id: 'ct-2', first_name: 'Sam', last_name: 'R', phone: '+19410000161', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-ex', customer_id: 'ct-2', service_record_id: 'sr-2', status: 'pending', channel: 'sms', token: 'tex', triggered_by: 'tech', created_at: new Date(Date.now() - 600000) }],
        sms_log: [{ id: 'sms-ct2', customer_id: 'ct-2', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const request = await ReviewService.create({ customerId: 'ct-2', serviceRecordId: 'sr-2', triggeredBy: 'tech' });

      expect(request.id).toBe('rr-ex');
      expect(request.sendOutcome).toMatchObject({ sent: false, deferred: 'spacing' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('a lookup-failure hold whose retry cannot be stored throws instead of reporting a queued send (codex #4141 r5 P1)', async () => {
      const mock = makeMock({
        customers: [{ id: 'lf-1', first_name: 'Ida', last_name: 'V', phone: '+19410000162', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-lf1', customer_id: 'lf-1', status: 'pending', channel: 'sms', token: 'tlf1', created_at: new Date() }],
      }, { throwSelectWhen: (q) => q.table === 'sms_log', throwUpdateFor: ['review_requests'] });
      db.mockImplementation(mock);

      // The mock throws on the write; a write that returns 0 rows throws the explicit message. Either way nothing is reported queued.
      await expect(ReviewService.sendSMS('rr-lf1')).rejects.toThrow(/pg blip on update|retry could not be stored/);
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('a pinned send whose customer no longer has ANY recipient is refused as drift, never left queued for the scheduler (codex #4156 r1 P1)', async () => {
      const mock = makeMock({
        // No phone at all now; a staff ask 3 h ago would otherwise hold the row pending.
        customers: [{ id: 'np-1', first_name: 'Ida', last_name: 'V', phone: null, nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-np1', customer_id: 'np-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tnp1', created_at: new Date() }],
        sms_log: [{ id: 'sms-np1', customer_id: 'np-1', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-np1', { expectedPhone: '+15550001111' });

      expect(out).toEqual({ refused: 'approved_phone_drift' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const row = mock.__state.rows.review_requests[0];
      expect(row.scheduled_for == null).toBe(true);
    });

    test('a send whose pre-provider fence cannot be stored is refused before transport', async () => {
      const mock = makeMock({
        customers: [{ id: 'uq-1', first_name: 'Ida', last_name: 'V', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq1', customer_id: 'uq-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuq1', location_id: 'venice', created_at: new Date() }],
        // Every REAL write throws; the ask branch's no-op send-state recheck
        // (status → 'pending', codex #4331 P1) passes, so this case still
        // reaches the provider and fails there, which is what it pins.
      }, { onUpdate: (table, patch) => { if (table === 'review_requests' && patch.status !== 'pending') throw new Error('pg blip on update'); } });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockRejectedValueOnce(new Error('network down'));

      const out = await ReviewService.sendSMS('rr-uq1');

      expect(out).toEqual({ refused: 'send_fence_unstored' });
      expect(out.deferred).toBeUndefined();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('a non-ask send whose pre-send fence cannot be stored is refused before the provider', async () => {
      const mock = makeMock({
        customers: [{ id: 'uq-checkin', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-checkin', customer_id: 'uq-checkin', status: 'pending', channel: 'sms', template_key: 'resolution_check', token: 'tuqc', location_id: 'venice', created_at: new Date() }],
      }, { throwUpdateFor: ['review_requests'] });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-uq-checkin');

      // Pre-push codex P1 on #4331: a non-ask template has no sms_log
      // reservation, so the pending row itself must be fenced BEFORE the
      // provider call. If that fence cannot be stored, nothing is sent — a
      // due row simply retries on its own, with no duplicate risk.
      expect(out).toEqual({ refused: 'send_fence_unstored' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('an ask superseded by a fresh enrollment is refused at the reservation boundary', async () => {
      // sendSMS's own entry read sees a pending row; startReviewSequence's
      // supersede write lands in the window between that read and the send.
      // Commit it as the recheck arrives, so the recheck sees what a real
      // concurrent enrollment would have left behind.
      const mock = makeMock({
        customers: [{ id: 'uq-sup', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-sup', customer_id: 'uq-sup', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqs', location_id: 'venice', created_at: new Date() }],
      }, { onUpdate: (table, patch, state) => {
        if (table === 'review_requests' && patch.status === 'pending') {
          state.rows.review_requests[0].status = 'suppressed';
        }
      } });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-uq-sup');

      // Codex #4331 P1: the ask branch's marker is the sms_log reservation,
      // not the pending row, so it must re-assert 'pending' itself. Sending
      // here would duplicate the new cadence's own Day-0 touch.
      expect(out).toEqual({ refused: 'request_not_sendable' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mock.__state.rows.sms_log || []).toHaveLength(0);
    });

    test('an ask whose send-state recheck throws is refused before the reservation', async () => {
      const mock = makeMock({
        customers: [{ id: 'uq-rc', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-rc', customer_id: 'uq-rc', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqrc', location_id: 'venice', created_at: new Date() }],
      }, { throwUpdateFor: ['review_requests'] });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-uq-rc');

      // Fail closed, exactly as the non-ask fence does: an unverifiable row
      // state is not a sendable one, and a due row retries on its own.
      expect(out).toEqual({ refused: 'send_fence_unstored' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('a transient reservation-write failure retries once, then un-fences the row instead of parking it for 72h (codex #4331 P1)', async () => {
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-resfail', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-resfail', customer_id: 'uq-resfail', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqrf', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
        // Every attempt to insert the sms_log reservation fails (a transient
        // DB blip) — the pre-send fence write on review_requests above this
        // succeeds normally, exactly as it would in production.
      }, { onInsert: (table) => (table === 'sms_log' ? new Error('pg blip on reservation insert') : null) });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-uq-resfail');

      expect(out).toEqual({ refused: 'send_state_unverified' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mock.__state.rows.sms_log || []).toHaveLength(0);
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending');
      // Restored to the pre-fence due date, not left parked 72h out — a
      // failed reservation must not read as "recently asked" for 3 days
      // when nothing was ever sent.
      expect(row.scheduled_for).toEqual(due);
    });

    test('a transient reservation-write failure that succeeds on retry sends normally', async () => {
      const due = new Date(Date.now() - 60000);
      let smsLogInsertAttempts = 0;
      const mock = makeMock({
        customers: [{ id: 'uq-resretry', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-resretry', customer_id: 'uq-resretry', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqrr', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      }, {
        onInsert: (table) => {
          if (table !== 'sms_log') return null;
          smsLogInsertAttempts += 1;
          return smsLogInsertAttempts === 1 ? new Error('pg blip on reservation insert') : null;
        },
      });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-uq-resretry');

      expect(smsLogInsertAttempts).toBe(2);
      expect(out.sent).toBe(true);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('sent');
      expect(row.sms_sent_at).toBeTruthy();
    });

    test('a retry that actually landed is reused, not duplicated, on a second attempt (codex #4331 P2, structural pass, finding 2)', async () => {
      // Simulates a lost COMMIT acknowledgement: the first reservation write
      // truly landed in the DB, but the caller never saw a successful
      // response and retries. The idempotent lookup-under-lock in
      // reserveForRequest must find and reuse that row rather than
      // inserting a second 'sending' reservation for the same request.
      const due = new Date(Date.now() - 60000);
      let smsLogInsertAttempts = 0;
      const mock = makeMock({
        customers: [{ id: 'uq-idem', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-idem', customer_id: 'uq-idem', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqidem', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      }, {
        onInsert: (table, row, state) => {
          if (table !== 'sms_log') return null;
          smsLogInsertAttempts += 1;
          if (smsLogInsertAttempts === 1) {
            // The write actually commits (the row lands in state)...
            state.rows.sms_log = state.rows.sms_log || [];
            state.rows.sms_log.push({ id: 'res-uq-idem', ...row });
            // ...but the caller never sees this response.
            return new Error('COMMIT acknowledgement lost');
          }
          return null;
        },
      });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-uq-idem');

      expect(smsLogInsertAttempts).toBe(1);
      expect(out.sent).toBe(true);
      // Exactly one reservation existed the whole time — the retry reused
      // it (and the accepted send then released it) rather than a second
      // 'sending' row surviving as an orphaned 72h spacing hold.
      expect((mock.__state.rows.sms_log || []).filter((r) => r.status === 'sending')).toHaveLength(0);
    });

    test('(c) an uncertain outcome after renewing a stale reservation schedules retryAt in the future, not the past (codex #4331 P1, pre-push audit on the seam itself)', async () => {
      // A reservation from a PRIOR attempt survived past its own 72h hold
      // (crashed/never settled) — this attempt's reserveForRequest call
      // must renew it (reset created_at to now) rather than reuse its stale
      // timestamp as-is. Before the fix, reservation.reservedAt stayed the
      // 73h-old created_at, so an uncertain outcome's
      // `reservedAt + ASK_SPACING_MS` retryAt landed roughly an hour in the
      // PAST — a "retry" processScheduled would treat as already due.
      const staleAt = new Date(Date.now() - 73 * 3600000);
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-renew', first_name: 'Ida', phone: '+19410000168', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-renew', customer_id: 'uq-renew', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqrenew', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
        sms_log: [{
          id: 'res-uq-renew', customer_id: 'uq-renew', direction: 'outbound', status: 'sending',
          message_body: 'Would you leave us a quick review?', to_phone: '+19410000168',
          metadata: { review_ask_reservation: true, review_request_id: 'rr-uq-renew' },
          created_at: staleAt, updated_at: staleAt,
        }],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_UNKNOWN' });

      const out = await ReviewService.sendSMS('rr-uq-renew');

      expect(out.deferred).toBe('provider_uncertain');
      expect(out.nextAllowedAt).toBeInstanceOf(Date);
      expect(out.nextAllowedAt.getTime()).toBeGreaterThan(Date.now());
      // Exactly one reservation for the request — renewed in place, never a
      // second row.
      const reservations = (mock.__state.rows.sms_log || []).filter((r) => r.status === 'sending');
      expect(reservations).toHaveLength(1);
      expect(reservations[0].id).toBe('res-uq-renew');
      expect(reservations[0].created_at.getTime()).toBeGreaterThan(staleAt.getTime());
    });

    test('a freshCreate reservation-write failure throws through to _createGated instead of parking a null-schedule row (codex #4331 P1, structural pass, finding 1)', async () => {
      const mock = makeMock({
        customers: [{ id: 'fresh-res', first_name: 'Ida', phone: '+19410000180', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-fresh-res', customer_id: 'fresh-res', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tfreshres', location_id: 'venice', created_at: new Date(), scheduled_for: null }],
      }, { onInsert: (table) => (table === 'sms_log' ? new Error('pg blip on reservation insert') : null) });
      db.mockImplementation(mock);

      await expect(ReviewService.sendSMS('rr-fresh-res', { freshCreate: true }))
        .rejects.toMatchObject({ code: 'review_reservation_persistence_failed' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect((mock.__state.rows.sms_log || [])).toHaveLength(0);
    });

    test('a freshCreate reservation-persistence failure removes the newly created request so a fresh retry can proceed (codex #4331 P1, structural pass, finding 1)', async () => {
      let failReservation = true;
      const mock = makeMock({
        customers: [{ id: 'fresh-res2', first_name: 'Synthetic', phone: '+12025550111', nearest_location_id: 'bradenton' }],
      });
      db.mockImplementation(mock);
      const gate = jest.spyOn(ReviewService, 'checkUnscheduledAskGates').mockResolvedValue({ allowed: true });
      const originalSendSMS = ReviewService.sendSMS;
      ReviewService.sendSMS = jest.fn(async (id, opts) => {
        if (failReservation && opts?.freshCreate) {
          throw Object.assign(new Error('reservation persistence failed'), { code: 'review_reservation_persistence_failed' });
        }
        return originalSendSMS.call(ReviewService, id, opts);
      });
      const args = { customerId: 'fresh-res2', triggeredBy: 'admin' };
      try {
        await expect(ReviewService.create(args)).rejects.toMatchObject({ code: 'review_reservation_persistence_failed' });
        // The fresh row this call created is gone — left `pending` with
        // scheduled_for null it could never be picked up by
        // processScheduled, and the Intelligence Bar's 30-day preflight
        // would block a fresh retry for this same customer indefinitely.
        expect(mock.__state.rows.review_requests).toHaveLength(0);
        expect(mockSendCustomerMessage).not.toHaveBeenCalled();

        failReservation = false;
        const retried = await ReviewService.create(args);
        expect(retried).toBeTruthy();
        expect(mock.__state.rows.review_requests).toHaveLength(1);
      } finally {
        gate.mockRestore();
        ReviewService.sendSMS = originalSendSMS;
      }
    });

    test('a proven-unsent ask superseded by a cadence enrolled mid-attempt is retired, not requeued alongside the cadence touch (codex #4331 P1, structural pass, finding 3)', async () => {
      mockGates.reviewSequences = true;
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-cad', first_name: 'Ida', phone: '+19410000165', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-cad', customer_id: 'uq-cad', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqcad', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
        // A cadence enrolled THIS customer while the attempt below was in
        // flight — supersedeQueuedAsks saw this row's (about-to-be-released)
        // reservation and deliberately left it alone.
        review_sequences: [{ id: 'seq-cad', customer_id: 'uq-cad', status: 'active', current_step: 0 }],
      });
      db.mockImplementation(mock);
      // A definitive, retryable not_sent — the shape retryAtForDeferredSend
      // schedules a requeue for.
      mockSendCustomerMessage.mockResolvedValueOnce({
        sent: false, blocked: false, deliveryOutcome: 'not_sent', retryable: true,
        nextAllowedAt: new Date(Date.now() + 5 * 60000).toISOString(), code: 'PROVIDER_FAILURE',
      });

      const out = await ReviewService.sendSMS('rr-uq-cad');

      expect(out).toEqual({ sent: false, failed: 'superseded_by_cadence' });
      const row = mock.__state.rows.review_requests[0];
      // Retired, not requeued alongside the cadence's own Day-0 touch.
      expect(row.status).toBe('suppressed');
      expect((mock.__state.rows.sms_log || []).filter((r) => r.status === 'sending')).toHaveLength(0);
    });

    test('a proven-unsent ask with NO active cadence requeues normally (unchanged by the finding-3 recheck)', async () => {
      mockGates.reviewSequences = true;
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-nocad', first_name: 'Ida', phone: '+19410000166', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-nocad', customer_id: 'uq-nocad', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqnocad', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({
        sent: false, blocked: false, deliveryOutcome: 'not_sent', retryable: true,
        nextAllowedAt: new Date(Date.now() + 5 * 60000).toISOString(), code: 'PROVIDER_FAILURE',
      });

      const out = await ReviewService.sendSMS('rr-uq-nocad');

      expect(out).toMatchObject({ deferred: 'provider_retry' });
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending');
    });

    test('a cadence enrollment racing the retirement recheck wins the row — it stays suppressed, not requeued (codex #4333 P1, GitHub round)', async () => {
      // The exact race under audit: sendSMS's own activeSeq check finds NO
      // active sequence yet (the concurrent startReviewSequence's
      // review_sequences INSERT hasn't landed), but between that read and
      // this function's own write, the SAME concurrent enrollment's
      // supersedeQueuedAsks — which takes a FOR UPDATE lock on this exact
      // row before suppressing it — commits first and flips the row to
      // 'suppressed'. The conditional WHERE on this function's own write
      // (status still 'pending' at write time) is what actually prevents
      // it from silently overwriting that suppression back to 'pending'.
      mockGates.reviewSequences = true;
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-race', first_name: 'Ida', phone: '+19410000170', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-race', customer_id: 'uq-race', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqrace', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
        // No active review_sequences row YET — its INSERT hasn't landed by
        // the time sendSMS's own activeSeq read runs.
      }, {
        onFirst: (table, _q, state) => {
          if (table !== 'review_sequences') return;
          // The moment sendSMS checks for an active cadence (and finds
          // none), the concurrent enrollment's OWN supersede commits —
          // simulated here as an external mutation racing in right at that
          // read, before this function's own conditional write runs.
          const row = state.rows.review_requests.find((r) => r.id === 'rr-uq-race');
          if (row) row.status = 'suppressed';
        },
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({
        sent: false, blocked: false, deliveryOutcome: 'not_sent', retryable: true,
        nextAllowedAt: new Date(Date.now() + 5 * 60000).toISOString(), code: 'PROVIDER_FAILURE',
      });

      const out = await ReviewService.sendSMS('rr-uq-race');

      expect(out).toEqual({ sent: false, failed: 'superseded_by_cadence' });
      // The row stays exactly as the racing enrollment left it — never
      // flipped back to 'pending' or requeued alongside the cadence's own
      // touch (scheduled_for is irrelevant once status is 'suppressed' —
      // processScheduled only ever selects 'pending' rows).
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('suppressed');
    });

    test('the retirement fallback (transaction unavailable) does not revive a row a concurrent cadence just suppressed (codex #4333 P1, GitHub round)', async () => {
      // Same race as above, but this time the transaction ITSELF fails
      // (a blip on its own write) after the concurrent enrollment's
      // supersede already committed — exercising the catch(lockErr)
      // fallback rather than the in-transaction alreadyHandled branch. The
      // fallback's write must carry the SAME `status = 'pending'`
      // condition as the locked path, or it blindly revives the row the
      // race already suppressed.
      mockGates.reviewSequences = true;
      const due = new Date(Date.now() - 60000);
      let updateAttempts = 0;
      const mock = makeMock({
        customers: [{ id: 'uq-fb', first_name: 'Ida', phone: '+19410000171', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-fb', customer_id: 'uq-fb', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqfb', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      }, {
        onFirst: (table, _q, state) => {
          if (table !== 'review_sequences') return;
          // The concurrent enrollment's own supersede commits right as
          // this transaction's activeSeq check runs (finds no active
          // sequence — the enrollment's own INSERT hasn't landed either).
          const row = state.rows.review_requests.find((r) => r.id === 'rr-uq-fb');
          if (row) row.status = 'suppressed';
        },
        onUpdate: (table, patch) => {
          if (table !== 'review_requests' || patch.status !== 'pending' || !patch.scheduled_for) return;
          updateAttempts += 1;
          // The FIRST such write is the transaction's own "requeued" write
          // — it throws (the transaction itself is unavailable, per the
          // audit). The SECOND is the fallback's write, which must succeed
          // (and, by then, correctly match zero rows).
          if (updateAttempts === 1) throw new Error('pg blip on retirement transaction');
        },
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({
        sent: false, blocked: false, deliveryOutcome: 'not_sent', retryable: true,
        nextAllowedAt: new Date(Date.now() + 5 * 60000).toISOString(), code: 'PROVIDER_FAILURE',
      });

      const out = await ReviewService.sendSMS('rr-uq-fb');

      expect(updateAttempts).toBe(2);
      expect(out).toEqual({ sent: false, failed: 'superseded_by_cadence' });
      // The row stays exactly as the racing enrollment left it — the
      // fallback's conditional write found status no longer 'pending' and
      // left it alone, instead of blindly reviving it alongside the
      // cadence's own touch.
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('suppressed');
    });

    test('an accepted send whose post-stamp reservation release throws promotes the reservation instead of losing it (codex #4331 P1, structural pass, finding 5)', async () => {
      // The sent stamp on review_requests SUCCEEDS (a real, confirmed
      // delivery), but the reservation cleanup DELETE that follows it
      // throws — a transient blip on a second, unrelated write. That throw
      // escapes the accepted-handling block (nothing there catches it) into
      // sendSMS's outer catch, whose generic post-throw handler is exactly
      // the "same retry contract on an ordinary thrown exception" branch
      // finding 5 named: every sibling accepted-but-incomplete branch
      // promotes the reservation to durable 'sent' evidence before
      // returning unrecorded — this one didn't, leaving it 'sending' to
      // decay on the 72h sweep despite the ask having actually gone out.
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-promo', first_name: 'Ida', phone: '+19410000167', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-promo', customer_id: 'uq-promo', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqpromo', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      }, { onDelete: (table) => { if (table === 'sms_log') throw new Error('pg blip on reservation release'); } });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-promo' });

      const out = await ReviewService.sendSMS('rr-uq-promo');

      expect(out).toEqual({ sent: true, unrecorded: true });
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('sent');
      expect(row.sms_sent_at).toBeTruthy();
      const reservation = (mock.__state.rows.sms_log || [])[0];
      expect(reservation).toBeTruthy();
      expect(reservation.status).toBe('sent');
    });

    test('a delivered ask whose reservation-release throws is deduped against the real provider log, not double-counted as a manual ask (codex #4333 P1, seam pre-push audit)', async () => {
      // "Reservation cleanup fails" from the audit: the sent stamp on
      // review_requests SUCCEEDS (sms_sent_at is set), but the reservation
      // release that follows it throws. sendCustomerMessage's OWN send
      // ALSO logs its own row under the same review_request_id — exactly
      // what the real pipeline does independently of this reservation
      // (twilio.js's own sms_log insert). Before the fix, promote() would
      // have marked the placeholder 'sent' too, leaving TWO outbound
      // 'sent' rows for one ask; lastManualAskAt pairs at most one row per
      // sms_sent_at, so the extra row reads as an unmatched manual ask and
      // would permanently stop the next cadence step (manual_ask_recent)
      // that never actually saw a manual send.
      let delAttempts = 0;
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-dedup', first_name: 'Ida', phone: '+19410000169', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-dedup', customer_id: 'uq-dedup', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tuqdedup', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      }, {
        onDelete: (table) => {
          if (table !== 'sms_log') return;
          delAttempts += 1;
          // The FIRST delete is the original post-stamp release — it
          // throws (the reservation-cleanup failure under audit). The
          // SECOND is promote()'s own dedup release once it finds the
          // real provider row — it must succeed.
          if (delAttempts === 1) throw new Error('pg blip on reservation release');
        },
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockImplementationOnce(async () => {
        mock.__state.rows.sms_log.push({
          id: 'real-send-1', customer_id: 'uq-dedup', direction: 'outbound', status: 'sent',
          message_body: 'Would you leave us a quick review?', twilio_sid: 'SM-real',
          metadata: { review_request_id: 'rr-uq-dedup' }, created_at: new Date(), updated_at: new Date(),
        });
        return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-real' };
      });

      const out = await ReviewService.sendSMS('rr-uq-dedup');

      expect(out).toEqual({ sent: true, unrecorded: true });
      expect(delAttempts).toBeGreaterThanOrEqual(2);
      // Deduplicated: the reservation was released (not promoted) once the
      // real provider row was found — exactly ONE 'sent'/'delivered'
      // outbound row for this request, not two.
      const sentRows = (mock.__state.rows.sms_log || []).filter((r) => ['sent', 'delivered'].includes(r.status));
      expect(sentRows).toHaveLength(1);
      expect(sentRows[0].id).toBe('real-send-1');

      // The stamp DID land before the release threw, so review-ask-
      // history's pairing correctly recognizes this as the pipeline's own
      // touch, not a manual ask — the next cadence step is not wrongly
      // blocked by manual_ask_recent.
      const row = mock.__state.rows.review_requests[0];
      expect(row.sms_sent_at).toBeTruthy();
      const history = require('../services/review-ask-history');
      const manualAt = await history.lastManualAskAt('uq-dedup', { since: new Date(Date.now() - 86400000) });
      expect(manualAt).toBeNull();
    });

    test('reconciliation proving a stranded ask unsent also clears its reservation, so the requeued retry is not held by the 3-day rule (codex #4331 P1)', async () => {
      const staleClaimedAt = new Date(Date.now() - 20 * 60000); // past INLINE_CLAIM_STALE_MS (10 min)
      const mock = makeMock({
        customers: [{ id: 'strand-1', first_name: 'Jo', phone: '+19410000199', nearest_location_id: 'venice' }],
        review_requests: [{
          id: 'rr-strand-1', customer_id: 'strand-1', status: 'sending', channel: 'sms',
          template_key: 'day0_ask', token: 'tstrand1', location_id: 'venice',
          created_at: new Date(Date.now() - 5 * 3600000), claimed_at: staleClaimedAt,
          triggered_by: 'cron', sms_sent_at: null,
        }],
        // The reservation the ask's own send opened before the provider call
        // — never resolved, because that attempt's outcome came back uncertain.
        sms_log: [{
          id: 'res-strand-1', customer_id: 'strand-1', direction: 'outbound', status: 'sending',
          message_body: 'Would you leave us a quick review?',
          metadata: { review_ask_reservation: true, review_request_id: 'rr-strand-1' },
          created_at: staleClaimedAt,
        }],
      });
      db.mockImplementation(mock);
      // _inlineSendEvidence's provider-lookup pass must return a definitive
      // "no message found" for this to prove unsent rather than stay
      // unavailable — the real Twilio client is absent in this test process,
      // which the module reports as `unavailable`, not `found: false`.
      const TwilioService = require('../services/twilio');
      const findSpy = jest.spyOn(TwilioService, 'findOutboundMessageSince').mockResolvedValue({ found: false });

      try {
        // Bypasses _strandedSendPage's own query (this harness doesn't model
        // knex's OR-group builders) and drives the reconciliation logic under
        // test directly with the exact row shape that page selects.
        const outcome = await ReviewService._reconcileStrandedBatch(
          [{
            id: 'rr-strand-1', customer_id: 'strand-1', token: 'tstrand1', claimed_at: staleClaimedAt,
            sequence_id: null, sequence_step: null, channel: 'sms', template_key: 'day0_ask',
          }],
          new Date(Date.now() - 10 * 60000),
        );

        expect(outcome).toEqual({ finished: 0, released: 1 });
        const row = mock.__state.rows.review_requests[0];
        expect(row.status).toBe('pending');
        expect(row.claimed_at).toBeNull();
        // The proven-unsent reservation is cleared, not left to read as a
        // recent ask for the next 72h.
        expect(mock.__state.rows.sms_log).toHaveLength(0);

        // The requeued retry must not be held by _askSpacingHold reading the
        // (now-gone) reservation as a prior ask inside the last 72h.
        const resent = await ReviewService.sendSMS('rr-strand-1');
        expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
        expect(resent.sent).toBe(true);
      } finally {
        findSpy.mockRestore();
      }
    });

    test('a non-ask uncertain send whose deferred write fails stays fenced, not due (pre-push codex P1 on #4331)', async () => {
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-checkin2', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-checkin2', customer_id: 'uq-checkin2', status: 'pending', channel: 'sms', template_key: 'resolution_check', token: 'tuqc2', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      }, { onUpdate: (table, patch) => { if (table === 'review_requests' && patch.status === 'deferred') throw new Error('pg blip on deferred write'); } });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'uncertain', retryable: true, code: 'PROVIDER_ERROR' });

      const out = await ReviewService.sendSMS('rr-uq-checkin2');

      // codex #4338 P1 round 3: the deferred write's failure never escapes
      // to the outer catch's 5-minute retry — the outcome is known ambiguous.
      expect(out).toEqual({ deferred: 'provider_uncertain', nextAllowedAt: null });
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      // And the row is NOT left due: the pre-send fence pushed scheduled_for
      // past the spacing window, so processScheduled cannot resend a text the
      // customer may already hold.
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending');
      expect(row.scheduled_for.getTime()).toBeGreaterThan(Date.now() + 71 * 3600000);
    });

    test('an accepted non-ask send clears its pre-send fence with the sent stamp', async () => {
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'uq-checkin3', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-uq-checkin3', customer_id: 'uq-checkin3', status: 'pending', channel: 'sms', template_key: 'resolution_check', token: 'tuqc3', location_id: 'venice', created_at: new Date(), scheduled_for: due }],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-ok' });

      await ReviewService.sendSMS('rr-uq-checkin3');

      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('sent');
      expect(row.scheduled_for).toEqual(due);
    });

    test('processScheduled counts only delivered sends — a held row is reported held (codex #4156 r1 P2)', async () => {
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [
          { id: 'ps-1', first_name: 'Al', last_name: 'S', phone: '+19410000165', nearest_location_id: 'venice' },
          { id: 'ps-2', first_name: 'Bo', last_name: 'S', phone: '+19410000166', nearest_location_id: 'venice' },
        ],
        review_requests: [
          { id: 'rr-ps1', customer_id: 'ps-1', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 'tps1', location_id: 'venice', scheduled_for: due, created_at: new Date() },
          { id: 'rr-ps2', customer_id: 'ps-2', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 'tps2', location_id: 'venice', scheduled_for: due, created_at: new Date() },
        ],
        // ps-2 was hand-asked 3 h ago: the shared sender holds its row.
        sms_log: [{ id: 'sms-ps2', customer_id: 'ps-2', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.processScheduled();

      expect(out).toEqual({ sent: 1, held: 1, refused: 0 });
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    test('the 3-day anchor is the staff text itself when it followed an automated ask by minutes (codex #4156 r1 P2)', async () => {
      const autoAt = new Date(Date.now() - 3 * 3600000);
      const manualAt = new Date(autoAt.getTime() + 5 * 60000); // hand-sent 5 min after the cadence text
      const mock = makeMock({
        customers: [{ id: 'mm-1', first_name: 'Cy', last_name: 'N', phone: '+19410000167', nearest_location_id: 'venice' }],
        review_requests: [
          { id: 'rr-mm-auto', customer_id: 'mm-1', channel: 'sms', status: 'sent', template_key: 'day0_ask', sms_sent_at: autoAt, created_at: autoAt, token: 'tmma' },
          { id: 'rr-mm-q', customer_id: 'mm-1', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 'tmmq', location_id: 'venice', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() },
        ],
        sms_log: [
          { id: 'sms-mm-auto', customer_id: 'mm-1', direction: 'outbound', status: 'delivered', message_body: 'Hi Cy! Would you leave us a review? https://g.page/r/waves/review', created_at: autoAt },
          { id: 'sms-mm-manual', customer_id: 'mm-1', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: manualAt },
        ],
      });
      db.mockImplementation(mock);

      const at = await ReviewService.manualReviewAskSentRecently('mm-1', { since: new Date(Date.now() - 72 * 3600000), failClosed: true, returnAt: true });
      expect(at.getTime()).toBe(manualAt.getTime());

      const held = await ReviewService.sendSMS('rr-mm-q');
      expect(held).toMatchObject({ deferred: 'spacing' });
      expect(new Date(held.nextAllowedAt).getTime()).toBe(manualAt.getTime() + 72 * 3600000);
    });

    test('a policy-blocked immediate ask (opt-out) is reported unsent and blocked, never sent (codex #4156 r2 P2)', async () => {
      const mock = makeMock({
        customers: [{ id: 'bk-1', first_name: 'Ona', last_name: 'P', phone: '+19410000168', nearest_location_id: 'venice' }],
        // A tech resend of its own pending templated row (the r4 resend path).
        review_requests: [{ id: 'rr-bk1', customer_id: 'bk-1', service_record_id: 'sr-bk1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tbk1', location_id: 'venice', triggered_by: 'tech', created_at: new Date(Date.now() - 600000) }],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', blocked: true, code: 'OPTED_OUT', auditLogId: 'audit-bk' });

      const request = await ReviewService.create({ customerId: 'bk-1', serviceRecordId: 'sr-bk1', triggeredBy: 'tech' });

      expect(request.id).toBe('rr-bk1');
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);

      expect(request.sendOutcome).toEqual({ sent: false, failed: 'blocked', code: 'OPTED_OUT', nextAllowedAt: null });
      expect(mock.__state.rows.review_requests[0].status).toBe('suppressed');
    });

    test('an upstream suppression sentinel suppresses the ask instead of queueing a provider retry', async () => {
      const mock = makeMock({
        customers: [{ id: 'ss-1', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-ss1', customer_id: 'ss-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tss1', location_id: 'venice', created_at: new Date() }],
      });
      db.mockImplementation(mock);
      // The kill switch's shape: sent:true, but the sid is a sentinel and no
      // customer SMS left. No blocked/retryable flag rides along.
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: true, deliveryOutcome: 'not_sent', providerMessageId: 'template-disabled', auditLogId: 'audit-ss' });

      const out = await ReviewService.sendSMS('rr-ss1');

      // Codex #4331 P1: this used to reach the blind five-minute provider
      // retry, so suppressed rows piled up and would all fire at once the
      // moment the template was re-enabled.
      expect(out).toMatchObject({ blocked: true });
      expect(out.deferred).toBeUndefined();
      expect(mock.__state.rows.review_requests[0].status).toBe('suppressed');
    });

    test('a request whose earlier attempt was accepted is repaired and never re-sent', async () => {
      const acceptedAt = new Date(Date.now() - 80 * 3600000);
      const mock = makeMock({
        customers: [{ id: 'ad-1', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        // Due again: the reservation has aged past the 72-hour window, so
        // nothing else holds this row back any more.
        review_requests: [{ id: 'rr-ad1', customer_id: 'ad-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tad1', location_id: 'venice', created_at: acceptedAt, scheduled_for: new Date(Date.now() - 60000) }],
        // The promoted reservation from that accepted-but-unstamped attempt.
        sms_log: [{ id: 'res-ad1', customer_id: 'ad-1', direction: 'outbound', status: 'sent', message_body: 'Would you leave us a quick review?', created_at: acceptedAt, updated_at: acceptedAt, metadata: JSON.stringify({ review_ask_reservation: true, review_request_id: 'rr-ad1' }) }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-ad1');

      expect(out).toEqual({ refused: 'already_delivered' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('sent');
      expect(row.sms_sent_at).toEqual(acceptedAt);
    });

    test('a resolved reservation belonging to a DIFFERENT request never blocks this one', async () => {
      const mock = makeMock({
        customers: [{ id: 'ad-2', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-ad2', customer_id: 'ad-2', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tad2', location_id: 'venice', created_at: new Date() }],
        sms_log: [{ id: 'res-other', customer_id: 'ad-2', direction: 'outbound', status: 'sent', message_body: 'Would you leave us a quick review?', created_at: new Date(Date.now() - 200 * 3600000), updated_at: new Date(Date.now() - 200 * 3600000), metadata: JSON.stringify({ review_ask_reservation: true, review_request_id: 'rr-someone-else' }) }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-ad2');

      expect(out).not.toMatchObject({ refused: 'already_delivered' });
    });

    test('an accepted ask whose sent stamp fails keeps its reservation as durable delivery evidence', async () => {
      const mock = makeMock({
        customers: [{ id: 'un-1', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-un1', customer_id: 'un-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tun1', location_id: 'venice', created_at: new Date() }],
        // Only the sent stamp fails; the recheck's no-op write still passes.
      }, { onUpdate: (table, patch) => { if (table === 'review_requests' && patch.sms_sent_at) throw new Error('pg blip on sent stamp'); } });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-un1');

      // Codex #4331 P1: left 'sending', the reservation would be expired by
      // the 72-hour sweep as an unresolved marker and processScheduled would
      // re-send this still-pending row. Definite acceptance must not decay
      // the way uncertainty does.
      expect(out).toEqual({ sent: true, unrecorded: true });
      const reservation = mock.__state.rows.sms_log[0];
      expect(reservation.status).toBe('sent');
      expect(JSON.parse(reservation.metadata).review_ask_reservation).toBe(true);
    });

    test('an ask refused before the provider is reported unsent by its reason, never sent (codex #4331 P1)', async () => {
      const mock = makeMock({
        customers: [{ id: 'rf-1', first_name: 'Ona', last_name: 'P', phone: '+19410000168', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-rf1', customer_id: 'rf-1', service_record_id: 'sr-rf1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'trf1', location_id: 'venice', triggered_by: 'tech', created_at: new Date(Date.now() - 600000) }],
        // The enrollment's supersede write lands in the recheck window.
      }, { onUpdate: (table, patch, state) => {
        if (table === 'review_requests' && patch.status === 'pending') {
          state.rows.review_requests[0].status = 'suppressed';
        }
      } });
      db.mockImplementation(mock);

      const request = await ReviewService.create({ customerId: 'rf-1', serviceRecordId: 'sr-rf1', triggeredBy: 'tech' });

      // The provider was never called, so /tech-trigger must not report a
      // send. Only approved_phone_drift skips this, because its callers turn
      // it into a thrown 409 instead.
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(request.sendOutcome).toEqual({ sent: false, failed: 'request_not_sendable', nextAllowedAt: null });
    });

    test('a reconciliation-only send is reported as uncertain, never as an automatic retry', async () => {
      const mock = makeMock({
        customers: [{ id: 'unc-tech', first_name: 'Ona', phone: '+19410000168', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-unc-tech', customer_id: 'unc-tech', service_record_id: 'sr-unc-tech', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'unc-tech-token', location_id: 'venice', triggered_by: 'tech', created_at: new Date() }],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockImplementationOnce(async () => {
        mock.__state.rows.review_requests[0].status = 'sending';
        return { sent: false, code: 'PROVIDER_FAILURE', retryable: true };
      });

      const request = await ReviewService.create({ customerId: 'unc-tech', serviceRecordId: 'sr-unc-tech', triggeredBy: 'tech' });

      expect(request.sendOutcome).toMatchObject({ sent: false, uncertain: true, nextAllowedAt: null });
      expect(request.sendOutcome.deferred).toBeUndefined();
      expect(mock.__state.rows.review_requests[0].status).toBe('sending');
    });

    test('a repaired already-delivered ask is reported DELIVERED to /tech-trigger, not as an unsent failure', async () => {
      // The opposite error from the unsent-outcome rule above: the earlier
      // attempt WAS accepted, so the customer holds this ask. Reporting it
      // as a failure ('this customer cannot receive review texts right now')
      // sends a tech chasing the same customer through another channel over
      // a text that already landed (pre-push P1 on the main merge).
      const acceptedAt = new Date(Date.now() - 80 * 3600000);
      const mock = makeMock({
        customers: [{ id: 'adr-1', first_name: 'Ida', phone: '+19410000164', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-adr1', customer_id: 'adr-1', service_record_id: 'sr-adr1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tadr1', location_id: 'venice', triggered_by: 'tech', created_at: acceptedAt, scheduled_for: new Date(Date.now() - 60000) }],
        sms_log: [{ id: 'res-adr1', customer_id: 'adr-1', direction: 'outbound', status: 'sent', message_body: 'Would you leave us a quick review?', created_at: acceptedAt, updated_at: acceptedAt, metadata: JSON.stringify({ review_ask_reservation: true, review_request_id: 'rr-adr1' }) }],
      });
      db.mockImplementation(mock);

      const request = await ReviewService.create({ customerId: 'adr-1', serviceRecordId: 'sr-adr1', triggeredBy: 'tech' });

      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(request.sendOutcome).toEqual({ sent: true, alreadyDelivered: true });
      expect(request.sendOutcome.failed).toBeUndefined();
    });

    test('one row that THROWS does not abort the rest of the scheduled batch', async () => {
      // sendSMS has throw paths of its own now (_askSpacingHold's
      // REVIEW_RETRY_PERSISTENCE_FAILED, the pin-persistence write). Before
      // the per-row guard, the first such row ended the tick and every later
      // due request went unprocessed (pre-push P1 on the main merge).
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [
          { id: 'batch-1', first_name: 'Ann', phone: '+19410000181', nearest_location_id: 'venice' },
          { id: 'batch-2', first_name: 'Bea', phone: '+19410000182', nearest_location_id: 'venice' },
        ],
        review_requests: [
          { id: 'rr-b1', customer_id: 'batch-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tb1', location_id: 'venice', scheduled_for: due, created_at: due },
          { id: 'rr-b2', customer_id: 'batch-2', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tb2', location_id: 'venice', scheduled_for: due, created_at: due },
        ],
      });
      db.mockImplementation(mock);
      const realSend = ReviewService.sendSMS.bind(ReviewService);
      const sendSpy = jest.spyOn(ReviewService, 'sendSMS').mockImplementation(async (id) => {
        if (id === 'rr-b1') throw Object.assign(new Error('spacing hold could not be stored'), { code: 'review_retry_persistence_failed' });
        return realSend(id);
      });
      mockSendCustomerMessage.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-b2', auditLogId: 'audit-b2' });

      try {
        const out = await ReviewService.processScheduled();
        expect(sendSpy).toHaveBeenCalledTimes(2); // the throw did not end the loop
        expect(out.sent).toBe(1);
        expect(out.held).toBe(1);
        expect(mock.__state.rows.review_requests.find(row => row.id === 'rr-b2').status).toBe('sent');
      } finally { sendSpy.mockRestore(); }
    });

    test('an immediate ask with no consented recipient is reported unsent (suppressed), never sent (codex #4156 r2 P2)', async () => {
      const mock = makeMock({
        customers: [{ id: 'nc-1', first_name: 'Uma', last_name: 'P', phone: null, nearest_location_id: 'venice' }],
      });
      db.mockImplementation(mock);

      const request = await ReviewService.create({ customerId: 'nc-1', triggeredBy: 'tech' });

      expect(request.sendOutcome).toEqual({ sent: false, failed: 'suppressed', nextAllowedAt: null });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('a pinned send held by the 3-day rule keeps its pin: the scheduler retry refuses a recipient changed during the hold (codex #4156 r3 P1)', async () => {
      const mock = makeMock({
        customers: [{ id: 'pp-1', first_name: 'Ida', last_name: 'V', phone: '+19410000169', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-pp1', customer_id: 'pp-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tpp1', location_id: 'venice', created_at: new Date() }],
        sms_log: [{ id: 'sms-pp1', customer_id: 'pp-1', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const held = await ReviewService.sendSMS('rr-pp1', { expectedPhone: '+19410000169' });
      expect(held).toMatchObject({ deferred: 'spacing' });
      const row = mock.__state.rows.review_requests[0];
      expect(row.approved_phone).toBe('+19410000169');

      // The hold elapses; the customer's number changed meanwhile; the scheduler re-sends with no pin argument.
      mock.__state.rows.sms_log.length = 0;
      row.scheduled_for = new Date(Date.now() - 60000);
      mock.__state.rows.customers[0].phone = '+15550009999';
      const retry = await ReviewService.sendSMS('rr-pp1');

      expect(retry).toEqual({ refused: 'approved_phone_drift' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();

      // The scheduler parks a refused row so it is not re-selected every tick
      // and cannot send under the stale approval later (codex #4156 r4 P1).
      const out = await ReviewService.processScheduled();
      expect(out).toEqual({ sent: 0, held: 0, refused: 1 });
      expect(row.status).toBe('suppressed');
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('scheduler refusal parking keeps the customer lock until cleanup finishes', async () => {
      const mock = makeMock({
        customers: [{ id: 'park-lock', first_name: 'Synthetic', phone: '+12025550999' }],
        review_requests: [{ id: 'park-row', customer_id: 'park-lock', status: 'pending', channel: 'sms',
          approved_phone: '+12025550101', scheduled_for: new Date(Date.now() - 60000) }],
      });
      db.mockImplementation(mock);
      let entered, finish;
      const started = new Promise(resolve => { entered = resolve; });
      const wait = new Promise(resolve => { finish = resolve; });
      const realPark = ReviewService._parkRequestVerified.bind(ReviewService);
      const park = jest.spyOn(ReviewService, '_parkRequestVerified').mockImplementation(async (...args) => {
        entered(); await wait; return realPark(...args);
      });
      const tick = ReviewService.processScheduled();
      try {
        await started;
        const competing = jest.fn();
        expect(await require('../services/review-ask-dispatch').dispatchReviewAsk('park-lock', competing))
          .toMatchObject({ code: 'REVIEW_SEND_BUSY' });
        expect(competing).not.toHaveBeenCalled();
      } finally { finish(); }
      try {
        expect(await tick).toMatchObject({ refused: 1 });
        expect(mock.__state.rows.review_requests[0].status).toBe('suppressed');
      } finally { park.mockRestore(); }
    });

    test('an unpinned send with no consented recipient is suppressed before the 3-day hold can leave it queued (codex #4156 r3 P2)', async () => {
      const mock = makeMock({
        customers: [{ id: 'nr-1', first_name: 'Uma', last_name: 'P', phone: null, nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-nr1', customer_id: 'nr-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tnr1', location_id: 'venice', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() }],
        sms_log: [{ id: 'sms-nr1', customer_id: 'nr-1', direction: 'outbound', status: 'delivered', message_body: 'Here is our Google review link https://g.page/r/waves/review', created_at: new Date(Date.now() - 3 * 3600000) }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.sendSMS('rr-nr1');

      expect(out).toBeUndefined();
      expect(mock.__state.rows.review_requests[0].status).toBe('suppressed');
      expect(mock.__state.rows.review_requests[0].scheduled_for.getTime()).toBeLessThan(Date.now());
    });

    test('an idempotent tech re-trigger that finds a suppressed, failed or email-only row reports it unsent (codex #4156 r3 P2)', async () => {
      const mock = makeMock({
        customers: [{ id: 'ir-1', first_name: 'Ona', last_name: 'P', phone: '+19410000170', nearest_location_id: 'venice' }],
        review_requests: [
          { id: 'rr-ir-s', customer_id: 'ir-1', service_record_id: 'sr-ir-s', status: 'suppressed', channel: 'sms', token: 'tirs', created_at: new Date() },
          { id: 'rr-ir-e', customer_id: 'ir-1', service_record_id: 'sr-ir-e', status: 'sent', channel: 'email', sent_at: new Date(), token: 'tire', created_at: new Date() },
          { id: 'rr-ir-d', customer_id: 'ir-1', service_record_id: 'sr-ir-d', status: 'sent', channel: 'sms', sms_sent_at: new Date(), token: 'tird', created_at: new Date() },
        ],
      });
      db.mockImplementation(mock);

      const suppressed = await ReviewService.create({ customerId: 'ir-1', serviceRecordId: 'sr-ir-s', triggeredBy: 'tech' });
      const emailOnly = await ReviewService.create({ customerId: 'ir-1', serviceRecordId: 'sr-ir-e', triggeredBy: 'tech' });
      const delivered = await ReviewService.create({ customerId: 'ir-1', serviceRecordId: 'sr-ir-d', triggeredBy: 'tech' });

      expect(suppressed.sendOutcome).toEqual({ sent: false, failed: 'suppressed', nextAllowedAt: null });
      expect(emailOnly.sendOutcome).toEqual({ sent: false, failed: 'email_only', nextAllowedAt: null });
      expect(delivered.sendOutcome).toBeUndefined();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('a provider failure on an immediate send reports the queued retry, so create() can attach it (codex #4141 r5 P2)', async () => {
      const mock = makeMock({
        customers: [{ id: 'pf-1', first_name: 'Ida', last_name: 'V', phone: '+19410000163', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-pf1', customer_id: 'pf-1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tpf1', location_id: 'venice', created_at: new Date() }],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', blocked: false, code: 'PROVIDER_ERROR' });

      const out = await ReviewService.sendSMS('rr-pf1');

      expect(out).toMatchObject({ deferred: 'provider_retry' });
      const row = mock.__state.rows.review_requests[0];
      expect(new Date(row.scheduled_for).getTime()).toBe(new Date(out.nextAllowedAt).getTime());
      expect(row.status).toBe('pending');
    });

    test('a transient accepted stamp failure is repaired without sending the queued request again', async () => {
      let failStamp = true;
      const mock = makeMock({
        customers: [{ id: 'stamp-c', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'stamp-r', customer_id: 'stamp-c', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'stamp-token', location_id: 'venice', scheduled_for: new Date(Date.now() - 60000), created_at: new Date() }],
      }, {
        onUpdate(table, patch) {
          if (table === 'review_requests' && patch.sms_sent_at && failStamp) {
            failStamp = false;
            throw new Error('transient stamp failure');
          }
        },
      });
      db.mockImplementation(mock);

      await ReviewService.sendSMS('stamp-r');

      expect(mock.__state.rows.review_requests[0]).toMatchObject({ status: 'sent', sms_sent_at: expect.any(Date) });
      expect(mock.__state.rows.sms_log).toHaveLength(0);
      jest.useFakeTimers().setSystemTime(new Date(Date.now() + 73 * 3600000));
      try {
        await ReviewService.processScheduled();
        expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    test('an uncertain shared-sender handoff retains its reservation and schedules no retry inside 72h', async () => {
      const mock = makeMock({
        customers: [{ id: 'pf-u1', first_name: 'Ida', last_name: 'V', phone: '+19410000163', nearest_location_id: 'venice' }],
        review_requests: [{ id: 'rr-pfu1', customer_id: 'pf-u1', status: 'pending', channel: 'sms', template_key: 'day0_ask', token: 'tpfu1', location_id: 'venice', created_at: new Date() }],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'uncertain', retryable: true, code: 'PROVIDER_ERROR' });

      const out = await ReviewService.sendSMS('rr-pfu1');

      expect(out).toMatchObject({ deferred: 'provider_uncertain' });
      expect(new Date(out.nextAllowedAt).getTime()).toBeGreaterThanOrEqual(Date.now() + 72 * 3600000 - 1000);
      expect(mock.__state.rows.review_requests[0].status).toBe('pending');
      expect(mock.__state.rows.review_requests[0].sms_sent_at).toBeUndefined();
      const reservation = mock.__state.rows.sms_log[0];
      expect(reservation.status).toBe('sending');
      expect(JSON.parse(reservation.metadata).review_ask_reservation).toBe(true);
    });

    test('the runner anchors to the LATER delivered channel — a Both ask whose email retried after the text (codex #4154 r2 P1)', async () => {
      const smsAt = new Date(Date.now() - 80 * 3600000); // 80 h ago: alone, the reminder would send
      const emailAt = new Date(Date.now() - 20 * 3600000); // the email leg went out 20 h ago
      const fx = fixture('seq-lt', { lastAskAgoMs: 80 * 3600000 });
      fx.review_requests[0] = { ...fx.review_requests[0], channel: 'both', sms_sent_at: smsAt, sent_at: emailAt, created_at: smsAt };
      const mock = makeMock(fx);
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(out).toMatchObject({ sent: 0, deferred: 1 });
      const seq = mock.__state.rows.review_sequences[0];
      expect(parse(seq.decision)).toMatchObject({ reason: 'spacing' });
      // weekdaysOnly is not set on the default fixture step, so the hold is exactly email + 72 h
      expect(new Date(seq.next_run_at).getTime()).toBe(emailAt.getTime() + 72 * 3600000);
    });

    test('the first ask has no timing gate: a Day-0 step with no prior ask sends at its scheduled time', async () => {
      const mock = makeMock({
        customers: [{ id: 'fa-c', first_name: 'Ana', last_name: 'M', phone: '+19410000151', nearest_location_id: 'sarasota' }],
        review_sequences: [{
          id: 'seq-fa', customer_id: 'fa-c', status: 'active', current_step: 0, touches_sent: 0, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }]),
          started_at: new Date(Date.now() - 600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
    });
  });

  test('"Customer asked for the link" against an ACTIVE cadence is recorded on that cadence, its schedule untouched (codex #4140 r4 P2)', async () => {
    mockGates.reviewSequences = true;
    const nextRun = new Date(Date.now() + 3 * 3600000);
    const mock = makeMock({
      customers: [{ id: 'aa-1', first_name: 'Lee', last_name: 'K', phone: '+19410000144', nearest_location_id: 'venice' }],
      review_sequences: [{ id: 'seq-aa1', customer_id: 'aa-1', status: 'active', current_step: 1, touches_sent: 1, plan: JSON.stringify([{ day: 0 }, { day: 4 }]), started_at: new Date(), next_run_at: nextRun, updated_at: new Date(Date.now() - 3600000), decision: JSON.stringify({ reason: 'follow_up_scheduled', ownerAction: 'none' }) }],
    });
    db.mockImplementation(mock);
    const requested = { by: 'tech-1', byName: 'Adam', at: new Date().toISOString(), source: 'completion_panel' };

    const result = await ReviewService.startReviewSequence({ customerId: 'aa-1', serviceType: 'pest control', techName: 'Adam', customerRequested: requested, decision: { reason: 'customer_requested' } });

    expect(result).toMatchObject({ started: false, reason: 'already_active', requestRecorded: true });
    expect(mock.__state.rows.review_sequences).toHaveLength(1);
    const active = mock.__state.rows.review_sequences[0];
    const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
    expect(parse(active.customer_requested)).toEqual(requested);
    // Schedule and decision belong to the running cadence; the runner's claim
    // stamp (updated_at) is not refreshed by a request capture.
    expect(active.next_run_at).toBe(nextRun);
    expect(parse(active.decision)).toMatchObject({ reason: 'follow_up_scheduled' });
    expect(active.updated_at.getTime()).toBeLessThan(Date.now() - 3000000);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a request capture survives the enrollment race — a unique-index loss records it on the WINNING cadence (codex #4140 r9 P2)', async () => {
    mockGates.reviewSequences = true;
    const requested = { by: 'tech-2', byName: 'Bea', at: new Date().toISOString(), source: 'completion_panel' };
    // No active row at the up-front lookup; another enrollment wins the
    // unique index between that lookup and this insert.
    const mock = makeMock({
      customers: [{ id: 'rc-1', first_name: 'Ray', last_name: 'C', phone: '+19410000146', nearest_location_id: 'venice' }],
    }, {
      onInsert: (table, row, state) => {
        if (table !== 'review_sequences' || row.customer_id !== 'rc-1') return null;
        state.rows.review_sequences.push({ id: 'seq-winner', customer_id: 'rc-1', status: 'active', current_step: 0, touches_sent: 0, plan: '[{"day":0}]', started_at: new Date(), next_run_at: new Date(Date.now() + 3600000) });
        return Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      },
    });
    db.mockImplementation(mock);

    const result = await ReviewService.startReviewSequence({ customerId: 'rc-1', serviceType: 'pest control', techName: 'Bea', customerRequested: requested, decision: { reason: 'customer_requested' } });

    expect(result).toMatchObject({ started: false, reason: 'already_active', requestRecorded: true });
    const winner = mock.__state.rows.review_sequences.find((r) => r.id === 'seq-winner');
    expect(JSON.parse(winner.customer_requested)).toEqual(requested);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test.each([false, true])('the first request capture survives a later completion (concurrent writer: %s)', async (concurrent) => {
    const first = { by: 'first-tech', at: '2030-01-01T16:00:00Z', source: 'completion_panel' };
    const later = { by: 'later-tech', at: '2030-01-02T16:00:00Z', source: 'completion_panel' };
    const mock = makeMock({
      customers: [{ id: 'capture-once' }],
      review_sequences: [{ id: 'capture-seq', customer_id: 'capture-once', status: 'active',
        customer_requested: concurrent ? null : JSON.stringify(first) }],
    }, {
      onUpdate: (table, patch, state) => {
        if (concurrent && table === 'review_sequences' && patch.customer_requested) {
          state.rows.review_sequences[0].customer_requested = JSON.stringify(first);
        }
      },
    });
    db.mockImplementation(mock);
    const result = await ReviewService.startReviewSequence({ customerId: 'capture-once', customerRequested: later });
    expect(result).toMatchObject({ reason: 'already_active', requestRecorded: true });
    expect(JSON.parse(mock.__state.rows.review_sequences[0].customer_requested)).toEqual(first);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('request capture retries enrollment when the active cadence settles before the update', async () => {
    const requested = { by: 'tech-1', at: new Date().toISOString(), source: 'completion_panel' };
    const firstTouchAt = new Date(Date.now() + 3600000);
    const mock = makeMock({
      customers: [{ id: 'capture-race' }],
      review_sequences: [{ id: 'settled', customer_id: 'capture-race', status: 'active' }],
    }, {
      onUpdate: (table, patch, state) => {
        if (table === 'review_sequences' && patch.customer_requested) state.rows.review_sequences[0].status = 'completed';
      },
    });
    db.mockImplementation(mock);

    const result = await ReviewService.startReviewSequence({ customerId: 'capture-race', serviceType: 'pest control', techName: 'Bea', customerRequested: requested, firstTouchAt });

    expect(result).toMatchObject({ started: true, scheduledFor: firstTouchAt });
    expect(JSON.parse(result.sequence.customer_requested)).toEqual(requested);
    expect(mock.__state.rows.review_sequences[0].customer_requested).toBeUndefined();
    expect(mock.__state.rows.review_sequences.filter(row => row.status === 'active')).toHaveLength(1);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test.each([false, true])('a vanished unique-index winner retries with the delivery cap rechecked (delivered: %s)', async (delivered) => {
    const requested = { by: 'tech-1', at: new Date().toISOString(), source: 'completion_panel' };
    let collided = false;
    const mock = makeMock({ customers: [{ id: 'vanished-winner' }] }, {
      onInsert: (table, row, state) => {
        if (table !== 'review_sequences' || collided) return null;
        collided = true;
        if (delivered) state.rows.review_requests.push({ id: 'winner-ask', customer_id: row.customer_id, status: 'sent', sent_at: new Date(), template_key: 'day0_ask' });
        return Object.assign(new Error('concurrent enrollment settled'), { code: '23505' });
      },
    });
    db.mockImplementation(mock);

    const result = await ReviewService.startReviewSequence({ customerId: 'vanished-winner', serviceType: 'pest control', techName: 'Bea', customerRequested: requested, firstTouchAt: new Date(Date.now() + 3600000) });

    if (delivered) {
      expect(result).toMatchObject({ started: false, reason: 'cooldown' });
      expect(mock.__state.rows.review_sequences).toHaveLength(0);
    } else {
      expect(result.started).toBe(true);
      expect(JSON.parse(result.sequence.customer_requested)).toEqual(requested);
    }
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('persistent enrollment contention fails visibly after a bounded capture retry', async () => {
    let attempts = 0;
    const mock = makeMock({ customers: [{ id: 'capture-contention' }] }, {
      onInsert: (table) => {
        if (table !== 'review_sequences') return null;
        attempts += 1;
        return Object.assign(new Error('concurrent enrollment settled'), { code: '23505' });
      },
    });
    db.mockImplementation(mock);

    await expect(ReviewService.startReviewSequence({ customerId: 'capture-contention', serviceType: 'pest control', techName: 'Bea', customerRequested: { source: 'completion_panel' } }))
      .rejects.toThrow('Active review cadence changed during request capture');
    expect(attempts).toBe(2);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an already_active result without a request leaves the cadence untouched and reports requestRecorded:false', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'aa-2', first_name: 'Mo', last_name: 'B', phone: '+19410000145', nearest_location_id: 'venice' }],
      review_sequences: [{ id: 'seq-aa2', customer_id: 'aa-2', status: 'active', current_step: 0, touches_sent: 0, plan: '[]', started_at: new Date(), next_run_at: new Date() }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.startReviewSequence({ customerId: 'aa-2', serviceType: 'pest control', techName: 'Adam' });

    expect(result).toMatchObject({ started: false, reason: 'already_active', requestRecorded: false });
    expect(mock.__state.rows.review_sequences[0].customer_requested == null).toBe(true);
  });

  describe('the planned send is the worker tick, not the eligibility instant (codex #4140 r4 P2)', () => {
    const { nextCadenceTickAt, REVIEW_CADENCE_TICK_MINUTES } = ReviewService.__private;

    test('the scheduler cron fires on every minute either tick table names, and runs only on the live table', () => {
      const fs = require('fs');
      const path = require('path');
      const { REVIEW_EVERY_5_TICK_MINUTES } = ReviewService.__private;
      const scheduler = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
      // The registration names :04, :09 ... :59 (a list: node-cron 3 reads a stepped range as
      // minutes divisible by the step); both tables are inside it.
      const expr = scheduler.match(/cron\.schedule\('([0-9,]+) \* \* \* \*', async \(\) => \{\s*if \(!isEnabled\('reviewSequences'\)\) return;/)[1];
      const cronMinutes = expr.split(',').map(Number);
      const parsed = require('node-cron/src/convert-expression')(`${expr} * * * *`).split(' ')[1].split(',').map(Number);
      expect(parsed).toEqual(cronMinutes);
      expect(cronMinutes).toEqual(Array.from({ length: 12 }, (_, i) => 4 + 5 * i));
      expect(REVIEW_EVERY_5_TICK_MINUTES).toEqual(cronMinutes);
      expect(REVIEW_CADENCE_TICK_MINUTES.every((m) => cronMinutes.includes(m))).toBe(true);
      expect(scheduler).toMatch(/const ticks = require\('\.\/review-request'\)\.__private\.reviewCadenceTickMinutes\(\);\s*if \(!ticks\.includes\(minute\) && !ticks\.includes\(\(minute \+ 59\) % 60\)\) return;/);
    });

    test('GATE_REVIEW_SENDER_EVERY_5_MIN: the tick table and the next tick follow the gate', () => {
      const { reviewCadenceTickMinutes } = ReviewService.__private;
      const from = new Date('2026-10-20T15:15:30Z');
      expect(reviewCadenceTickMinutes()).toEqual([14, 44]);
      expect(nextCadenceTickAt(from).toISOString()).toBe('2026-10-20T15:44:00.000Z');
      mockGates.reviewSenderEvery5Min = true;
      try {
        expect(reviewCadenceTickMinutes()).toEqual(ReviewService.__private.REVIEW_EVERY_5_TICK_MINUTES);
        expect(nextCadenceTickAt(from).toISOString()).toBe('2026-10-20T15:19:00.000Z');
        expect(nextCadenceTickAt(new Date('2026-10-20T15:59:30Z')).toISOString()).toBe('2026-10-20T16:04:00.000Z');
      } finally { mockGates.reviewSenderEvery5Min = false; }
    });

    test('the legacy scheduler cron (processScheduled, */15) and the legacy tick table name the same minutes (codex #4140 r18 P2)', () => {
      const fs = require('fs');
      const path = require('path');
      const { LEGACY_REVIEW_TICK_MINUTES } = ReviewService.__private;
      const scheduler = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
      const legacy = scheduler.slice(scheduler.indexOf("cron.schedule('*/15 * * * *'"), scheduler.indexOf('ReviewService.processScheduled()'));
      expect(legacy).toContain("cron.schedule('*/15 * * * *'");
      expect(LEGACY_REVIEW_TICK_MINUTES).toEqual([0, 15, 30, 45]);
      // The preview route hands the panel both tick tables.
      const route = fs.readFileSync(path.join(__dirname, '../routes/admin-reviews.js'), 'utf8');
      expect(route).toContain('legacyTickMinutesOfHour: ReviewService.__private.LEGACY_REVIEW_TICK_MINUTES');
    });

    test.each([
      ['4:30:00 → 4:44', '2026-05-26T20:30:00.000Z', '2026-05-26T20:44:00.000Z'],
      ['4:45:00 → 5:14', '2026-05-26T20:45:00.000Z', '2026-05-26T21:14:00.000Z'],
      ['4:14:00 exactly → 4:14 (the tick fires on it)', '2026-05-26T20:14:00.000Z', '2026-05-26T20:14:00.000Z'],
      ['4:14:30 → 4:44 (the :14 tick already ran)', '2026-05-26T20:14:30.000Z', '2026-05-26T20:44:00.000Z'],
      ['11:50 PM → 12:14 AM next day', '2026-05-26T23:50:00.000Z', '2026-05-27T00:14:00.000Z'],
    ])('%s', (_label, from, expected) => {
      expect(nextCadenceTickAt(new Date(from)).toISOString()).toBe(expected);
    });

    test('getActiveSequencesForCustomers exposes nextSendTickAt for the Reviews page, null while the runner holds the claim', async () => {
      const mock = makeMock({
        review_sequences: [
          { id: 'seq-t1', customer_id: 't-1', status: 'active', current_step: 0, plan: '[{"day":0}]', next_run_at: new Date('2026-05-26T20:30:00Z') },
          { id: 'seq-t2', customer_id: 't-2', status: 'active', current_step: 0, plan: '[{"day":0}]', next_run_at: null, updated_at: new Date() },
        ],
      });
      db.mockImplementation(mock);
      // Pinned before the row's schedule: the tick is computed from the row.
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-26T20:00:00Z').getTime());
      try {
        const map = await ReviewService.getActiveSequencesForCustomers(['t-1', 't-2']);
        expect(map['t-1'].nextSendTickAt.toISOString()).toBe('2026-05-26T20:44:00.000Z');
        expect(map['t-2']).toMatchObject({ nextSendTickAt: null, sending: true });
      } finally {
        nowSpy.mockRestore();
      }
    });

    test('an SMS step whose tick falls outside the 8 AM–8 PM window shows the first tick after it reopens; an email ask step is not windowed (codex #4140 r11 P2)', async () => {
      mockGates.smsSendWindow = true;
      // 7:50 PM ET on 2026-05-26 (EDT, UTC-4) = 23:50Z; the 8:14 PM tick is outside the window.
      const eveningRow = new Date('2026-05-26T23:50:00Z');
      const mock = makeMock({
        review_sequences: [
          { id: 'seq-w1', customer_id: 'w-1', status: 'active', current_step: 0, plan: '[{"day":0,"channel":"sms","templateKey":"day0_ask"}]', next_run_at: eveningRow },
          { id: 'seq-w2', customer_id: 'w-2', status: 'active', current_step: 0, plan: '[{"day":0,"channel":"email","templateKey":"day0_ask"}]', next_run_at: eveningRow },
        ],
      });
      db.mockImplementation(mock);
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-26T23:00:00Z').getTime());
      try {
        const map = await ReviewService.getActiveSequencesForCustomers(['w-1', 'w-2']);
        // Next morning 8:00 AM EDT = 12:00Z; first tick after it is 8:14.
        expect(map['w-1'].nextSendTickAt.toISOString()).toBe('2026-05-27T12:14:00.000Z');
        // Either ask step can swap channel at send time (codex #4140 r14, r16 P2):
        // the SMS step's email fallback escapes the window; the email step's SMS fallback meets it.
        expect(map['w-1']).toMatchObject({ fallbackChannel: 'email', plannedChannel: 'text' });
        expect(map['w-1'].fallbackTickAt.toISOString()).toBe('2026-05-27T00:14:00.000Z');
        expect(map['w-2'].nextSendTickAt.toISOString()).toBe('2026-05-27T00:14:00.000Z');
        expect(map['w-2']).toMatchObject({ fallbackChannel: 'text', plannedChannel: 'email' });
        expect(map['w-2'].fallbackTickAt.toISOString()).toBe('2026-05-27T12:14:00.000Z');
      } finally {
        nowSpy.mockRestore();
        mockGates.smsSendWindow = false;
      }
    });

    test.each(['deferred', 'redeeming'])('a %s final rechecks at night without an SMS-window hold', async status => {
      mockGates.smsSendWindow = true;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-27T01:00:00Z').getTime());
      const mock = makeMock({ review_sequences: [{ id: 'parked-night', customer_id: 'night-customer', status,
        current_step: 0, plan: '[{"day":0,"channel":"sms","templateKey":"day0_ask"}]',
        next_run_at: new Date('2026-05-27T01:05:00Z') }] });
      db.mockImplementation(mock);
      try {
        const map = await ReviewService.getActiveSequencesForCustomers(['night-customer']);
        expect(map['night-customer'].nextSendTickAt.toISOString()).toBe('2026-05-27T01:14:00.000Z');
        expect(map['night-customer']).toMatchObject({ parked: true, fallbackTickAt: null, fallbackChannel: null, plannedChannel: null });
      } finally { nowSpy.mockRestore(); mockGates.smsSendWindow = false; }
    });

    test('a parked series final is a cadence in the candidate map (parked, next re-check), and an active row wins over it (codex #4140 r12 P2)', async () => {
      const parkAt = new Date(Date.now() + 20 * 60000);
      const mock = makeMock({
        review_sequences: [
          { id: 'seq-pk1', customer_id: 'pk-1', status: 'deferred', stop_reason: 'opener_in_flight', current_step: 0, plan: '[{"day":0},{"day":4}]', next_run_at: parkAt, decision: JSON.stringify({ reason: 'opener_in_flight', enrollmentReason: 'customer_requested' }) },
          { id: 'seq-pk2a', customer_id: 'pk-2', status: 'active', current_step: 1, plan: '[{"day":0},{"day":4}]', next_run_at: new Date(Date.now() + 3600000) },
          { id: 'seq-pk2d', customer_id: 'pk-2', status: 'redeeming', current_step: 0, plan: '[{"day":0}]', next_run_at: parkAt },
        ],
      });
      db.mockImplementation(mock);

      const map = await ReviewService.getActiveSequencesForCustomers(['pk-1', 'pk-2']);
      expect(map['pk-1']).toMatchObject({ id: 'seq-pk1', parked: true, sending: false, stranded: false, totalSteps: 2, decision: { reason: 'opener_in_flight' } });
      expect(new Date(map['pk-1'].nextRunAt).getTime()).toBe(parkAt.getTime());
      expect(map['pk-2']).toMatchObject({ id: 'seq-pk2a', parked: false, currentStep: 1 });
    });

    test('an overdue row (missed tick, gate re-enabled between ticks) shows the next tick from now, never one already past (codex #4140 r8)', async () => {
      const mock = makeMock({
        review_sequences: [
          { id: 'seq-t3', customer_id: 't-3', status: 'active', current_step: 0, plan: '[{"day":0}]', next_run_at: new Date('2026-05-26T20:30:00Z') },
        ],
      });
      db.mockImplementation(mock);
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-26T22:50:00Z').getTime());
      try {
        const map = await ReviewService.getActiveSequencesForCustomers(['t-3']);
        expect(map['t-3'].nextSendTickAt.toISOString()).toBe('2026-05-26T23:14:00.000Z');
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  test('enrollPostService is idempotent per customer — an active cadence blocks a second enrollment', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'en-3', first_name: 'Roy', last_name: 'T', phone: '+19410000033', nearest_location_id: 'venice' }],
      review_sequences: [{ id: 'seq-live', customer_id: 'en-3', status: 'active', current_step: 0, touches_sent: 0, plan: '[]', started_at: new Date(), next_run_at: new Date() }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'en-3', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('already_active');
    expect(mock.__state.rows.review_sequences).toHaveLength(1);
  });

  test('enrollPostService never throws — an archived customer under the gate reports started:false', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'en-4', first_name: 'Gil', last_name: 'B', deleted_at: new Date(), nearest_location_id: 'bradenton' }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'en-4', completedAt: new Date() });
    expect(result.started).toBe(false);
    expect(mock.__state.rows.review_sequences).toHaveLength(0);
  });

  test('a recurring-plan visit enrolls the single-ask plan (owner spec 2026-08-05)', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'rc-1', first_name: 'Sue', last_name: 'H', phone: '+19410000040', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-rc', customer_id: 'rc-1', scheduled_service_id: 'ss-rc', service_type: 'Quarterly Pest Control Service' }],
      scheduled_services: [{ id: 'ss-rc', customer_id: 'rc-1', is_recurring: true, status: 'completed', scheduled_date: '2026-08-01' }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'rc-1', serviceRecordId: 'sr-rc', completedAt: new Date() });

    expect(result.started).toBe(true);
    const plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ day: 0, channel: 'sms' });
  });

  test('a customer with live recurring coverage gets the single ask even off an unlinked completion', async () => {
    mockGates.reviewSequences = true;
    const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'rc-2', first_name: 'Ted', last_name: 'L', phone: '+19410000041', nearest_location_id: 'venice' }],
      scheduled_services: [{ id: 'ss-fut', customer_id: 'rc-2', is_recurring: true, status: 'confirmed', scheduled_date: future }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'rc-2', completedAt: new Date() });

    expect(result.started).toBe(true);
    expect(JSON.parse(mock.__state.rows.review_sequences[0].plan)).toHaveLength(1);
  });

  test('multi-treatment series: first visit sends the one cap-exempt ask, middle sends nothing, final runs the full cadence', async () => {
    mockGates.reviewSequences = true;
    const future = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);

    // FIRST visit: a follow-up child is on the books.
    let mock = makeMock({
      customers: [{ id: 'mt-1', first_name: 'Ivy', last_name: 'R', phone: '+19410000042', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-mt1', customer_id: 'mt-1', scheduled_service_id: 'ss-first' }],
      scheduled_services: [
        { id: 'ss-first', customer_id: 'mt-1', status: 'completed', scheduled_date: '2026-08-01' },
        { id: 'ss-child', customer_id: 'mt-1', parent_service_id: 'ss-first', status: 'confirmed', scheduled_date: future },
      ],
    });
    db.mockImplementation(mock);
    let result = await ReviewService.enrollPostService({ customerId: 'mt-1', serviceRecordId: 'sr-mt1', completedAt: new Date() });
    expect(result.started).toBe(true);
    let plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');

    // MIDDLE visit: itself a child AND another child scheduled → nothing.
    mock = makeMock({
      customers: [{ id: 'mt-2', first_name: 'Ken', last_name: 'D', phone: '+19410000043', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-mt2', customer_id: 'mt-2', scheduled_service_id: 'ss-mid' }],
      scheduled_services: [
        { id: 'ss-mid', customer_id: 'mt-2', parent_service_id: 'ss-root', status: 'completed', scheduled_date: '2026-08-01' },
        { id: 'ss-next', customer_id: 'mt-2', parent_service_id: 'ss-mid', status: 'confirmed', scheduled_date: future },
      ],
    });
    db.mockImplementation(mock);
    result = await ReviewService.enrollPostService({ customerId: 'mt-2', serviceRecordId: 'sr-mt2', completedAt: new Date() });
    expect(result.started).toBe(false);
    expect(result.reason).toBe('multi_treatment_middle');
    expect(mock.__state.rows.review_sequences).toHaveLength(0);

    // FINAL visit: a child with nothing further scheduled → full cadence.
    mock = makeMock({
      customers: [{ id: 'mt-3', first_name: 'Ora', last_name: 'P', phone: '+19410000044', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-mt3', customer_id: 'mt-3', scheduled_service_id: 'ss-final' }],
      scheduled_services: [
        { id: 'ss-final', customer_id: 'mt-3', parent_service_id: 'ss-root2', status: 'completed', scheduled_date: '2026-08-01' },
      ],
    });
    db.mockImplementation(mock);
    result = await ReviewService.enrollPostService({ customerId: 'mt-3', serviceRecordId: 'sr-mt3', completedAt: new Date() });
    expect(result.started).toBe(true);
    plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(3);
    expect(plan.map((s) => s.day)).toEqual([0, 4, 7]);
  });

  test('an owner-named multi-treatment service (roach/bed bug) works without child linkage: first visit = one ask, repeat visit inside 60d = full cadence', async () => {
    mockGates.reviewSequences = true;
    const recent = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);

    // First roach visit — no prior same-service completion → single ask.
    // (The mock's leftJoin is a no-op, so the catalog key rides the visit row.)
    let mock = makeMock({
      customers: [{ id: 'mt-4', first_name: 'Ada', last_name: 'Q', phone: '+19410000045', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-mt4', customer_id: 'mt-4', scheduled_service_id: 'ss-roach1' }],
      scheduled_services: [{ id: 'ss-roach1', customer_id: 'mt-4', service_id: 'svc-roach', status: 'completed', scheduled_date: recent, service_key: 'cockroach_control' }],
    });
    db.mockImplementation(mock);
    let result = await ReviewService.enrollPostService({ customerId: 'mt-4', serviceRecordId: 'sr-mt4', completedAt: new Date() });
    expect(result.started).toBe(true);
    let plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');

    // Second roach visit 10 days later — prior completion exists → full cadence.
    const today = new Date().toISOString().slice(0, 10);
    mock = makeMock({
      customers: [{ id: 'mt-5', first_name: 'Eli', last_name: 'S', phone: '+19410000048', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-mt5', customer_id: 'mt-5', scheduled_service_id: 'ss-roach3' }],
      scheduled_services: [
        { id: 'ss-roach2', customer_id: 'mt-5', service_id: 'svc-roach', status: 'completed', scheduled_date: recent, service_key: 'cockroach_control' },
        { id: 'ss-roach3', customer_id: 'mt-5', service_id: 'svc-roach', status: 'completed', scheduled_date: today, service_key: 'cockroach_control' },
      ],
    });
    db.mockImplementation(mock);
    result = await ReviewService.enrollPostService({ customerId: 'mt-5', serviceRecordId: 'sr-mt5', completedAt: new Date() });
    expect(result.started).toBe(true);
    plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(3);
    // The series-final flag is persisted for the step runner's cap check.
    expect(mock.__state.rows.review_sequences[0].series_final).toBe(true);
  });

  test('trapping family (owner 2026-08-06) is multi-treatment: first visit = one ask; a cross-key follow-up check inside the 30d family window = full cadence', async () => {
    mockGates.reviewSequences = true;

    // First wildlife trapping visit — no prior family completion → single ask.
    let mock = makeMock({
      customers: [{ id: 'tr-1', first_name: 'Ava', last_name: 'T', phone: '+19410000061', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-tr1', customer_id: 'tr-1', scheduled_service_id: 'ss-wt1' }],
      scheduled_services: [
        { id: 'ss-wt1', customer_id: 'tr-1', service_id: 'svc-wt', status: 'completed', scheduled_date: new Date().toISOString().slice(0, 10), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
    });
    db.mockImplementation(mock);
    let result = await ReviewService.enrollPostService({ customerId: 'tr-1', serviceRecordId: 'sr-tr1', completedAt: new Date() });
    expect(result.started).toBe(true);
    let plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');

    // Return check 20 days later, booked under its OWN catalog row
    // (rodent_trapping_followup, different service_id) — same-service
    // matching would miss the initial visit, and the raw 2x-interval window
    // (interval 3 → 6d) would too. Family match + 30d floor classify it
    // series-final → full cadence.
    const twentyAgo = new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 10);
    mock = makeMock({
      customers: [{ id: 'tr-2', first_name: 'Ivy', last_name: 'U', phone: '+19410000062', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-tr2', customer_id: 'tr-2', scheduled_service_id: 'ss-tf2' }],
      scheduled_services: [
        { id: 'ss-tp1', customer_id: 'tr-2', service_id: 'svc-trap', status: 'completed', scheduled_date: twentyAgo, service_key: 'rodent_trapping' },
        { id: 'ss-tf2', customer_id: 'tr-2', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: new Date().toISOString().slice(0, 10), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
    });
    db.mockImplementation(mock);
    result = await ReviewService.enrollPostService({ customerId: 'tr-2', serviceRecordId: 'sr-tr2', completedAt: new Date() });
    expect(result.started).toBe(true);
    plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(3);
    expect(mock.__state.rows.review_sequences[0].series_final).toBe(true);

    // The exemption lookup walks the same family window: the first visit's
    // sequence is exempt for the final visit's cap/cooldown check even
    // though the two visits carry different catalog rows.
    mock.__state.rows.review_sequences.push({ id: 'seq-first-trap', customer_id: 'tr-2', scheduled_service_id: 'ss-tp1', status: 'completed' });
    const exempt = await ReviewService._seriesExemptSequenceIds('tr-2', { scheduledServiceId: 'ss-tf2' });
    expect(exempt).toContain('seq-first-trap');
  });

  test('an unlinked trapping program with a LATER booked check stands down at the middle visit (codex #3243 r1)', async () => {
    mockGates.reviewSequences = true;
    const tenAgo = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const inFive = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    // Three unlinked family visits booked up front; completing visit 2 finds
    // visit 1 behind AND visit 3 ahead → middle, no cadence yet.
    const mock = makeMock({
      customers: [{ id: 'tr-3', first_name: 'Mia', last_name: 'V', phone: '+19410000063', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-tr3', customer_id: 'tr-3', scheduled_service_id: 'ss-mid' }],
      scheduled_services: [
        { id: 'ss-first', customer_id: 'tr-3', service_id: 'svc-trap', status: 'completed', scheduled_date: tenAgo, service_key: 'rodent_trapping' },
        { id: 'ss-mid', customer_id: 'tr-3', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: today, service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
        { id: 'ss-later', customer_id: 'tr-3', service_id: 'svc-trap-fu', status: 'scheduled', scheduled_date: inFive, service_key: 'rodent_trapping_followup' },
      ],
    });
    db.mockImplementation(mock);
    const result = await ReviewService.enrollPostService({ customerId: 'tr-3', serviceRecordId: 'sr-tr3', completedAt: new Date() });
    expect(result.started).toBe(false);
    expect(result.reason).toBe('multi_treatment_middle');
    // A cancelled later booking does NOT hold the series open.
    mock.__state.rows.scheduled_services.find((r) => r.id === 'ss-later').status = 'cancelled';
    const rerun = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'tr-3', scheduledServiceId: 'ss-mid' });
    expect(rerun.seriesFinal).toBe(true);
    expect(rerun.plan).toHaveLength(3);
  });

  test('trapping series position respects service line and property; a deferred first visit stands down once the series completed past it (codex #3243 r2)', async () => {
    mockGates.reviewSequences = true;
    const tenAgo = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const inFive = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

    // Wildlife history does NOT make a first rodent visit series-final.
    let mock = makeMock({
      scheduled_services: [
        { id: 'ss-wl', customer_id: 'ln-1', service_id: 'svc-wt', status: 'completed', scheduled_date: tenAgo, service_key: 'wildlife_trapping' },
        { id: 'ss-rt', customer_id: 'ln-1', service_id: 'svc-trap', status: 'completed', scheduled_date: today, service_key: 'rodent_trapping', follow_up_interval_days: 3 },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'ln-1', scheduledServiceId: 'ss-rt' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // A prior program at ANOTHER property does not make this visit final.
    mock = makeMock({
      scheduled_services: [
        { id: 'ss-pa', customer_id: 'pp-1', service_id: 'svc-trap', status: 'completed', scheduled_date: tenAgo, service_key: 'rodent_trapping', property_id: 'prop-rental' },
        { id: 'ss-pb', customer_id: 'pp-1', service_id: 'svc-trap', status: 'completed', scheduled_date: today, service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: null },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'pp-1', scheduledServiceId: 'ss-pb' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // Deferred FIRST visit: a later COMPLETED check proves the series moved
    // past it → stand down; a merely BOOKED later check keeps the first ask.
    mock = makeMock({
      scheduled_services: [
        { id: 'ss-df', customer_id: 'df-1', service_id: 'svc-trap', status: 'completed', scheduled_date: tenAgo, service_key: 'rodent_trapping', follow_up_interval_days: 3 },
        { id: 'ss-dl', customer_id: 'df-1', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: today, service_key: 'rodent_trapping_followup' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'df-1', scheduledServiceId: 'ss-df' });
    expect(plan.skip).toBe('series_completed');

    mock = makeMock({
      scheduled_services: [
        { id: 'ss-df2', customer_id: 'df-2', service_id: 'svc-trap', status: 'completed', scheduled_date: today, service_key: 'rodent_trapping', follow_up_interval_days: 3 },
        { id: 'ss-dl2', customer_id: 'df-2', service_id: 'svc-trap-fu', status: 'scheduled', scheduled_date: inFive, service_key: 'rodent_trapping_followup' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'df-2', scheduledServiceId: 'ss-df2' });
    expect(plan.plan).toHaveLength(1);
    expect(plan.plan[0].templateKey).toBe('first_treatment_ask');
  });

  test('mixed-linkage trapping programs, primary-premise equivalence, and the opener trace (codex #3243 r3)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
    const inFive = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

    // LINKED visit 2 + UNLINKED booked visit 3: the structural final return
    // must yield to the family look-ahead → middle, no cadence yet.
    let mock = makeMock({
      scheduled_services: [
        { id: 'mx-1', customer_id: 'mx', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping' },
        { id: 'mx-2', customer_id: 'mx', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', parent_service_id: 'mx-1', follow_up_interval_days: 3 },
        { id: 'mx-3', customer_id: 'mx', service_id: 'svc-trap-fu', status: 'scheduled', scheduled_date: inFive, service_key: 'rodent_trapping_followup' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'mx', scheduledServiceId: 'mx-2' });
    expect(plan.skip).toBe('multi_treatment_middle');

    // Inverse shape: UNLINKED completed opener + LINKED live child — the
    // liveChild branch must not restart the series with another first ask.
    mock = makeMock({
      scheduled_services: [
        { id: 'iv-1', customer_id: 'iv', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping' },
        { id: 'iv-2', customer_id: 'iv', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
        { id: 'iv-3', customer_id: 'iv', service_id: 'svc-trap-fu', status: 'scheduled', scheduled_date: inFive, service_key: 'rodent_trapping_followup', parent_service_id: 'iv-2' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'iv', scheduledServiceId: 'iv-2' });
    expect(plan.skip).toBe('multi_treatment_middle');

    // Legacy NULL rows and backfilled-primary rows are ONE premise: a prior
    // stamped with the primary property id still makes a NULL-row final.
    mock = makeMock({
      customer_properties: [{ id: 'prop-primary', customer_id: 'pe', is_primary: true }],
      scheduled_services: [
        { id: 'pe-1', customer_id: 'pe', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: 'prop-primary' },
        { id: 'pe-2', customer_id: 'pe', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, property_id: null },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'pe', scheduledServiceId: 'pe-2' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);

    // Opener trace: days 0/20/40 — the final's direct window (30d) misses
    // the day-40 opener, the hop via day-20 reaches it and exempts its ask.
    mock = makeMock({
      scheduled_services: [
        { id: 'op-1', customer_id: 'op', service_id: 'svc-trap', status: 'completed', scheduled_date: d(40), service_key: 'rodent_trapping' },
        { id: 'op-2', customer_id: 'op', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(20), service_key: 'rodent_trapping_followup' },
        { id: 'op-3', customer_id: 'op', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-opener', customer_id: 'op', scheduled_service_id: 'op-1', status: 'completed' }],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('op', { scheduledServiceId: 'op-3' });
    expect(exempt).toContain('seq-opener');

    // Family history MERGES with linked ancestry (codex #3243 r4): the final
    // links only to the middle visit, the opener is unlinked — its sequence
    // must still be exempted, not dropped because linked ancestry was found.
    mock = makeMock({
      scheduled_services: [
        { id: 'mg-1', customer_id: 'mg', service_id: 'svc-trap', status: 'completed', scheduled_date: d(20), service_key: 'rodent_trapping' },
        { id: 'mg-2', customer_id: 'mg', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping_followup' },
        { id: 'mg-3', customer_id: 'mg', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', parent_service_id: 'mg-2', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-mg-opener', customer_id: 'mg', scheduled_service_id: 'mg-1', status: 'completed' }],
    });
    db.mockImplementation(mock);
    const merged = await ReviewService._seriesExemptSequenceIds('mg', { scheduledServiceId: 'mg-3' });
    expect(merged).toContain('seq-mg-opener');
  });

  test('NULL-property premises with different stamped addresses stay separate; same-day setup/removal orders by window (codex #3243 r5)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // Two caller-stated addresses, both unmatched (property_id NULL) but
    // stamped differently: rental A's program must not make rental B's
    // first visit series-final.
    let mock = makeMock({
      scheduled_services: [
        { id: 'ad-1', customer_id: 'ad', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '12 Palm Ave', service_address_zip: '34205' },
        { id: 'ad-2', customer_id: 'ad', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: null, service_address_line1: '99 Oak St', service_address_zip: '34293' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'ad', scheduledServiceId: 'ad-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // Same-day setup + capture/removal: the 1:00pm removal sees the 9:00am
    // setup as its prior → series-final; the setup with the removal still
    // booked keeps the first ask.
    mock = makeMock({
      scheduled_services: [
        { id: 'sd-1', customer_id: 'sd', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1, window_start: '09:00' },
        { id: 'sd-2', customer_id: 'sd', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1, window_start: '13:00' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'sd', scheduledServiceId: 'sd-2' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);

    mock.__state.rows.scheduled_services.find((r) => r.id === 'sd-2').status = 'scheduled';
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'sd', scheduledServiceId: 'sd-1' });
    expect(plan.plan).toHaveLength(1);
    expect(plan.plan[0].templateKey).toBe('first_treatment_ask');
  });

  test('canonical street keys, stamped-rental vs unstamped-legacy premises, and long-chain exemption (codex #3243 r6)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // Equivalent formats are ONE premise: "12 Palm Ave" priors "12 Palm Avenue".
    let mock = makeMock({
      scheduled_services: [
        { id: 'cf-1', customer_id: 'cf', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '12 Palm Ave.', service_address_zip: '34205' },
        { id: 'cf-2', customer_id: 'cf', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, property_id: null, service_address_line1: '12 Palm Avenue', service_address_zip: '34205-1234' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'cf', scheduledServiceId: 'cf-2' });
    expect(plan.seriesFinal).toBe(true);

    // A stamped UNMATCHED rental (stamp differs from the on-file primary)
    // must not adopt an unstamped legacy visit as its prior.
    mock = makeMock({
      customers: [{ id: 'sr', first_name: 'Lee', address_line1: '12 Palm Ave', zip: '34205' }],
      scheduled_services: [
        { id: 'sr-1', customer_id: 'sr', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null },
        { id: 'sr-2', customer_id: 'sr', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: null, service_address_line1: '99 Oak St', service_address_zip: '34293' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'sr', scheduledServiceId: 'sr-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // A ~160-day chain of adjacent checks reaches the opener's sequence.
    const chain = [];
    for (let i = 0; i < 9; i += 1) {
      chain.push({ id: `lc-${i}`, customer_id: 'lc', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(160 - i * 20), service_key: 'rodent_trapping_followup' });
    }
    chain.push({ id: 'lc-final', customer_id: 'lc', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 });
    mock = makeMock({
      scheduled_services: chain,
      review_sequences: [{ id: 'seq-lc-opener', customer_id: 'lc', scheduled_service_id: 'lc-0', status: 'completed' }],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('lc', { scheduledServiceId: 'lc-final' });
    expect(exempt).toContain('seq-lc-opener');
  });

  test('unit-level premises, fail-closed premise errors, and opener supersession by the series final (codex #3243 r7)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // Two units at one street are different premises (streetKey is
    // unit-stripped; the unit leg must separate them).
    let mock = makeMock({
      scheduled_services: [
        { id: 'un-1', customer_id: 'un', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '100 Main St', service_address_line2: 'Apt 4', service_address_zip: '34205' },
        { id: 'un-2', customer_id: 'un', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: null, service_address_line1: '100 Main St', service_address_line2: 'Apt 9', service_address_zip: '34205' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'un', scheduledServiceId: 'un-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // A premise-lookup failure suppresses the enrollment (plan_resolution_failed
    // path) instead of falling open to customer-wide history.
    const base = makeMock({
      scheduled_services: [
        { id: 'fc-1', customer_id: 'fc', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping' },
        { id: 'fc-2', customer_id: 'fc', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3 },
      ],
    });
    const throwingConn = jest.fn((tbl) => {
      if (String(tbl).startsWith('customers')) throw new Error('pg blip');
      return base(tbl);
    });
    throwingConn.__state = base.__state;
    db.mockImplementation(throwingConn);
    const failed = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'fc', scheduledServiceId: 'fc-2' });
    expect(failed.error).toBe(true);

    // A zero-sent opener sequence yields to its own series' final: the final
    // enrolls and the opener stops as superseded_by_final.
    mock = makeMock({
      customers: [{ id: 'os', first_name: 'Ray', last_name: 'W', phone: '+19410000064', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-os', customer_id: 'os', scheduled_service_id: 'os-2' }],
      scheduled_services: [
        { id: 'os-1', customer_id: 'os', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'os-2', customer_id: 'os', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [{ id: 'seq-opener-live', customer_id: 'os', scheduled_service_id: 'os-1', status: 'active', current_step: 0, next_run_at: new Date(Date.now() + 3600000), plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
    });
    db.mockImplementation(mock);
    const result = await ReviewService.enrollPostService({ customerId: 'os', serviceRecordId: 'sr-os', completedAt: new Date() });
    expect(result.started).toBe(true);
    const opener = mock.__state.rows.review_sequences.find((r) => r.id === 'seq-opener-live');
    expect(opener.status).toBe('stopped');
    expect(opener.stop_reason).toBe('superseded_by_final');
  });

  test('a re-linked rental matches its pre-linkage stamped visits, never unstamped legacy rows (codex #3243 r8)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // Opener booked before the rental's property row existed (NULL +
    // stamp); the follow-up is linked to the later-created row for the
    // same address → one series, final cadence.
    let mock = makeMock({
      customer_properties: [{ id: 'prop-oak', customer_id: 'rl', is_primary: false, address_line1: '99 Oak St', zip: '34293' }],
      scheduled_services: [
        { id: 'rl-1', customer_id: 'rl', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '99 Oak Street', service_address_zip: '34293' },
        { id: 'rl-2', customer_id: 'rl', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, property_id: 'prop-oak' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'rl', scheduledServiceId: 'rl-2' });
    expect(plan.seriesFinal).toBe(true);

    // An UNSTAMPED legacy visit (the primary premise) still never priors
    // the linked rental.
    mock = makeMock({
      customer_properties: [{ id: 'prop-oak2', customer_id: 'rl2', is_primary: false, address_line1: '99 Oak St', zip: '34293' }],
      scheduled_services: [
        { id: 'rl2-1', customer_id: 'rl2', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null },
        { id: 'rl2-2', customer_id: 'rl2', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: 'prop-oak2' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'rl2', scheduledServiceId: 'rl2-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);
  });

  test('one-sided units, declared initial setups, and the vanished-opener race (codex #3243 r10)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // "Apt 4" vs the unitless PRIMARY at the same street = different
    // premises (r15 refined: the divergence is against the primary — the
    // unitless prior reads as the on-file whole-street address, never the
    // sub-unit).
    let mock = makeMock({
      customers: [{ id: 'ou', first_name: 'Bo', address_line1: '100 Main St', zip: '34205' }],
      scheduled_services: [
        { id: 'ou-1', customer_id: 'ou', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '100 Main St', service_address_zip: '34205' },
        { id: 'ou-2', customer_id: 'ou', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: null, service_address_line1: '100 Main St', service_address_line2: 'Apt 4', service_address_zip: '34205' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'ou', scheduledServiceId: 'ou-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // A declared 'Initial setup' never inherits an earlier program's
    // position, even inside the history window.
    mock = makeMock({
      service_records: [{ id: 'sr-di', customer_id: 'di', scheduled_service_id: 'di-2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'di-1', customer_id: 'di', service_id: 'svc-trap', status: 'completed', scheduled_date: d(12), service_key: 'rodent_trapping' },
        { id: 'di-2', customer_id: 'di', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3 },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'di', serviceRecordId: 'sr-di' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);
    expect(plan.plan[0].templateKey).toBe('first_treatment_ask');

    // Vanished-opener race: the opener stops ITSELF between the proof and
    // the transactional stop — the final's cadence is still created.
    const base = makeMock({
      customers: [{ id: 'vr', first_name: 'Kim', last_name: 'X', phone: '+19410000065', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-vr', customer_id: 'vr', scheduled_service_id: 'vr-2' }],
      scheduled_services: [
        { id: 'vr-1', customer_id: 'vr', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'vr-2', customer_id: 'vr', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [{ id: 'seq-race', customer_id: 'vr', scheduled_service_id: 'vr-1', status: 'active', current_step: 0, next_run_at: new Date(Date.now() + 3600000), plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
    });
    // Simulate the concurrent self-stop: the first post-proof write path
    // (the pending-ask suppression on review_requests) flips the opener.
    const raceConn = jest.fn((tbl) => {
      if (String(tbl) === 'review_requests') {
        const opener = base.__state.rows.review_sequences.find((r) => r.id === 'seq-race');
        if (opener && opener.status === 'active') {
          opener.status = 'stopped';
          opener.stop_reason = 'series_completed';
        }
      }
      return base(tbl);
    });
    raceConn.__state = base.__state;
    db.mockImplementation(raceConn);
    const result = await ReviewService.enrollPostService({ customerId: 'vr', serviceRecordId: 'sr-vr', completedAt: new Date() });
    expect(result.started).toBe(true);
    const opener = base.__state.rows.review_sequences.find((r) => r.id === 'seq-race');
    expect(opener.stop_reason).toBe('series_completed');
    const replacement = base.__state.rows.review_sequences.find((r) => r.id !== 'seq-race');
    expect(replacement).toBeTruthy();
    expect(replacement.status).toBe('active');
  });

  test('the exemption walk stops at a declared opener, and opener engagement stands the final down (codex #3243 r11)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // Old program's visit sits inside the window, but the declared initial
    // bounds the series: its own sequence is exempt, the old one is NOT.
    let mock = makeMock({
      service_records: [{ id: 'sr-ni', customer_id: 'sw', scheduled_service_id: 'sw-2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'sw-1', customer_id: 'sw', service_id: 'svc-trap', status: 'completed', scheduled_date: d(25), service_key: 'rodent_trapping' },
        { id: 'sw-2', customer_id: 'sw', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping' },
        { id: 'sw-3', customer_id: 'sw', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [
        { id: 'seq-old-opener', customer_id: 'sw', scheduled_service_id: 'sw-1', status: 'completed' },
        { id: 'seq-new-opener', customer_id: 'sw', scheduled_service_id: 'sw-2', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('sw', { scheduledServiceId: 'sw-3' });
    expect(exempt).toContain('seq-new-opener');
    expect(exempt).not.toContain('seq-old-opener');

    // Opener engagement (private 3/10 rating on the first ask) suppresses
    // the final cadence entirely.
    mock = makeMock({
      scheduled_services: [
        { id: 'en-1', customer_id: 'en', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'en-2', customer_id: 'en', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-engaged', customer_id: 'en', scheduled_service_id: 'en-1', status: 'completed' }],
      review_requests: [{ id: 'req-rated', customer_id: 'en', sequence_id: 'seq-engaged', status: 'rated' }],
    });
    db.mockImplementation(mock);
    const plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'en', scheduledServiceId: 'en-2' });
    expect(plan.skip).toBe('series_engaged');
  });

  test('linked finals honor engagement, the walk bound survives dequeues, declared initials override linkage, and omitted units inherit the primary (codex #3243 r12)', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // LINKED final + engaged opener → series_engaged, not the full cadence.
    let mock = makeMock({
      scheduled_services: [
        { id: 'lf-1', customer_id: 'lf', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'lf-2', customer_id: 'lf', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, parent_service_id: 'lf-1' },
      ],
      review_sequences: [{ id: 'seq-lf', customer_id: 'lf', scheduled_service_id: 'lf-1', status: 'completed' }],
      review_requests: [{ id: 'req-lf', customer_id: 'lf', sequence_id: 'seq-lf', status: 'rated' }],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'lf', scheduledServiceId: 'lf-2' });
    expect(plan.skip).toBe('series_engaged');

    // Walk bound persists across dequeues: final d0 → middle d5 → declared
    // initial d10; the old program's d20 visit stays outside even when the
    // middle's own window rediscovers it.
    mock = makeMock({
      service_records: [{ id: 'sr-bd', customer_id: 'bd', scheduled_service_id: 'bd-init', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'bd-old', customer_id: 'bd', service_id: 'svc-trap', status: 'completed', scheduled_date: d(20), service_key: 'rodent_trapping' },
        { id: 'bd-init', customer_id: 'bd', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping' },
        { id: 'bd-mid', customer_id: 'bd', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(5), service_key: 'rodent_trapping_followup' },
        { id: 'bd-fin', customer_id: 'bd', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [
        { id: 'seq-bd-old', customer_id: 'bd', scheduled_service_id: 'bd-old', status: 'completed' },
        { id: 'seq-bd-init', customer_id: 'bd', scheduled_service_id: 'bd-init', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('bd', { scheduledServiceId: 'bd-fin' });
    expect(exempt).toContain('seq-bd-init');
    expect(exempt).not.toContain('seq-bd-old');

    // A declared initial wrongly LINKED to an old visit still opens a new
    // series (single opener ask), not middle/final.
    mock = makeMock({
      service_records: [{ id: 'sr-dl', customer_id: 'dl', scheduled_service_id: 'dl-2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'dl-1', customer_id: 'dl', service_id: 'svc-trap', status: 'completed', scheduled_date: d(12), service_key: 'rodent_trapping' },
        { id: 'dl-2', customer_id: 'dl', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, parent_service_id: 'dl-1' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'dl', serviceRecordId: 'sr-dl' });
    expect(plan.plan).toHaveLength(1);
    expect(plan.plan[0].templateKey).toBe('first_treatment_ask');

    // A phone-booked stamp that omits the unit inherits the primary's unit:
    // it still priors the fully stamped visit at that unit.
    mock = makeMock({
      customers: [{ id: 'iu', first_name: 'Ann', address_line1: '100 Main St', address_line2: 'Apt 7', zip: '34205' }],
      scheduled_services: [
        { id: 'iu-1', customer_id: 'iu', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '100 Main St', service_address_line2: 'Apt 7', service_address_zip: '34205' },
        { id: 'iu-2', customer_id: 'iu', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, property_id: null, service_address_line1: '100 Main St', service_address_zip: '34205' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'iu', scheduledServiceId: 'iu-2' });
    expect(plan.seriesFinal).toBe(true);
  });

  test('r13: strict engagement failures defer, ancestry cuts at declared openers, later declared initials bound the look-ahead, embedded primary units inherit, low-score taps engage', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① A walk failure during the engagement check DEFERS (error), never
    // "not engaged".
    let base = makeMock({
      scheduled_services: [
        { id: 'se-1', customer_id: 'se', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'se-2', customer_id: 'se', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
    });
    const throwSeq = jest.fn((tbl) => {
      if (String(tbl).startsWith('review_sequences')) throw new Error('pg blip');
      return base(tbl);
    });
    throwSeq.__state = base.__state;
    db.mockImplementation(throwSeq);
    let out = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'se', scheduledServiceId: 'se-2' });
    expect(out.error).toBe(true);

    // ④ A service_records failure while reading the declaration also defers.
    base = makeMock({
      scheduled_services: [
        { id: 'sd4-1', customer_id: 'sd4', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'sd4-2', customer_id: 'sd4', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3 },
      ],
    });
    const throwSr = jest.fn((tbl) => {
      if (String(tbl).startsWith('service_records')) throw new Error('pg blip');
      return base(tbl);
    });
    throwSr.__state = base.__state;
    db.mockImplementation(throwSr);
    out = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'sd4', scheduledServiceId: 'sd4-2' });
    expect(out.error).toBe(true);

    // ② A final linked THROUGH a declared initial to the old program: the
    // old program's sequence is cut from the exemption set.
    let mock = makeMock({
      service_records: [{ id: 'sr-ac', customer_id: 'ac', scheduled_service_id: 'ac-init', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'ac-old', customer_id: 'ac', service_id: 'svc-trap', status: 'completed', scheduled_date: d(18), service_key: 'rodent_trapping' },
        { id: 'ac-init', customer_id: 'ac', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping', parent_service_id: 'ac-old' },
        { id: 'ac-fin', customer_id: 'ac', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, parent_service_id: 'ac-init' },
      ],
      review_sequences: [
        { id: 'seq-ac-old', customer_id: 'ac', scheduled_service_id: 'ac-old', status: 'completed' },
        { id: 'seq-ac-init', customer_id: 'ac', scheduled_service_id: 'ac-init', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('ac', { scheduledServiceId: 'ac-fin' });
    expect(exempt).toContain('seq-ac-init');
    expect(exempt).not.toContain('seq-ac-old');

    // ③ A deferred old final whose window contains the NEW program's
    // declared initial still classifies series-final (the boundary is a
    // new series, not this one continuing).
    mock = makeMock({
      service_records: [{ id: 'sr-nb', customer_id: 'nb', scheduled_service_id: 'nb-new', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'nb-open', customer_id: 'nb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(20), service_key: 'rodent_trapping' },
        { id: 'nb-fin', customer_id: 'nb', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
        { id: 'nb-new', customer_id: 'nb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(5), service_key: 'rodent_trapping' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'nb', scheduledServiceId: 'nb-fin' });
    expect(plan.seriesFinal).toBe(true);

    // ⑤ A primary whose unit is embedded in line 1 still lends it to a
    // unit-omitting phone stamp.
    mock = makeMock({
      customers: [{ id: 'eu', first_name: 'Joy', address_line1: '100 Main St Apt 7', zip: '34205' }],
      scheduled_services: [
        { id: 'eu-1', customer_id: 'eu', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '100 Main St Apt 7', service_address_zip: '34205' },
        { id: 'eu-2', customer_id: 'eu', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, property_id: null, service_address_line1: '100 Main St', service_address_zip: '34205' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'eu', scheduledServiceId: 'eu-2' });
    expect(plan.seriesFinal).toBe(true);

    // ⑥ An abandoned non-promoter score tap counts as engagement.
    mock = makeMock({
      scheduled_services: [
        { id: 'ls-1', customer_id: 'ls', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'ls-2', customer_id: 'ls', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-ls', customer_id: 'ls', scheduled_service_id: 'ls-1', status: 'completed' }],
      review_requests: [{ id: 'req-ls', customer_id: 'ls', sequence_id: 'seq-ls', status: 'sent', score: 3, category: 'detractor' }],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'ls', scheduledServiceId: 'ls-2' });
    expect(plan.skip).toBe('series_engaged');
  });

  test('r14: walk-discovered openers prune linked seeds, declared follow-ups take the final cadence, absent primary keeps stamps distinct', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① Final links through a middle to the OLD program while the current
    // program's declared initial is UNLINKED: the walk's bound must prune
    // the linked old ancestor from the seeds too.
    let mock = makeMock({
      service_records: [{ id: 'sr-up', customer_id: 'up', scheduled_service_id: 'up-init', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'up-oldanc', customer_id: 'up', service_id: 'svc-trap', status: 'completed', scheduled_date: d(18), service_key: 'rodent_trapping' },
        { id: 'up-init', customer_id: 'up', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'up-mid', customer_id: 'up', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(4), service_key: 'rodent_trapping_followup', parent_service_id: 'up-oldanc' },
        { id: 'up-fin', customer_id: 'up', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, parent_service_id: 'up-mid' },
      ],
      review_sequences: [
        { id: 'seq-up-oldanc', customer_id: 'up', scheduled_service_id: 'up-oldanc', status: 'completed' },
        { id: 'seq-up-init', customer_id: 'up', scheduled_service_id: 'up-init', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('up', { scheduledServiceId: 'up-fin' });
    expect(exempt).toContain('seq-up-init');
    expect(exempt).not.toContain('seq-up-oldanc');

    // ② A declared "Follow-up check" whose real prior fell outside the
    // window still carries the final cadence, not another opener ask.
    mock = makeMock({
      service_records: [{ id: 'sr-fc', customer_id: 'fc2', scheduled_service_id: 'fc2-2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check' } } }) }],
      scheduled_services: [
        { id: 'fc2-1', customer_id: 'fc2', service_id: 'svc-trap', status: 'completed', scheduled_date: d(45), service_key: 'rodent_trapping' },
        { id: 'fc2-2', customer_id: 'fc2', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'fc2', serviceRecordId: 'sr-fc' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);

    // ③ A customer with NO primary address on file: a stamped visit never
    // merges with an unstamped legacy visit.
    mock = makeMock({
      customers: [{ id: 'np2', first_name: 'Sky' }],
      scheduled_services: [
        { id: 'np2-1', customer_id: 'np2', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null },
        { id: 'np2-2', customer_id: 'np2', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: null, service_address_line1: '55 Pine Rd', service_address_zip: '34275' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'np2', scheduledServiceId: 'np2-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);
  });

  test('r15: declared follow-ups honor out-of-window engagement, exclusion keeps its tight window, wildlife derives from trap_actions, unmatched premises inherit units', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① Declared follow-up with a rated out-of-window opener → stand down.
    let mock = makeMock({
      service_records: [{ id: 'sr-oe', customer_id: 'oe', scheduled_service_id: 'oe-2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check' } } }) }],
      scheduled_services: [
        { id: 'oe-1', customer_id: 'oe', service_id: 'svc-trap', status: 'completed', scheduled_date: d(45), service_key: 'rodent_trapping' },
        { id: 'oe-2', customer_id: 'oe', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-oe', customer_id: 'oe', scheduled_service_id: 'oe-1', status: 'completed' }],
      review_requests: [{ id: 'req-oe', customer_id: 'oe', sequence_id: 'seq-oe', status: 'rated' }],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'oe', serviceRecordId: 'sr-oe' });
    expect(plan.skip).toBe('series_engaged');

    // ② A NEW exclusion program 20 days after the old one is a new series
    // (7d interval → 14d window, no 30d floor for plain exclusion).
    mock = makeMock({
      scheduled_services: [
        { id: 'ex-1', customer_id: 'ex', service_id: 'svc-excl', status: 'completed', scheduled_date: d(20), service_key: 'rodent_exclusion' },
        { id: 'ex-2', customer_id: 'ex', service_id: 'svc-excl', status: 'completed', scheduled_date: d(0), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'ex', scheduledServiceId: 'ex-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // ③ Wildlife with a pure 'Trap installed' report is a declared initial
    // even with a prior program in the window.
    mock = makeMock({
      service_records: [{ id: 'sr-wi', customer_id: 'wi', scheduled_service_id: 'wi-2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'wildlife_trapping', values: { trap_actions: ['Trap installed'] } } }) }],
      scheduled_services: [
        { id: 'wi-1', customer_id: 'wi', service_id: 'svc-wt', status: 'completed', scheduled_date: d(12), service_key: 'wildlife_trapping' },
        { id: 'wi-2', customer_id: 'wi', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'wi', serviceRecordId: 'sr-wi' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);
    expect(plan.plan[0].templateKey).toBe('first_treatment_ask');

    // ④ Two unmatched-rental visits where the earlier phone stamp omitted
    // the unit: the current visit's unit inherits onto it → one series.
    mock = makeMock({
      customers: [{ id: 'ui', first_name: 'Max', address_line1: '1 Beach Blvd', zip: '34229' }],
      scheduled_services: [
        { id: 'ui-1', customer_id: 'ui', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '77 Bay St', service_address_zip: '34293' },
        { id: 'ui-2', customer_id: 'ui', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, property_id: null, service_address_line1: '77 Bay St', service_address_line2: 'Unit B', service_address_zip: '34293' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'ui', scheduledServiceId: 'ui-2' });
    expect(plan.seriesFinal).toBe(true);
  });

  test('r16: comma-joined trap_actions parse, and old-program engagement does not cross a declared opener', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ② The chips control persists trap_actions as a comma-joined STRING —
    // a normal wildlife setup declaration must still parse.
    let mock = makeMock({
      service_records: [{ id: 'sr-ws', customer_id: 'ws', scheduled_service_id: 'ws-2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'wildlife_trapping', values: { trap_actions: 'Trap installed, Bait/lure refreshed' } } }) }],
      scheduled_services: [
        { id: 'ws-1', customer_id: 'ws', service_id: 'svc-wt', status: 'completed', scheduled_date: d(12), service_key: 'wildlife_trapping' },
        { id: 'ws-2', customer_id: 'ws', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'ws', serviceRecordId: 'sr-ws' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // ③ A rated ask from an OLDER program (behind the current program's
    // declared opener) does not suppress the current final cadence.
    mock = makeMock({
      service_records: [
        { id: 'sr-cb1', customer_id: 'cb', scheduled_service_id: 'cb-init', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) },
        { id: 'sr-cb2', customer_id: 'cb', scheduled_service_id: 'cb-fin', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check' } } }) },
      ],
      scheduled_services: [
        { id: 'cb-old', customer_id: 'cb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(100), service_key: 'rodent_trapping' },
        { id: 'cb-init', customer_id: 'cb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(45), service_key: 'rodent_trapping' },
        { id: 'cb-fin', customer_id: 'cb', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-cb-old', customer_id: 'cb', scheduled_service_id: 'cb-old', status: 'completed' }],
      review_requests: [{ id: 'req-cb-old', customer_id: 'cb', sequence_id: 'seq-cb-old', status: 'rated' }],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'cb', serviceRecordId: 'sr-cb2' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);
  });

  test('r17: unit-omitting primary stamps classify against the primary first, and exclusion series keep their tight walk window', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① Primary is Apt 3; visit is unmatched Apt 4; an old unit-omitting
    // phone stamp of the primary must read as the primary, never inherit
    // Apt 4 into the rental's history.
    let mock = makeMock({
      customers: [{ id: 'p3', first_name: 'Ida', address_line1: '100 Main St', address_line2: 'Apt 3', zip: '34205' }],
      scheduled_services: [
        { id: 'p3-1', customer_id: 'p3', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', property_id: null, service_address_line1: '100 Main St', service_address_zip: '34205' },
        { id: 'p3-2', customer_id: 'p3', service_id: 'svc-trap', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping', follow_up_interval_days: 3, property_id: null, service_address_line1: '100 Main St', service_address_line2: 'Apt 4', service_address_zip: '34205' },
      ],
    });
    db.mockImplementation(mock);
    const plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'p3', scheduledServiceId: 'p3-2' });
    expect(plan.seriesFinal).not.toBe(true);
    expect(plan.plan).toHaveLength(1);

    // ② An exclusion program's return rides the generic followup SKU: the
    // walk borrows the nearest exclusion opener's tight window, so the
    // OLD exclusion program 20+ days back stays outside the series.
    mock = makeMock({
      scheduled_services: [
        { id: 'xw-old', customer_id: 'xw', service_id: 'svc-excl', status: 'completed', scheduled_date: d(27), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
        { id: 'xw-new', customer_id: 'xw', service_id: 'svc-excl', status: 'completed', scheduled_date: d(7), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
        { id: 'xw-fin', customer_id: 'xw', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [
        { id: 'seq-xw-old', customer_id: 'xw', scheduled_service_id: 'xw-old', status: 'completed' },
        { id: 'seq-xw-new', customer_id: 'xw', scheduled_service_id: 'xw-new', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('xw', { scheduledServiceId: 'xw-fin' });
    expect(exempt).toContain('seq-xw-new');
    expect(exempt).not.toContain('seq-xw-old');
  });

  test('r18: origin survives generic middles, in-flight openers are non-supersedable, booked future openers bound the look-ahead', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
    const inFive = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

    // ① Exclusion origin carries through generic middle checks: old
    // exclusion d27 / new opener d12 / generic checks d6 and d0.
    let mock = makeMock({
      scheduled_services: [
        { id: 'og-old', customer_id: 'og', service_id: 'svc-excl', status: 'completed', scheduled_date: d(27), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
        { id: 'og-new', customer_id: 'og', service_id: 'svc-excl', status: 'completed', scheduled_date: d(12), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
        { id: 'og-mid', customer_id: 'og', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(6), service_key: 'rodent_trapping_followup' },
        { id: 'og-fin', customer_id: 'og', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [
        { id: 'seq-og-old', customer_id: 'og', scheduled_service_id: 'og-old', status: 'completed' },
        { id: 'seq-og-new', customer_id: 'og', scheduled_service_id: 'og-new', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('og', { scheduledServiceId: 'og-fin' });
    expect(exempt).toContain('seq-og-new');
    expect(exempt).not.toContain('seq-og-old');

    // ② A claimed opener (next_run_at NULL = send in flight) is NOT
    // superseded — the final enrollment yields already_active.
    mock = makeMock({
      customers: [{ id: 'if', first_name: 'Gus', last_name: 'Y', phone: '+19410000066', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-if', customer_id: 'if', scheduled_service_id: 'if-2' }],
      scheduled_services: [
        { id: 'if-1', customer_id: 'if', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'if-2', customer_id: 'if', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [{ id: 'seq-inflight', customer_id: 'if', scheduled_service_id: 'if-1', status: 'active', current_step: 0, next_run_at: null, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
    });
    db.mockImplementation(mock);
    const prevDelay = ReviewService._SUPERSEDE_RETRY_DELAY_MS;
    ReviewService._SUPERSEDE_RETRY_DELAY_MS = 1;
    let res;
    try {
      res = await ReviewService.enrollPostService({ customerId: 'if', serviceRecordId: 'sr-if', completedAt: new Date() });
    } finally {
      ReviewService._SUPERSEDE_RETRY_DELAY_MS = prevDelay;
    }
    expect(res.started).toBe(false);
    const inflight = mock.__state.rows.review_sequences.find((r) => r.id === 'seq-inflight');
    expect(inflight.status).toBe('active');

    // ③ A booked future UNLINKED base-SKU visit is a new program's opener:
    // the current final is still final, not a middle.
    mock = makeMock({
      scheduled_services: [
        { id: 'bf-1', customer_id: 'bf', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'bf-2', customer_id: 'bf', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
        { id: 'bf-3', customer_id: 'bf', service_id: 'svc-combo', status: 'scheduled', scheduled_date: inFive, service_key: 'rodent_trapping_exclusion' },
      ],
    });
    db.mockImplementation(mock);
    const plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'bf', scheduledServiceId: 'bf-2' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);
  });

  test('r19: exclusion lineage stops at the program opener, and completed report-less rows are not booking-inferred openers', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① Declared follow-up 35d after its exclusion opener: the engagement
    // lineage stops at that opener — an older exclusion program's rating
    // does not suppress the current final.
    let mock = makeMock({
      service_records: [{ id: 'sr-el', customer_id: 'el', scheduled_service_id: 'el-fin', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check' } } }) }],
      scheduled_services: [
        { id: 'el-older', customer_id: 'el', service_id: 'svc-excl', status: 'completed', scheduled_date: d(90), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
        { id: 'el-open', customer_id: 'el', service_id: 'svc-excl', status: 'completed', scheduled_date: d(35), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
        { id: 'el-fin', customer_id: 'el', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-el-older', customer_id: 'el', scheduled_service_id: 'el-older', status: 'completed' }],
      review_requests: [{ id: 'req-el-older', customer_id: 'el', sequence_id: 'seq-el-older', status: 'rated' }],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'el', serviceRecordId: 'sr-el' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);

    // ② A COMPLETED report-less base-SKU later row is NOT a booking-level
    // opener: the deferred earlier visit stands down (series moved past).
    mock = makeMock({
      scheduled_services: [
        { id: 'cl-1', customer_id: 'cl', service_id: 'svc-trap', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping', follow_up_interval_days: 3 },
        { id: 'cl-2', customer_id: 'cl', service_id: 'svc-trap', status: 'completed', scheduled_date: d(2), service_key: 'rodent_trapping' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'cl', scheduledServiceId: 'cl-1' });
    expect(plan.skip).toBe('series_completed');
  });

  test('r20: report-less base rows never truncate the lineage, settled openers release the final, declared boundaries leave structural children', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① A completed report-less base rodent row between the final and its
    // engaged out-of-window opener does NOT truncate the lineage — the
    // rating still stands the cadence down.
    let mock = makeMock({
      service_records: [{ id: 'sr-nt', customer_id: 'nt', scheduled_service_id: 'nt-fin', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check' } } }) }],
      scheduled_services: [
        { id: 'nt-open', customer_id: 'nt', service_id: 'svc-trap', status: 'completed', scheduled_date: d(45), service_key: 'rodent_trapping' },
        { id: 'nt-mid', customer_id: 'nt', service_id: 'svc-trap', status: 'completed', scheduled_date: d(20), service_key: 'rodent_trapping' },
        { id: 'nt-fin', customer_id: 'nt', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-nt-open', customer_id: 'nt', scheduled_service_id: 'nt-open', status: 'completed' }],
      review_requests: [{ id: 'req-nt-open', customer_id: 'nt', sequence_id: 'seq-nt-open', status: 'rated' }],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'nt', serviceRecordId: 'sr-nt' });
    expect(plan.skip).toBe('series_engaged');

    // ② An in-flight opener that settles to completed during the wait
    // releases the final: the fresh cadence enrolls.
    const base = makeMock({
      customers: [{ id: 'st', first_name: 'Ora', last_name: 'Z', phone: '+19410000067', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-st', customer_id: 'st', scheduled_service_id: 'st-2' }],
      scheduled_services: [
        { id: 'st-1', customer_id: 'st', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'st-2', customer_id: 'st', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [{ id: 'seq-settle', customer_id: 'st', scheduled_service_id: 'st-1', status: 'active', current_step: 0, next_run_at: null, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
    });
    db.mockImplementation(base);
    const opener = base.__state.rows.review_sequences.find((r) => r.id === 'seq-settle');
    const settleTimer = setTimeout(() => {
      opener.status = 'completed';
      opener.stop_reason = 'completed';
    }, 25);
    const prev = ReviewService._SUPERSEDE_RETRY_DELAY_MS;
    ReviewService._SUPERSEDE_RETRY_DELAY_MS = 15;
    let res;
    try {
      res = await ReviewService.enrollPostService({ customerId: 'st', serviceRecordId: 'sr-st', completedAt: new Date() });
    } finally {
      ReviewService._SUPERSEDE_RETRY_DELAY_MS = prev;
      clearTimeout(settleTimer);
    }
    expect(res.started).toBe(true);
    expect(opener.stop_reason).toBe('completed');

    // ③ A LINKED later visit whose report declares 'Initial setup' does not
    // read as this series' structural child — the deferred final keeps its
    // cadence instead of series_completed.
    mock = makeMock({
      service_records: [{ id: 'sr-nb2', customer_id: 'nb2', scheduled_service_id: 'nb2-new', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) }],
      scheduled_services: [
        { id: 'nb2-open', customer_id: 'nb2', service_id: 'svc-trap', status: 'completed', scheduled_date: d(12), service_key: 'rodent_trapping' },
        { id: 'nb2-fin', customer_id: 'nb2', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(6), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
        { id: 'nb2-new', customer_id: 'nb2', service_id: 'svc-trap', status: 'completed', scheduled_date: d(1), service_key: 'rodent_trapping', parent_service_id: 'nb2-fin' },
      ],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'nb2', scheduledServiceId: 'nb2-fin' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);
  });

  test('r21: a stuck in-flight opener parks the final durably and the cron redeems it; report-less followup-SKU visits are never openers', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ② Retry window exhausts against a stuck in-flight opener → a
    // 'deferred' parking row persists the final; once the opener settles,
    // processReviewSequences redeems it into a real cadence.
    const mock = makeMock({
      customers: [{ id: 'pk', first_name: 'Ann', last_name: 'Q', phone: '+19410000068', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-pk', customer_id: 'pk', scheduled_service_id: 'pk-2' }],
      scheduled_services: [
        { id: 'pk-1', customer_id: 'pk', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'pk-2', customer_id: 'pk', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [{ id: 'seq-stuck', customer_id: 'pk', scheduled_service_id: 'pk-1', status: 'active', current_step: 0, next_run_at: null, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
    });
    db.mockImplementation(mock);
    const prev = ReviewService._SUPERSEDE_RETRY_DELAY_MS;
    ReviewService._SUPERSEDE_RETRY_DELAY_MS = 1;
    let res;
    try {
      res = await ReviewService.enrollPostService({ customerId: 'pk', serviceRecordId: 'sr-pk', completedAt: new Date() });
    } finally {
      ReviewService._SUPERSEDE_RETRY_DELAY_MS = prev;
    }
    expect(res.started).toBe(false);
    expect(res.reason).toBe('deferred_inflight');
    const parked = mock.__state.rows.review_sequences.find((r) => r.status === 'deferred');
    expect(parked).toBeTruthy();
    expect(parked.stop_reason).toBe('opener_in_flight');

    // The opener settles; make the parking row due and run the cron sweep.
    const stuck = mock.__state.rows.review_sequences.find((r) => r.id === 'seq-stuck');
    stuck.status = 'completed';
    parked.next_run_at = new Date(Date.now() - 1000);
    const out = await ReviewService.processReviewSequences();
    expect(out.redeemed).toBe(1);
    const replacement = mock.__state.rows.review_sequences.find((r) => r.status === 'active');
    expect(replacement).toBeTruthy();
    expect(JSON.parse(replacement.plan)).toHaveLength(3);

    // ③ A followup-SKU visit with NO report and an out-of-window opener is
    // still a follow-up by catalog definition — final cadence, not an
    // opener ask.
    const mock2 = makeMock({
      scheduled_services: [
        { id: 'fk-1', customer_id: 'fk', service_id: 'svc-trap', status: 'completed', scheduled_date: d(45), service_key: 'rodent_trapping' },
        { id: 'fk-2', customer_id: 'fk', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
    });
    db.mockImplementation(mock2);
    const plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'fk', scheduledServiceId: 'fk-2' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);
  });

  test('r22: a throwing redemption restores the parking row, and same-day boundary ties break by appointment order', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① startReviewSequence throws mid-redeem (customers lookup) → the
    // parking row is restored with backoff, not consumed.
    const base = makeMock({
      review_sequences: [{ id: 'seq-park', customer_id: 'rx', status: 'deferred', stop_reason: 'opener_in_flight', plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]), current_step: 0, touches_sent: 0, next_run_at: new Date(Date.now() - 1000), series_final: true, scheduled_service_id: 'rx-2', completed_at: new Date() }],
    });
    const throwCust = jest.fn((tbl) => {
      if (String(tbl).startsWith('customers')) throw new Error('pg blip');
      return base(tbl);
    });
    throwCust.__state = base.__state;
    db.mockImplementation(throwCust);
    const out = await ReviewService.processReviewSequences();
    expect(out.redeemed).toBe(0);
    const restored = base.__state.rows.review_sequences.find((r) => r.status === 'deferred');
    expect(restored).toBeTruthy();
    expect(restored.stop_reason).toBe('opener_in_flight');

    // ② Two same-day later openers: the EARLIER appointment bounds the
    // look-ahead, so the deferred final keeps its cadence.
    const mock = makeMock({
      service_records: [
        { id: 'sr-t1', customer_id: 'tb', scheduled_service_id: 'tb-n1', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) },
        { id: 'sr-t2', customer_id: 'tb', scheduled_service_id: 'tb-n2', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) },
      ],
      scheduled_services: [
        { id: 'tb-open', customer_id: 'tb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(20), service_key: 'rodent_trapping' },
        { id: 'tb-fin', customer_id: 'tb', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(10), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
        { id: 'tb-n1', customer_id: 'tb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(5), service_key: 'rodent_trapping', window_start: '09:00' },
        { id: 'tb-n2', customer_id: 'tb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(5), service_key: 'rodent_trapping', window_start: '13:00' },
      ],
    });
    db.mockImplementation(mock);
    const plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'tb', scheduledServiceId: 'tb-fin' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);
  });

  test('r23: plain-base future checks are not boundaries, and lineage same-day ties break by appointment order', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
    const inFive = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

    // ③ A booked future PLAIN rodent_trapping visit may be this program's
    // own check — it is NOT a booking-level boundary, so the middle visit
    // stands down.
    let mock = makeMock({
      scheduled_services: [
        { id: 'pb-1', customer_id: 'pb', service_id: 'svc-trap', status: 'completed', scheduled_date: d(8), service_key: 'rodent_trapping' },
        { id: 'pb-2', customer_id: 'pb', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
        { id: 'pb-3', customer_id: 'pb', service_id: 'svc-trap', status: 'scheduled', scheduled_date: inFive, service_key: 'rodent_trapping' },
      ],
    });
    db.mockImplementation(mock);
    let plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'pb', scheduledServiceId: 'pb-2' });
    expect(plan.skip).toBe('multi_treatment_middle');

    // ① Lineage same-day tie: the current program's declared opener (1pm)
    // shares a date with the old program's rated final (9am) — the opener
    // sorts first and bounds the walk, so the old rating does not suppress
    // the current final.
    mock = makeMock({
      service_records: [
        { id: 'sr-lt1', customer_id: 'lt', scheduled_service_id: 'lt-open', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Initial setup' } } }) },
        { id: 'sr-lt2', customer_id: 'lt', scheduled_service_id: 'lt-fin', service_data: JSON.stringify({ typedReportSnapshot: { type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check' } } }) },
      ],
      scheduled_services: [
        { id: 'lt-oldfin', customer_id: 'lt', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(35), service_key: 'rodent_trapping_followup', window_start: '09:00' },
        { id: 'lt-open', customer_id: 'lt', service_id: 'svc-trap', status: 'completed', scheduled_date: d(35), service_key: 'rodent_trapping', window_start: '13:00' },
        { id: 'lt-fin', customer_id: 'lt', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [{ id: 'seq-lt-oldfin', customer_id: 'lt', scheduled_service_id: 'lt-oldfin', status: 'completed' }],
      review_requests: [{ id: 'req-lt-oldfin', customer_id: 'lt', sequence_id: 'seq-lt-oldfin', status: 'rated' }],
    });
    db.mockImplementation(mock);
    plan = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'lt', serviceRecordId: 'sr-lt2' });
    expect(plan.seriesFinal).toBe(true);
    expect(plan.plan).toHaveLength(3);
  });

  test('r24: a still-in-flight opener releases the claimed parking row instead of consuming it', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'rp', first_name: 'Ivy', last_name: 'R', phone: '+19410000069', nearest_location_id: 'bradenton' }],
      scheduled_services: [
        { id: 'rp-1', customer_id: 'rp', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'rp-2', customer_id: 'rp', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [
        { id: 'seq-hung', customer_id: 'rp', scheduled_service_id: 'rp-1', status: 'active', current_step: 0, next_run_at: null, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) },
        { id: 'seq-park2', customer_id: 'rp', status: 'deferred', stop_reason: 'opener_in_flight', plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]), current_step: 0, touches_sent: 0, next_run_at: new Date(Date.now() - 1000), series_final: true, scheduled_service_id: 'rp-2', completed_at: new Date() },
      ],
    });
    db.mockImplementation(mock);
    const prev = ReviewService._SUPERSEDE_RETRY_DELAY_MS;
    ReviewService._SUPERSEDE_RETRY_DELAY_MS = 1;
    let out;
    try {
      out = await ReviewService.processReviewSequences();
    } finally {
      ReviewService._SUPERSEDE_RETRY_DELAY_MS = prev;
    }
    expect(out.redeemed).toBe(0);
    const released = mock.__state.rows.review_sequences.find((r) => r.id === 'seq-park2');
    expect(released).toBeTruthy();
    expect(released.status).toBe('deferred');
    expect(new Date(released.next_run_at).getTime()).toBeGreaterThan(Date.now());
  });

  test('r25: same-day origin ties in the walk peek pick the later appointment deterministically', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
    // Same-day base pair at d-7 (exclusion 9am, trapping setup 1pm): the
    // walk still reaches the current program's opener chain and stays
    // deterministic whichever DB order returns the pair. (The reachable
    // set is dominated by the larger-window key in the pair; the tie-break
    // fixes WHICH key anchors hop 1.)
    const mock = makeMock({
      scheduled_services: [
        { id: 'ot-excl', customer_id: 'ot', service_id: 'svc-excl', status: 'completed', scheduled_date: d(7), service_key: 'rodent_exclusion', follow_up_interval_days: 7, window_start: '09:00' },
        { id: 'ot-trap', customer_id: 'ot', service_id: 'svc-trap', status: 'completed', scheduled_date: d(7), service_key: 'rodent_trapping', follow_up_interval_days: 3, window_start: '13:00' },
        { id: 'ot-fin', customer_id: 'ot', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3 },
      ],
      review_sequences: [
        { id: 'seq-ot-trap', customer_id: 'ot', scheduled_service_id: 'ot-trap', status: 'completed' },
        { id: 'seq-ot-excl', customer_id: 'ot', scheduled_service_id: 'ot-excl', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('ot', { scheduledServiceId: 'ot-fin' });
    expect(exempt).toContain('seq-ot-trap');
    expect(exempt).toContain('seq-ot-excl');
  });

  test('r26: a same-day exclusion opener anchors the walk window, and a failing park write propagates', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

    // ① Exclusion opener 9am + its generic check 1pm the SAME day: the
    // opener anchors hop 1 with the 14-day exclusion window, so the old
    // program at d-16 stays out of the exemption walk.
    const mock = makeMock({
      scheduled_services: [
        { id: 'sd-old', customer_id: 'sdo', service_id: 'svc-excl', status: 'completed', scheduled_date: d(16), service_key: 'rodent_exclusion', follow_up_interval_days: 7 },
        { id: 'sd-open', customer_id: 'sdo', service_id: 'svc-excl', status: 'completed', scheduled_date: d(0), service_key: 'rodent_exclusion', follow_up_interval_days: 7, window_start: '09:00' },
        { id: 'sd-fin', customer_id: 'sdo', service_id: 'svc-trap-fu', status: 'completed', scheduled_date: d(0), service_key: 'rodent_trapping_followup', follow_up_interval_days: 3, window_start: '13:00' },
      ],
      review_sequences: [
        { id: 'seq-sd-old', customer_id: 'sdo', scheduled_service_id: 'sd-old', status: 'completed' },
        { id: 'seq-sd-open', customer_id: 'sdo', scheduled_service_id: 'sd-open', status: 'completed' },
      ],
    });
    db.mockImplementation(mock);
    const exempt = await ReviewService._seriesExemptSequenceIds('sdo', { scheduledServiceId: 'sd-fin' });
    expect(exempt).toContain('seq-sd-open');
    expect(exempt).not.toContain('seq-sd-old');

    // ② A parking-write failure PROPAGATES instead of degrading into
    // already_active with no durable retry.
    const base = makeMock({
      customers: [{ id: 'pw', first_name: 'Al', last_name: 'S', phone: '+19410000070', nearest_location_id: 'bradenton' }],
      scheduled_services: [
        { id: 'pw-1', customer_id: 'pw', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'pw-2', customer_id: 'pw', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [{ id: 'seq-hung2', customer_id: 'pw', scheduled_service_id: 'pw-1', status: 'active', current_step: 0, next_run_at: null, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
    });
    let armed = false;
    const failInsert = jest.fn((tbl) => {
      const q = base(tbl);
      if (armed && String(tbl) === 'review_sequences') {
        const origInsert = q.insert.bind(q);
        q.insert = (row) => {
          if (row && row.status === 'deferred') throw new Error('pg blip on park');
          return origInsert(row);
        };
      }
      return q;
    });
    failInsert.__state = base.__state;
    db.mockImplementation(failInsert);
    armed = true;
    const prev = ReviewService._SUPERSEDE_RETRY_DELAY_MS;
    ReviewService._SUPERSEDE_RETRY_DELAY_MS = 1;
    let threw = false;
    try {
      await ReviewService.startReviewSequence({
        customerId: 'pw',
        plan: [{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }],
        seriesFinal: true,
        scheduledServiceId: 'pw-2',
      });
    } catch (err) {
      threw = true;
    } finally {
      ReviewService._SUPERSEDE_RETRY_DELAY_MS = prev;
    }
    expect(threw).toBe(true);
  });

  test('r27: a cron claim landing mid-supersession parks the final instead of already_active', async () => {
    mockGates.reviewSequences = true;
    const d = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
    const base = makeMock({
      customers: [{ id: 'mc', first_name: 'Kay', last_name: 'T', phone: '+19410000071', nearest_location_id: 'bradenton' }],
      scheduled_services: [
        { id: 'mc-1', customer_id: 'mc', service_id: 'svc-wt', status: 'completed', scheduled_date: d(2), service_key: 'wildlife_trapping' },
        { id: 'mc-2', customer_id: 'mc', service_id: 'svc-wt', status: 'completed', scheduled_date: d(0), service_key: 'wildlife_trapping', follow_up_interval_days: 1 },
      ],
      review_sequences: [{ id: 'seq-claimrace', customer_id: 'mc', scheduled_service_id: 'mc-1', status: 'active', current_step: 0, next_run_at: new Date(Date.now() + 3600000), plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]) }],
    });
    // Simulate the cron claiming the opener between the proof and the
    // transactional stop: the first review_requests probe (the zero-sent
    // check inside the proof) flips next_run_at to null.
    const claimConn = jest.fn((tbl) => {
      if (String(tbl) === 'review_requests') {
        const opener = base.__state.rows.review_sequences.find((r) => r.id === 'seq-claimrace');
        if (opener && opener.status === 'active') opener.next_run_at = null;
      }
      return base(tbl);
    });
    claimConn.__state = base.__state;
    db.mockImplementation(claimConn);
    const res = await ReviewService.startReviewSequence({
      customerId: 'mc',
      plan: [{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }],
      seriesFinal: true,
      scheduledServiceId: 'mc-2',
    });
    expect(res.reason).toBe('deferred_inflight');
    const parked = base.__state.rows.review_sequences.find((r) => r.status === 'deferred');
    expect(parked).toBeTruthy();
    const opener = base.__state.rows.review_sequences.find((r) => r.id === 'seq-claimrace');
    expect(opener.status).toBe('active');
  });

  test('the first-treatment exemption is scoped to the series-final enrollment (resolver seriesFinal flag)', async () => {
    mockGates.reviewSequences = true;
    const recent = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    // Final roach visit → seriesFinal:true rides the plan resolution.
    const mock = makeMock({
      service_records: [{ id: 'sr-sf', customer_id: 'sf-1', scheduled_service_id: 'ss-r2' }],
      scheduled_services: [
        { id: 'ss-r1', customer_id: 'sf-1', service_id: 'svc-roach', status: 'completed', scheduled_date: recent, service_key: 'cockroach_control' },
        { id: 'ss-r2', customer_id: 'sf-1', service_id: 'svc-roach', status: 'completed', scheduled_date: today, service_key: 'cockroach_control' },
      ],
    });
    db.mockImplementation(mock);
    const finalVisit = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'sf-1', serviceRecordId: 'sr-sf' });
    expect(finalVisit.seriesFinal).toBe(true);
    expect(finalVisit.plan).toHaveLength(3);

    // Direct visit identity (no service_records row yet) resolves the same.
    const direct = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'sf-1', scheduledServiceId: 'ss-r2' });
    expect(direct.seriesFinal).toBe(true);

    // An unlinked one-time completion resolves WITHOUT the exemption flag —
    // its enrollment counts the first-treatment ask for cap/cooldown.
    const mock2 = makeMock({});
    db.mockImplementation(mock2);
    const unrelated = await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'sf-2' });
    expect(unrelated.seriesFinal).not.toBe(true);
  });

  test('an OVERDUE but still-live follow-up child keeps the series classification (status-only liveness)', async () => {
    mockGates.reviewSequences = true;
    const pastDue = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'od-1', first_name: 'Ben', last_name: 'N', phone: '+19410000054', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-od', customer_id: 'od-1', scheduled_service_id: 'ss-od-src' }],
      scheduled_services: [
        { id: 'ss-od-src', customer_id: 'od-1', status: 'completed', scheduled_date: pastDue },
        // Follow-up was scheduled for 5 days ago and never worked — still live.
        { id: 'ss-od-child', customer_id: 'od-1', followup_source_service_id: 'ss-od-src', status: 'confirmed', scheduled_date: pastDue },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'od-1', serviceRecordId: 'sr-od', completedAt: new Date() });

    expect(result.started).toBe(true);
    const plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');
  });

  test('a forwarded short-template ask (review wording + /l/ short link) triggers the standdown', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'ma-5', first_name: 'Ivy', last_name: 'P', phone: '+19410000055', nearest_location_id: 'bradenton' }],
      sms_log: [{ id: 'sms-5', customer_id: 'ma-5', direction: 'outbound', status: 'sent', message_body: 'Hi Ivy! Just a quick nudge from Waves - that review link one more time: https://portal.wavespestcontrol.com/l/ab12c', created_at: new Date(Date.now() - 2 * 86400000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ma-5', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('manual_ask_recent');
  });

  test('a second enrollment for the SAME service record is rejected even after the first sequence completed (cap-exempt dedupe)', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'dd-1', first_name: 'Kim', last_name: 'J', phone: '+19410000053', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-dd', customer_id: 'dd-1', scheduled_service_id: 'ss-dd' }],
      scheduled_services: [{ id: 'ss-dd', customer_id: 'dd-1', service_id: 'svc-roach', status: 'completed', scheduled_date: '2026-08-01', service_key: 'cockroach_control' }],
      // The visit-1 one-step sequence already ran to completion — its
      // cap-exempt ask is invisible to cap/cooldown, so only the per-record
      // dedupe stands between the paid-invoice re-enrollment and a
      // duplicate first-treatment text.
      review_sequences: [{ id: 'seq-dd', customer_id: 'dd-1', service_record_id: 'sr-dd', status: 'completed', stop_reason: 'completed', current_step: 1, touches_sent: 1, plan: '[]', started_at: new Date(Date.now() - 3600000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'dd-1', serviceRecordId: 'sr-dd', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('service_record_enrolled');
    expect(mock.__state.rows.review_sequences).toHaveLength(1);
  });

  test('an expired uncertain reservation does not prevent a new cadence enrollment', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'reservation-c', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'bradenton' }],
      sms_log: [{ id: 'reservation-sms', customer_id: 'reservation-c', direction: 'outbound', status: 'sending', message_body: 'Please leave a Google review.', metadata: { review_ask_reservation: true }, created_at: new Date(Date.now() - 4 * 86400000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'reservation-c', completedAt: new Date() });

    expect(result.started).toBe(true);
    expect(mock.__state.rows.review_sequences).toHaveLength(1);
  });

  test('a hand-sent review ask in the last 30 days stands the cadence down (manual_ask_recent)', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'ma-1', first_name: 'Cat', last_name: 'F', phone: '+19410000046', nearest_location_id: 'bradenton' }],
      sms_log: [{ id: 'sms-1', customer_id: 'ma-1', direction: 'outbound', message_body: 'Loved seeing you today! A quick review here would mean a lot: https://g.page/r/waves-brdn/review', created_at: new Date(Date.now() - 2 * 86400000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ma-1', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('manual_ask_recent');
    expect(mock.__state.rows.review_sequences).toHaveLength(0);
  });

  test('the pipeline\'s own review SMS does not trigger the manual-ask standdown (time-correlated to a review_requests send)', async () => {
    mockGates.reviewSequences = true;
    const sentAt = new Date(Date.now() - 5 * 86400000); // 5 days ago
    const mock = makeMock({
      customers: [{ id: 'ma-2', first_name: 'Ben', last_name: 'G', phone: '+19410000047', nearest_location_id: 'bradenton' }],
      sms_log: [{ id: 'sms-2', customer_id: 'ma-2', direction: 'outbound', message_body: 'Hi Ben! A quick Google review would help us: https://portal.test/l/abc', created_at: sentAt }],
      review_requests: [{ id: 'rr-corr', customer_id: 'ma-2', template_key: 'friendly_ask', status: 'sent', sms_sent_at: new Date(sentAt.getTime() + 60000), sent_at: new Date(sentAt.getTime() + 60000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ma-2', completedAt: new Date() });

    // The correlated pipeline send must NOT read as a hand-sent ask — it falls
    // through to the normal 30-day cooldown instead of manual_ask_recent.
    expect(result.started).toBe(false);
    expect(result.reason).toBe('cooldown');
  });

  test('an explicit operator delay wins over the smart send window in cadence mode', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'td-1', first_name: 'Val', last_name: 'N', phone: '+19410000070', nearest_location_id: 'bradenton' }],
    });
    db.mockImplementation(mock);

    const before = Date.now();
    const result = await ReviewService.enrollPostService({ customerId: 'td-1', delayMinutes: 30, legacyDelayMinutes: 120, completedAt: new Date() });

    expect(result.started).toBe(true);
    const scheduled = result.scheduledFor.getTime();
    expect(scheduled).toBeGreaterThanOrEqual(before + 29 * 60000);
    expect(scheduled).toBeLessThanOrEqual(before + 31 * 60000);
  });

  test('paid webhook projections delegate packet ownership before the representative record review policy', async () => {
    const enroll = require('../services/visit-completion-packets').enrollVisitCompletionReviewForInvoice;
    enroll.mockResolvedValueOnce({ enrolled: false, reason: 'member_review_suppressed' });
    const individual = jest.spyOn(ReviewService, 'enrollPostService');
    const result = await ReviewService.enrollForPaidInvoice({ id: 'packet-invoice', customer_id: 'customer-1', service_record_id: 'representative-record' });
    // The paid signal names itself, so a combined visit already asked at the visit starts nothing.
    expect(enroll).toHaveBeenCalledWith('packet-invoice', expect.anything(), { trigger: 'payment' });
    expect(individual).not.toHaveBeenCalled();
    expect(result).toEqual({ enrolled: false, reason: 'member_review_suppressed' });
    individual.mockRestore();
  });

  test('enrollForPaidInvoice parses a naive ET reviewScheduledFor as Eastern wall-clock', async () => {
    mockGates.reviewSequences = true;
    // The completion panel posts timezone-less ET ('YYYY-MM-DDTHH:mm'). Build
    // one ~6h out in ET and confirm the schedule lands on the ET instant, not
    // the (4-5h earlier) UTC misread.
    const etWallClock = (ms) => new Date(ms).toLocaleString('sv-SE', { timeZone: 'America/New_York' }).replace(' ', 'T').slice(0, 16);
    let targetMs = Date.now() + 6 * 3600000;
    // In the November fall-back hour one ET wall-clock time names two
    // instants (CI hit it 2026-11-01 00:54Z). Step past that hour.
    while (etWallClock(targetMs - 3600000) === etWallClock(targetMs)
      || etWallClock(targetMs + 3600000) === etWallClock(targetMs)) targetMs += 3600000;
    const naiveEt = etWallClock(targetMs);
    const mock = makeMock({
      customers: [{ id: 'et-1', first_name: 'Ria', last_name: 'W', phone: '+19410000075', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-et', customer_id: 'et-1', structured_notes: JSON.stringify({ requestReview: true, reviewScheduledFor: naiveEt }) }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.enrollForPaidInvoice({ id: 'inv-et', customer_id: 'et-1', service_record_id: 'sr-et' });

    expect(out.enrolled).toBe(true);
    const runAt = mock.__state.rows.review_sequences[0].next_run_at.getTime();
    expect(Math.abs(runAt - targetMs)).toBeLessThanOrEqual(120000);
  });

  test('enrollForPaidInvoice honors the completion panel timing stored on the service record', async () => {
    mockGates.reviewSequences = true;
    const scheduledAt = new Date(Date.now() + 6 * 3600000).toISOString(); // custom time, 6h out
    const mock = makeMock({
      customers: [{ id: 'pt-1', first_name: 'Iva', last_name: 'S', phone: '+19410000073', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-pt', customer_id: 'pt-1', structured_notes: JSON.stringify({ requestReview: true, visitOutcome: 'completed', reviewScheduledFor: scheduledAt }) }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.enrollForPaidInvoice({ id: 'inv-pt', customer_id: 'pt-1', service_record_id: 'sr-pt' });

    expect(out.enrolled).toBe(true);
    const runAt = mock.__state.rows.review_sequences[0].next_run_at.getTime();
    const target = new Date(scheduledAt).getTime();
    expect(Math.abs(runAt - target)).toBeLessThanOrEqual(90000);

    // An elapsed stored time sends immediately (first cron tick), not never.
    const mock2 = makeMock({
      customers: [{ id: 'pt-2', first_name: 'Ugo', last_name: 'T', phone: '+19410000074', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-pt2', customer_id: 'pt-2', structured_notes: JSON.stringify({ requestReview: true, reviewDelayMinutes: 0 }) }],
    });
    db.mockImplementation(mock2);
    const before = Date.now();
    const out2 = await ReviewService.enrollForPaidInvoice({ id: 'inv-pt2', customer_id: 'pt-2', service_record_id: 'sr-pt2' });
    expect(out2.enrolled).toBe(true);
    const runAt2 = mock2.__state.rows.review_sequences[0].next_run_at.getTime();
    expect(runAt2).toBeLessThanOrEqual(before + 60000 + 5000);
  });

  test('enrollForPaidInvoice enrolls a completion invoice and honors the completion opt-out', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'pi-1', first_name: 'Ned', last_name: 'C', phone: '+19410000071', nearest_location_id: 'venice' }],
      service_records: [{ id: 'sr-pi', customer_id: 'pi-1', structured_notes: JSON.stringify({ requestReview: true, visitOutcome: 'completed' }) }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.enrollForPaidInvoice({ id: 'inv-pi', customer_id: 'pi-1', service_record_id: 'sr-pi', invoice_number: 'WPC-1' }, { source: 'record_payment' });
    expect(out.enrolled).toBe(true);
    expect(mock.__state.rows.review_sequences).toHaveLength(1);

    // Opt-out recorded at completion blocks it.
    const mock2 = makeMock({
      customers: [{ id: 'pi-2', first_name: 'Oli', last_name: 'D', phone: '+19410000072', nearest_location_id: 'venice' }],
      service_records: [{ id: 'sr-pi2', customer_id: 'pi-2', structured_notes: JSON.stringify({ requestReview: false }) }],
    });
    db.mockImplementation(mock2);
    const out2 = await ReviewService.enrollForPaidInvoice({ id: 'inv-pi2', customer_id: 'pi-2', service_record_id: 'sr-pi2' });
    expect(out2).toEqual({ enrolled: false, reason: 'completion_opted_out' });
    expect(mock2.__state.rows.review_sequences).toHaveLength(0);

    // Standalone invoices (no service record) are a no-op here.
    const out3 = await ReviewService.enrollForPaidInvoice({ id: 'inv-pi3', customer_id: 'pi-2', service_record_id: null });
    expect(out3).toEqual({ enrolled: false, reason: 'not_completion_invoice' });
  });

  test('a backdated closeout pays out by its frozen ask only (GATE_REVIEW_LATE_CLOSE_ASK)', async () => {
    mockGates.reviewSequences = true;
    // Frozen false (the usual backfill, or a kept ask a blocking suppression turned off): the payment never asks.
    const off = makeMock({
      customers: [{ id: 'lc-1', first_name: 'Eli', last_name: 'F', phone: '+19410000091', nearest_location_id: 'venice' }],
      service_records: [{ id: 'sr-lc1', customer_id: 'lc-1', structured_notes: JSON.stringify({ backfill: true, requestReview: false, visitOutcome: 'completed' }) }],
    });
    db.mockImplementation(off);
    expect(await ReviewService.enrollForPaidInvoice({ id: 'inv-lc1', customer_id: 'lc-1', service_record_id: 'sr-lc1' }))
      .toEqual({ enrolled: false, reason: 'completion_opted_out' });
    expect(off.__state.rows.review_sequences).toHaveLength(0);
    // Frozen true (a kept late-close ask whose visit-time enrollment has not answered): the payment keeps it.
    const on = makeMock({
      customers: [{ id: 'lc-2', first_name: 'Gus', last_name: 'H', phone: '+19410000092', nearest_location_id: 'venice' }],
      service_records: [{ id: 'sr-lc2', customer_id: 'lc-2', structured_notes: JSON.stringify({ backfill: true, requestReview: true, visitOutcome: 'completed' }) }],
    });
    db.mockImplementation(on);
    expect((await ReviewService.enrollForPaidInvoice({ id: 'inv-lc2', customer_id: 'lc-2', service_record_id: 'sr-lc2' })).enrolled).toBe(true);
  });

  test('a visit whose visit-time ask answered gets no second ask from its payment', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'av-1', first_name: 'Ada', last_name: 'V', phone: '+19410000081', nearest_location_id: 'venice' }],
      service_records: [{ id: 'sr-av', customer_id: 'av-1', structured_notes: JSON.stringify({ requestReview: true, visitOutcome: 'completed', reviewAskedAtVisit: true }) }],
    });
    db.mockImplementation(mock);
    const enrolled = jest.spyOn(ReviewService, 'enrollPostService');
    const out = await ReviewService.enrollForPaidInvoice({ id: 'inv-av', customer_id: 'av-1', service_record_id: 'sr-av', invoice_number: 'WPC-AV' }, { source: 'stripe_webhook' });
    expect(out).toEqual({ enrolled: false, reason: 'asked_at_visit' });
    expect(enrolled).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences).toHaveLength(0);
    enrolled.mockRestore();

    // No marker (no visit-time ask, a passing failure, or the payment came first): the payment keeps its ask.
    const mock2 = makeMock({
      customers: [{ id: 'av-2', first_name: 'Bo', last_name: 'V', phone: '+19410000082', nearest_location_id: 'venice' }],
      service_records: [{ id: 'sr-av2', customer_id: 'av-2', structured_notes: JSON.stringify({ requestReview: true, visitOutcome: 'completed' }) }],
    });
    db.mockImplementation(mock2);
    const out2 = await ReviewService.enrollForPaidInvoice({ id: 'inv-av2', customer_id: 'av-2', service_record_id: 'sr-av2', invoice_number: 'WPC-AV2' }, { source: 'stripe_webhook' });
    expect(out2.enrolled).toBe(true);
    expect(mock2.__state.rows.review_sequences).toHaveLength(1);
  });

  test('a cadence touch recovers technician_id + service_date from the service record (rate-page context)', async () => {
    const svcDate = '2026-07-27';
    const mock = makeMock({
      customers: [{ id: 'vc-1', first_name: 'Kim', last_name: 'H', phone: '+19410000050', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-1', customer_id: 'vc-1', service_type: 'Quarterly Pest Control', service_date: svcDate, technician_id: 'tech-7', scheduled_service_id: null }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.startReviewSequence({ customerId: 'vc-1', serviceRecordId: 'sr-1', serviceType: 'Quarterly Pest Control', techName: 'Adam', startedBy: 'admin-1' });

    expect(result.started).toBe(true);
    const touch = mock.__state.rows.review_requests[0];
    expect(touch.technician_id).toBe('tech-7');
    expect(touch.service_date).toBe(svcDate);
    expect(touch.service_record_id).toBe('sr-1');
  });

  test('a step overdue by more than 7 days (gate toggled off/on) retires as stale instead of firing', async () => {
    const mock = makeMock({
      customers: [{ id: 'st-1', first_name: 'Ana', last_name: 'F', phone: '+19410000080', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seq-st', customer_id: 'st-1', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        // Due 10 days ago — the cron was frozen (gate off) and just came back.
        started_at: new Date(Date.now() - 13 * 86400000), next_run_at: new Date(Date.now() - 10 * 86400000),
      }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('stale');
  });

  test('a first touch legitimately scheduled ~30 days out fires when just-due (not stale)', async () => {
    const mock = makeMock({
      customers: [{ id: 'st-2', first_name: 'Bo', last_name: 'K', phone: '+19410000082', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seq-st2', customer_id: 'st-2', status: 'active', current_step: 0, touches_sent: 0,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
        // Operator scheduled the start 30 days out; it just came due.
        started_at: new Date(Date.now() - 30 * 86400000), next_run_at: new Date(Date.now() - 120000),
      }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(out.sent).toBe(1);
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(mock.__state.rows.review_sequences[0].status).toBe('completed');
  });

  // codex #4338 P1, round 2: an uncertain provider handoff on a cadence step
  // used to fall into the generic deferred/transient branch, which reschedules
  // next_run_at +30 minutes — so the NEXT processReviewSequences tick re-ran
  // this same step and sent a second text. The sequence must hold instead.
  // #4332 (direct serialization) supersedes the whole-sequence hold for ASK
  // templates: the sms_log reservation is durable evidence, so the step may be
  // retried after the full 72-hour ask-spacing window — never the generic
  // 30-minute reschedule (the #4338 P1). No-link check-ins, which take no
  // reservation, still hold the sequence (see the deferred-write test below).
  test('an uncertain provider handoff on a cadence step waits the full ask-spacing window — no 30-minute reschedule, no second send', async () => {
    const mock = makeMock({
      customers: [{ id: 'unc-1', first_name: 'Uma', last_name: 'N', phone: '+19410000090', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seq-unc', customer_id: 'unc-1', status: 'active', current_step: 0, touches_sent: 0,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
        started_at: new Date(Date.now() - 60000), next_run_at: new Date(Date.now() - 60000),
      }],
    });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, blocked: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE' });

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(out.sent).toBe(0);
    expect(out.stopped).toBe(0);
    expect(out.completed).toBe(0);
    const seq = mock.__state.rows.review_sequences[0];
    expect(seq.status).toBe('active'); // held, not stopped — an operator/later evidence can still resolve it
    expect(seq.current_step).toBe(0); // not advanced
    // Rescheduled to the ask-spacing window, never the 30-minute retry.
    expect(seq.next_run_at.getTime()).toBeGreaterThanOrEqual(Date.now() + 72 * 3600000 - 1000);
    expect(JSON.parse(seq.decision).reason).toBe('provider_uncertain');
    // The reservation stays as durable evidence for every other dispatcher.
    expect(mock.__state.rows.sms_log[0]).toMatchObject({ status: 'sending' });

    // A second cron tick must not re-send: next_run_at sits 72h out, so this
    // row does not re-enter the due query.
    mockSendCustomerMessage.mockClear();
    const out2 = await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out2.sent).toBe(0);
  });

  // codex #4338 P1, round 2: sendCustomerMessage can throw AFTER the provider
  // handoff (audit-persistence failure) instead of returning. _sendOutreachSms's
  // old catch retried blind on ANY throw; this proves the thrown case reaches
  // the SAME sequence-hold behavior as a returned uncertain result above.
  test('an uncertain provider handoff THROWN (not returned) also waits the ask-spacing window, end to end', async () => {
    const mock = makeMock({
      customers: [{ id: 'unc-2', first_name: 'Vic', last_name: 'N', phone: '+19410000091', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seq-unc2', customer_id: 'unc-2', status: 'active', current_step: 0, touches_sent: 0,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
        started_at: new Date(Date.now() - 60000), next_run_at: new Date(Date.now() - 60000),
      }],
    });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockImplementationOnce(() => {
      throw Object.assign(new Error('audit write failed'), {
        providerOutcome: { sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE' },
      });
    });

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(out.sent).toBe(0);
    const seq = mock.__state.rows.review_sequences[0];
    expect(seq.status).toBe('active');
    expect(seq.next_run_at.getTime()).toBeGreaterThanOrEqual(Date.now() + 72 * 3600000 - 1000);
    expect(JSON.parse(seq.decision).reason).toBe('provider_uncertain');
    const req = mock.__state.rows.review_requests.find((r) => r.sequence_id === 'seq-unc2');
    expect(req.status).toBe('failed'); // the sequence owns the retry; the reservation holds the evidence
    expect(mock.__state.rows.sms_log[0]).toMatchObject({ status: 'sending' });
  });

  // codex #4338 P1, round 3: a RETURNED uncertain result whose OWN
  // deferred-status DB write then fails used to be caught by
  // _sendOutreachSms's bookkeeping catch, which only special-cased
  // result.sent and fell back to `retryable: true` for everything else —
  // losing the known-uncertain marker and letting _runSequenceStep
  // reschedule a step whose send may already have landed.
  test('a bookkeeping failure on the deferred-status write still surfaces as uncertain, not a blind retryable', async () => {
    const mock = makeMock({
      customers: [{ id: 'unc-3', first_name: 'Wes', last_name: 'N', phone: '+19410000092', nearest_location_id: 'bradenton' }],
    }, {
      onUpdate: (table, patch) => {
        if (table === 'review_requests' && patch.status === 'deferred') throw new Error('pg blip on deferred-status write');
      },
    });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockResolvedValueOnce({
      sent: false, blocked: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE', auditLogId: 'audit-unc3',
    });

    // A no-link check-in: no reservation, so the deferred-status write IS the
    // only hold — its failure must still surface as uncertain (ask templates
    // take the reservation-backed 72h retry above instead).
    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'resolution_check', manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(false);
    expect(out.uncertain).toBe(true);
    expect(out.deferred).toBe(true);
    expect(out.retryable).toBeUndefined(); // never the generic bookkeeping_failed shape
  });

  test('an ask delivered outside the sequence (legacy path while gate was off) supersedes the cadence', async () => {
    const mock = makeMock({
      customers: [{ id: 'sp-1', first_name: 'Eli', last_name: 'G', phone: '+19410000081', nearest_location_id: 'venice' }],
      review_sequences: [{
        id: 'seq-sp', customer_id: 'sp-1', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 5 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
      review_requests: [
        // The cadence's own touch — must NOT count as external.
        { id: 'rr-own', sequence_id: 'seq-sp', customer_id: 'sp-1', channel: 'sms', sms_sent_at: new Date(Date.now() - 5 * 86400000), created_at: new Date(Date.now() - 5 * 86400000) },
        // A legacy one-off ask delivered yesterday (no sequence linkage).
        { id: 'rr-ext', sequence_id: null, customer_id: 'sp-1', channel: 'sms', sms_sent_at: new Date(Date.now() - 86400000), created_at: new Date(Date.now() - 86400000) },
      ],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('superseded');
  });

  // A sequence sitting at its Day-4 reminder (step 1), Day-0 already sent 4
  // days ago — the drafter's remaining home after the Day-0 touch became
  // controlled composition (owner decision 2026-09-07).
  function reminderStepFixture(id, customer, extra = {}) {
    return {
      customers: [customer],
      review_sequences: [{
        id, customer_id: customer.id, status: 'active', current_step: 1, touches_sent: 1, service_type: 'pest control', tech_name: 'Adam',
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 4 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
      review_requests: [
        { id: `${id}-day0`, sequence_id: id, sequence_step: 0, customer_id: customer.id, channel: 'sms', template_key: 'day0_ask', status: 'sent', sms_sent_at: new Date(Date.now() - 4 * 86400000), created_at: new Date(Date.now() - 4 * 86400000) },
        ...(extra.review_requests || []),
      ],
      // Any other table the test needs (e.g. the visit tech voice drafts about).
      ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'review_requests')),
    };
  }

  test('a personalized draft becomes the Day-4 reminder body (persisted as custom_body, link substituted)', async () => {
    const draft = 'Hi Stan, Adam here — hope the ants are staying gone after Tuesday. If we earned it: {review_url}. Anything off, just reply here.';
    mockDraftAskBody.mockResolvedValue(draft);
    const mock = makeMock(reminderStepFixture('seq-pd1', { id: 'pd-1', first_name: 'Stan', last_name: 'Q', phone: '+19410000040', nearest_location_id: 'bradenton' }));
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(out.sent).toBe(1);
    expect(mockDraftAskBody).toHaveBeenCalledWith(expect.objectContaining({ serviceType: 'pest control', techName: 'Adam', recipientFirstName: 'Stan', sequenceStep: 1 }));
    const touch = mock.__state.rows.review_requests.find((r) => r.sequence_step === 1);
    expect(touch.custom_body).toBe(draft);
    // Personalized provenance: the outreach funnel groups by template_key, so
    // a drafted touch must not be credited to the control template.
    expect(touch.template_key).toBe('soft_reminder_personalized');
    // The sent SMS is the draft with {review_url} resolved to the tokenized link.
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).toContain('hope the ants are staying gone after Tuesday');
    expect(sentBody).toContain(`https://portal.test/rate/${touch.token}`);
    expect(sentBody).not.toContain('{review_url}');
  });

  test('a rejected/failed draft falls back to the standard template (reminder still sends)', async () => {
    mockDraftAskBody.mockResolvedValue(null);
    const mock = makeMock(reminderStepFixture('seq-pd2', { id: 'pd-2', first_name: 'Ada', last_name: 'V', phone: '+19410000041', nearest_location_id: 'venice' }));
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(out.sent).toBe(1);
    const touch = mock.__state.rows.review_requests.find((r) => r.sequence_step === 1);
    expect(touch.custom_body == null).toBe(true);
    expect(touch.template_key).toBe('soft_reminder');
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).toContain('Quick nudge from Waves'); // soft_reminder template copy
  });

  describe('controlled Day-0 composition (owner decision 2026-09-07)', () => {
    const { countSegments } = require('../services/messaging/segment-counter');
    const { normalizeGsmPunctuation } = require('../services/messaging/gsm-normalize');
    const { stripSmsUrlScheme } = require('../services/messaging/sms-link-policy');

    test('the Day-0 SMS is composed from verified fields — never the drafter, no "today", one segment as sent', async () => {
      mockDraftAskBody.mockResolvedValue('SHOULD NOT BE USED {review_url}');
      const mock = makeMock({
        customers: [{ id: 'd0-1', first_name: 'Christopher2', last_name: 'K', phone: '+19410000090', nearest_location_id: 'bradenton' }],
      });
      db.mockImplementation(mock);

      const result = await ReviewService.startReviewSequence({ customerId: 'd0-1', serviceType: 'Quarterly Pest Control', techName: 'Christopher Adams', startedBy: 'admin-1' });

      expect(result.started).toBe(true);
      expect(mockDraftAskBody).not.toHaveBeenCalled();
      const touch = mock.__state.rows.review_requests[0];
      expect(touch.template_key).toBe('day0_ask');
      expect(touch.custom_body == null).toBe(true);
      const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
      expect(sentBody).toBe(`Hi Christopher2! Christopher with Waves. Mind dropping a quick review? https://portal.test/rate/${touch.token}`);
      expect(sentBody).not.toMatch(/\btoday\b|\btonight\b|\bthis morning\b/i);
      // As sent: scheme stripped at the Twilio boundary, GSM-normalized.
      const seg = countSegments(normalizeGsmPunctuation(stripSmsUrlScheme(sentBody.replace(`https://portal.test/rate/${touch.token}`, 'https://portal.wavespestcontrol.com/l/abcde'))));
      expect(seg).toMatchObject({ encoding: 'GSM_7', segmentCount: 1 });
    });

    test('tech voice on: the Day-0 SMS is drafted in the tech\'s voice, recorded _tech_voice, and the old drafter is not used', async () => {
      mockGates.reviewAskTechVoice = true;
      const body = "It's Christopher, thanks for having me out. A Google review would really help: {review_url}";
      mockDraftTechVoice.mockResolvedValue(body);
      mockDraftAskBody.mockResolvedValue('OLD DRAFTER {review_url}');
      const mock = makeMock({
        customers: [{ id: 'tv-1', first_name: 'Lena', last_name: 'K', phone: '+19410000093', nearest_location_id: 'bradenton' }],
        // A recent completed visit: tech voice drafts about a visit (visit-less cadences use fixed copy).
        service_records: [{ id: 'sr-tv-1', customer_id: 'tv-1', technician_id: 'tech-c', service_type: 'pest control', status: 'completed', service_date: new Date() }],
        technicians: [{ id: 'tech-c', name: 'Christopher Adams' }],
      });
      db.mockImplementation(mock);

      const result = await ReviewService.startReviewSequence({ customerId: 'tv-1', serviceRecordId: 'sr-tv-1', serviceType: 'Quarterly Pest Control', techName: 'Christopher Adams', startedBy: 'admin-1' });

      expect(result.started).toBe(true);
      expect(mockDraftAskBody).not.toHaveBeenCalled();
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      // The writer speaks as the VISIT's technician (first name), resolved from the record.
      expect(mockDraftTechVoice.mock.calls[0][0]).toMatchObject({ sequenceStep: 0, channel: 'sms', techName: 'Christopher', serviceRecordId: 'sr-tv-1' });
      // The pre-push audit: the recovered visit's own service type rides along.
      expect(mockDraftTechVoice.mock.calls[0][0].serviceType).toBe('pest control');
      // #5524 r4: the recovered visit is anchored to the cadence for later touches.
      expect(mock.__state.rows.review_sequences[0].service_record_id).toBe('sr-tv-1');
      const touch = mock.__state.rows.review_requests[0];
      // ...and this touch's own request row carries it, so its send guards see the visit.
      expect(touch.service_record_id).toBe('sr-tv-1');
      expect(touch.template_key).toBe('day0_ask_tech_voice');
      expect(touch.custom_body).toBe(body);
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toBe(body.replace('{review_url}', `https://portal.test/rate/${touch.token}`));
    });

    test('Codex r2: tech voice on, a pre-change plan still naming friendly_ask at step 0 falls back to day0_ask', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-3', first_name: 'Ravi', last_name: 'P', phone: '+19410000095', nearest_location_id: 'venice' }],
        // A recent completed visit: tech voice drafts about a visit (visit-less cadences use fixed copy).
        service_records: [{ id: 'sr-tv-3', customer_id: 'tv-3', technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date() }],
      });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv3', serviceRecordId: 'sr-tv-3', sequenceStep: 0,
      });
      expect(out.ok).toBe(true);
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      const touch = mock.__state.rows.review_requests[0];
      expect(touch.template_key).toBe('day0_ask');
    });

    test('Codex r3: a tech-voice draft that would run past two segments with the long (unshortened) link sends the fixed template', async () => {
      mockGates.reviewAskTechVoice = true;
      // ~250 chars of text: two segments around the 40-char short link, three around the long /rate URL this suite renders.
      const body = `It's Christopher, thanks for waiting on me this morning when you had to get to work. ${'I checked the kitchen and the garage and the lanai and the beds. '.repeat(2)}A Google review would really help: {review_url}`;
      mockDraftTechVoice.mockResolvedValue(body);
      const mock = makeMock({
        customers: [{ id: 'tv-4', first_name: 'Lena', last_name: 'K', phone: '+19410000096', nearest_location_id: 'bradenton' }],
      });
      db.mockImplementation(mock);
      const result = await ReviewService.startReviewSequence({ customerId: 'tv-4', serviceType: 'Quarterly Pest Control', techName: 'Christopher Adams', startedBy: 'admin-1' });
      expect(result.started).toBe(true);
      const sent = mockSendCustomerMessage.mock.calls[0][0].body;
      expect(sent).not.toContain('waiting on me this morning');
      expect(sent).toContain('Mind dropping a quick review?');
      const touch = mock.__state.rows.review_requests[0];
      expect(touch.template_key).toBe('day0_ask');
      expect(touch.custom_body == null).toBe(true);
    });

    test('GitHub r4: an over-long tech-voice draft on a plan step with an unknown template key falls back to friendly_ask', async () => {
      mockGates.reviewAskTechVoice = true;
      const body = `It's Christopher, thanks for waiting on me this morning when you had to get to work. ${'I checked the kitchen and the garage and the lanai and the beds. '.repeat(2)}A Google review would really help: {review_url}`;
      mockDraftTechVoice.mockResolvedValue(body);
      const mock = makeMock({
        customers: [{ id: 'tv-5', first_name: 'Lena', last_name: 'K', phone: '+19410000097', nearest_location_id: 'bradenton' }],
        // A recent completed visit: tech voice drafts about a visit (visit-less cadences use fixed copy).
        service_records: [{ id: 'sr-tv-5', customer_id: 'tv-5', technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date() }],
      });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'admin_custom_key', triggeredBy: 'cadence',
        sequenceId: 'seq-tv5', serviceRecordId: 'sr-tv-5', sequenceStep: 1,
      });
      expect(out.ok).toBe(true);
      const sent = mockSendCustomerMessage.mock.calls[0][0].body;
      expect(sent).not.toContain('waiting on me this morning');
      expect(sent).toContain('Got a sec to share how it went?');
      expect(mock.__state.rows.review_requests[0].template_key).toBe('friendly_ask');
      // #5682 r6: the review page is told this request carried the fixed text, not the draft
      const fixed = mock.__state.rows.review_requests[0];
      expect(mock.__state.rows.review_ask_drafts).toEqual([expect.objectContaining({
        customer_id: 'tv-5', sequence_id: 'seq-tv5', sequence_step: 1, channel: 'sms',
        outcome: 'fallback', reason: 'long_link', evidence: JSON.stringify({ requestId: fixed.id }),
      })]);
    });

    test('#5524 pre-push: on a later touch the anchored visit\'s own service type wins over the sequence\'s cached type', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock(reminderStepFixture('seq-st', { id: 'st-1', first_name: 'Stan', last_name: 'P', phone: '+19410000062', nearest_location_id: 'bradenton' }, {
        service_records: [{ id: 'sr-st', customer_id: 'st-1', technician_id: null, service_type: 'Termite Inspection', service_date: new Date() }],
      }));
      mock.__state.rows.review_sequences[0].service_record_id = 'sr-st'; // anchored on Day 0; cached type is 'pest control'
      db.mockImplementation(mock);
      await ReviewService.processReviewSequences();
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0].serviceType).toBe('Termite Inspection');
    });

    test('#5524 r8: a cadence anchored to a scheduled visit drafts with that visit\'s own service type', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-8', first_name: 'Ravi', last_name: 'P', phone: '+19410000089', nearest_location_id: 'venice' }],
        scheduled_services: [{ id: 'ss-tv-8', customer_id: 'tv-8', service_type: 'Quarterly Pest Control', scheduled_date: new Date(), technician_id: null }],
        // The service record the visit has by now (enrolled before it existed).
        service_records: [{ id: 'sr-tv-8', customer_id: 'tv-8', scheduled_service_id: 'ss-tv-8', service_type: 'Quarterly Pest Control', status: 'completed', service_date: new Date(), created_at: new Date(), technician_id: 'tech-real' }],
        technicians: [{ id: 'tech-real', name: 'Maria Lopez' }],
      });
      db.mockImplementation(mock);
      await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv8', sequenceStep: 1, scheduledServiceId: 'ss-tv-8', serviceType: 'Termite Inspection', // stale cache
      });
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0].serviceType).toBe('Quarterly Pest Control');
      // #5524 r12: the visit's report is read through its record, linked by scheduled_service_id.
      expect(mockDraftTechVoice.mock.calls[0][0].serviceRecordId).toBe('sr-tv-8');
      // #5524 r13: the completed record's technician speaks, not the scheduled row's.
      expect(mockDraftTechVoice.mock.calls[0][0].techName).toBe('Maria');
      // #5524 r15: the request row describes the same visit (rate page, attribution).
      const row = mock.__state.rows.review_requests[0];
      expect(row.service_record_id).toBe('sr-tv-8');
      expect(row.technician_id).toBe('tech-real');
      expect(row.tech_name).toBe('Maria'); // #5524 r17: the resolved name is saved too
    });

    test('#5524 pre-push: a cadence anchored to a record with no technician drafts with no name', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-11', first_name: 'Ravi', last_name: 'P', phone: '+19410000086', nearest_location_id: 'venice' }],
        service_records: [{ id: 'sr-tv-11', customer_id: 'tv-11', scheduled_service_id: 'ss-tv-11', service_type: 'Quarterly Pest Control', status: 'completed', service_date: new Date(), technician_id: null }],
        scheduled_services: [{ id: 'ss-tv-11', customer_id: 'tv-11', service_type: 'Quarterly Pest Control', scheduled_date: new Date(), technician_id: 'tech-sched' }],
        technicians: [{ id: 'tech-sched', name: 'Sched Tech' }],
      });
      db.mockImplementation(mock);
      await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv11', sequenceStep: 1, serviceRecordId: 'sr-tv-11',
      });
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0].techName).toBeNull();
      // #5524 r19: the request row follows the record too (no technician, the record's type).
      const row = mock.__state.rows.review_requests[0];
      expect(row.technician_id == null).toBe(true);
      expect(row.tech_name == null).toBe(true);
      expect(row.service_type).toBe('Quarterly Pest Control');
    });

    test('#5524 pre-push: a linked record with no technician drafts with no name, never the scheduled tech', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-10', first_name: 'Ravi', last_name: 'P', phone: '+19410000087', nearest_location_id: 'venice' }],
        scheduled_services: [{ id: 'ss-tv-10', customer_id: 'tv-10', service_type: 'Quarterly Pest Control', scheduled_date: new Date(), technician_id: 'tech-sched' }],
        service_records: [{ id: 'sr-tv-10', customer_id: 'tv-10', scheduled_service_id: 'ss-tv-10', service_type: 'Quarterly Pest Control', status: 'completed', service_date: new Date(), created_at: new Date(), technician_id: null }],
        technicians: [{ id: 'tech-sched', name: 'Sched Tech' }],
      });
      db.mockImplementation(mock);
      await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv10', sequenceStep: 1, scheduledServiceId: 'ss-tv-10', technicianId: 'tech-sched', techName: 'Sched Tech',
      });
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0].techName).toBeNull();
      const row = mock.__state.rows.review_requests[0];
      expect(row.technician_id == null).toBe(true);
      expect(row.tech_name == null).toBe(true);
    });

    test('#5524 r21: a record-anchored touch saves the resolved tech name, never the sequence cache', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-13', first_name: 'Ravi', last_name: 'P', phone: '+19410000084', nearest_location_id: 'venice' }],
        service_records: [{ id: 'sr-tv-13', customer_id: 'tv-13', service_type: 'Quarterly Pest Control', technician_id: 'tech-real', status: 'completed', service_date: new Date() }],
        technicians: [{ id: 'tech-real', name: 'Maria Lopez' }],
      });
      db.mockImplementation(mock);
      await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv13', sequenceStep: 1, serviceRecordId: 'sr-tv-13', technicianId: 'tech-real', techName: 'Cached Name',
      });
      expect(mock.__state.rows.review_requests[0].tech_name).toBe('Maria');
    });

    test('#5524 r20 P1: the canonical sibling (the record the completion attempt pinned) wins over a newer row', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-12', first_name: 'Ravi', last_name: 'P', phone: '+19410000085', nearest_location_id: 'venice' }],
        scheduled_services: [{ id: 'ss-tv-12', customer_id: 'tv-12', service_type: 'Quarterly Pest Control', scheduled_date: new Date(), technician_id: null }],
        service_records: [
          { id: 'sr-done', customer_id: 'tv-12', scheduled_service_id: 'ss-tv-12', service_type: 'Quarterly Pest Control', technician_id: 'tech-real', status: 'completed', service_date: new Date(), created_at: new Date(Date.now() - 3600000) },
          { id: 'sr-failed', customer_id: 'tv-12', scheduled_service_id: 'ss-tv-12', service_type: 'Termite Inspection', technician_id: 'tech-other', status: 'incomplete', service_date: new Date(), created_at: new Date() },
        ],
        service_completion_attempts: [{ id: 'att-1', service_id: 'ss-tv-12', status: 'succeeded', service_record_id: 'sr-done', updated_at: new Date() }],
        technicians: [{ id: 'tech-real', name: 'Maria Lopez' }, { id: 'tech-other', name: 'Other Tech' }],
      });
      db.mockImplementation(mock);
      await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv12', sequenceStep: 1, scheduledServiceId: 'ss-tv-12',
      });
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0]).toMatchObject({ serviceRecordId: 'sr-done', serviceType: 'Quarterly Pest Control', techName: 'Maria' });
    });

    test('#5524 r9: a visit whose service type cannot be read is not drafted (a stale cached type is never trusted)', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-9', first_name: 'Ravi', last_name: 'P', phone: '+19410000088', nearest_location_id: 'venice' }],
        scheduled_services: [], // the anchored visit row is gone / unreadable
      });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv9', sequenceStep: 1, scheduledServiceId: 'ss-missing', serviceType: 'Termite Inspection',
      });
      expect(out.ok).toBe(true);
      expect(mockDraftTechVoice).not.toHaveBeenCalled();
      expect(mock.__state.rows.review_requests[0].template_key).toBe('friendly_ask');
    });

    test('#5524 r5: a cadence with no visit of its own never calls the writer (fixed copy), even when the customer has recent visits', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-6', first_name: 'Ravi', last_name: 'P', phone: '+19410000091', nearest_location_id: 'venice' }],
        service_records: [
          { id: 'sr-old', customer_id: 'tv-6', technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date(Date.now() - 90 * 86400000) },
          // Recent, but not a completed visit: never the subject.
          { id: 'sr-incomplete', customer_id: 'tv-6', technician_id: null, service_type: 'pest control', status: 'completed', structured_notes: JSON.stringify({ visitOutcome: 'customer_declined' }), service_date: new Date() },
          { id: 'sr-sched', customer_id: 'tv-6', technician_id: null, service_type: 'pest control', status: 'scheduled', service_date: new Date() },
        ],
      });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv6', sequenceStep: 1,
      });
      expect(out.ok).toBe(true);
      expect(mockDraftTechVoice).not.toHaveBeenCalled();
      expect(mock.__state.rows.review_requests[0].template_key).toBe('friendly_ask');
    });

    test('#5524 r7: if the long-link fallback cannot be stamped, nothing is sent and the step retries', async () => {
      mockGates.reviewAskTechVoice = true;
      const body = `It's Christopher, thanks for waiting on me this morning when you had to get to work. ${'I checked the kitchen and the garage and the lanai and the beds. '.repeat(2)}A Google review would really help: {review_url}`;
      mockDraftTechVoice.mockResolvedValue(body);
      const mock = makeMock({
        customers: [{ id: 'tv-7', first_name: 'Lena', last_name: 'K', phone: '+19410000090', nearest_location_id: 'bradenton' }],
        service_records: [{ id: 'sr-tv-7', customer_id: 'tv-7', technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date() }],
      });
      // Only the fallback stamp (template_key + custom_body cleared) fails.
      db.mockImplementation((table) => {
        const q = mock(table);
        if (table === 'review_requests') {
          const update = q.update.bind(q);
          q.update = (patch) => (patch && 'custom_body' in patch && patch.custom_body === null && patch.template_key
            ? Promise.reject(new Error('db blip')) : update(patch));
        }
        return q;
      });
      const out = await ReviewService.sendOutreachTouch({
        customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'cadence',
        sequenceId: 'seq-tv7', sequenceStep: 1, serviceRecordId: 'sr-tv-7',
        manageRetryVia: 'sequence', // as the sequence runner calls it
      });
      expect(out).toMatchObject({ ok: false, code: 'FALLBACK_STAMP_FAILED' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      // Pre-push audit: the sequence runner keeps the retry; the row never goes back
      // to processScheduled (pending + scheduled_for), which would resend the stale draft.
      const row = mock.__state.rows.review_requests[0];
      expect(['failed', 'deferred']).toContain(row.status);
      expect(row.status).not.toBe('pending');
      expect(row.scheduled_for == null).toBe(true);
    });

    test('tech voice on but no verified draft: the fixed Day-0 template sends', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'tv-2', first_name: 'Ravi', last_name: 'P', phone: '+19410000094', nearest_location_id: 'venice' }],
        // A recent completed visit: tech voice drafts about a visit (visit-less cadences use fixed copy).
        service_records: [{ id: 'sr-tv-2', customer_id: 'tv-2', technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date() }],
      });
      db.mockImplementation(mock);

      const result = await ReviewService.startReviewSequence({ customerId: 'tv-2', serviceRecordId: 'sr-tv-2', serviceType: 'pest control', techName: 'Adam B', startedBy: 'admin-1' });

      expect(result.started).toBe(true);
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      const touch = mock.__state.rows.review_requests[0];
      expect(touch.template_key).toBe('day0_ask');
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('Mind dropping a quick review?');
    });

    test('no technician on the record → the company signs, never "Your tech with Waves"', async () => {
      const mock = makeMock({
        customers: [{ id: 'd0-2', first_name: 'Mae', last_name: 'R', phone: '+19410000091', nearest_location_id: 'venice' }],
      });
      db.mockImplementation(mock);

      const result = await ReviewService.startReviewSequence({ customerId: 'd0-2', serviceType: 'pest control', startedBy: 'admin-1' });

      expect(result.started).toBe(true);
      const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
      expect(sentBody).toContain("Hi Mae! It's Waves. Mind dropping a quick review?");
      expect(sentBody).not.toContain('Your tech');
    });

    test('a plan persisted before the change (friendly_ask at step 0) gets the controlled body too', async () => {
      mockDraftAskBody.mockResolvedValue('SHOULD NOT BE USED {review_url}');
      const mock = makeMock({
        customers: [{ id: 'd0-3', first_name: 'Robin', last_name: 'T', phone: '+19410000092', nearest_location_id: 'bradenton' }],
        review_sequences: [{
          id: 'seq-d03', customer_id: 'd0-3', status: 'active', current_step: 0, touches_sent: 0, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
      expect(mockDraftAskBody).not.toHaveBeenCalled();
      const touch = mock.__state.rows.review_requests[0];
      expect(touch.template_key).toBe('day0_ask');
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('Hi Robin! Adam with Waves.');
    });

    test('a Day-0 draft persisted by an earlier deferred attempt is NOT reused — the controlled body sends', async () => {
      // Prod case 2026-08-25: drafted "Thanks for having us out today" at 8 PM,
      // held by quiet hours, sent verbatim at 8 AM the next day.
      const staleDraft = 'Thanks for having us out today, Robin! Mind leaving a review? {review_url}';
      const mock = makeMock({
        customers: [{ id: 'd0-4', first_name: 'Robin', last_name: 'T', phone: '+19410000093', nearest_location_id: 'bradenton' }],
        review_sequences: [{
          id: 'seq-d04', customer_id: 'd0-4', status: 'active', current_step: 0, touches_sent: 0, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
          started_at: new Date(Date.now() - 12 * 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
        review_requests: [{ id: 'rr-d04', sequence_id: 'seq-d04', sequence_step: 0, customer_id: 'd0-4', channel: 'sms', template_key: 'friendly_ask_personalized', custom_body: staleDraft, status: 'deferred', created_at: new Date(Date.now() - 12 * 3600000) }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
      const retry = mock.__state.rows.review_requests.find((r) => r.id !== 'rr-d04');
      expect(retry.custom_body == null).toBe(true);
      expect(retry.template_key).toBe('day0_ask');
      const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
      expect(sentBody).not.toContain('today');
      expect(sentBody).toContain('Hi Robin! Adam with Waves.');
    });

    test('the multi-treatment first-visit ask keeps its own template', async () => {
      const mock = makeMock({
        customers: [{ id: 'd0-5', first_name: 'Ken', last_name: 'T', phone: '+19410000094', nearest_location_id: 'venice' }],
        review_sequences: [{
          id: 'seq-d05', customer_id: 'd0-5', status: 'active', current_step: 0, touches_sent: 0, tech_name: 'Adam',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'first_treatment_ask' }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
      expect(mock.__state.rows.review_requests[0].template_key).toBe('first_treatment_ask');
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('First visit done');
    });

    test('yearly_ask keeps its anniversary template and never invokes the AI drafter (owner ruling 2026-12-01)', async () => {
      mockGates.reviewAskPersonalized = true;
      mockGates.reviewAskTechVoice = false;
      mockDraftAskBody.mockResolvedValue('SHOULD NOT BE USED {review_url}');
      const mock = makeMock({
        customers: [{ id: 'yr-1', first_name: 'Sam', last_name: 'R', phone: '+19410000099', nearest_location_id: 'venice' }],
        review_sequences: [{
          id: 'seq-yr1', customer_id: 'yr-1', status: 'active', current_step: 0, touches_sent: 0, started_by: 'yearly',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'yearly_ask', notAfter: new Date(Date.now() + 86400000).toISOString() }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);
      const prevYearly = mockGates.reviewYearlyAsk;
      mockGates.reviewYearlyAsk = true;
      try {
        const out = await ReviewService.processReviewSequences();
        expect(out.sent).toBe(1);
        expect(mockDraftAskBody).not.toHaveBeenCalled();
        expect(mockDraftTechVoice).not.toHaveBeenCalled();
        expect(mock.__state.rows.review_requests[0].template_key).toBe('yearly_ask');
        const body = mockSendCustomerMessage.mock.calls[0][0].body;
        expect(body).toContain("Hi Sam! Another year with Waves - thanks for sticking with us! Mind sharing how we've done?");
        expect(body).not.toMatch(/google review/i);
      } finally {
        mockGates.reviewYearlyAsk = prevYearly;
      }
    });

    test('a quiet-hours retry through sendSMS signs the Day-0 ask the same way: first name with Waves, else the company (codex #4139 r1)', async () => {
      const mock = makeMock({
        customers: [
          { id: 'd0-6', first_name: 'Lee', last_name: 'P', phone: '+19410000095', nearest_location_id: 'venice' },
          { id: 'd0-7', first_name: 'Kim', last_name: 'P', phone: '+19410000096', nearest_location_id: 'venice' },
        ],
        review_requests: [
          { id: 'rr-d06', customer_id: 'd0-6', channel: 'sms', status: 'pending', template_key: 'day0_ask', tech_name: 'Christopher Longname', token: 'tok-d06', location_id: 'venice' },
          { id: 'rr-d07', customer_id: 'd0-7', channel: 'sms', status: 'pending', template_key: 'day0_ask', tech_name: null, token: 'tok-d07', location_id: 'venice' },
        ],
      });
      db.mockImplementation(mock);

      await ReviewService.sendSMS('rr-d06');
      await ReviewService.sendSMS('rr-d07');

      const bodies = mockSendCustomerMessage.mock.calls.map((c) => c[0].body);
      expect(bodies[0]).toContain('Hi Lee! Christopher with Waves.');
      expect(bodies[0]).not.toContain('Longname');
      expect(bodies[1]).toContain("Hi Kim! It's Waves.");
      expect(bodies[1]).not.toContain('Our team');
    });

    // codex #4338 P1, round 2: sendSMS's catch only handled a thrown pre-handoff
    // failure (network down, safe to retry). sendCustomerMessage can ALSO throw
    // AFTER the provider handoff (audit-persistence failure), attaching
    // err.providerOutcome — the old catch retried blind either way, risking a
    // duplicate text for an accepted-but-unaudited send, or for an uncertain one.
    test('sendSMS on a RETURNED accepted result whose sent stamp throws stays fenced, never re-dued (codex #4338 P1, round 4)', async () => {
      const due = new Date(Date.now() - 60000);
      const mock = makeMock({
        customers: [{ id: 'th-5', first_name: 'Ada', last_name: 'Q', phone: '+19410000105', nearest_location_id: 'venice' }],
        review_requests: [
          { id: 'rr-th5', customer_id: 'th-5', channel: 'sms', status: 'pending', template_key: 'resolution_check', token: 'tok-th5', location_id: 'venice', scheduled_for: due },
        ],
      }, {
        onUpdate: (table, patch) => {
          if (table === 'review_requests' && patch.status === 'sent') throw new Error('pg blip on sent stamp');
        },
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-th5', auditLogId: 'audit-th5' });

      // In this slice an ASK template's durable evidence is its sms_log reservation
      // (kept when the stamp fails); the pre-send fence covers no-link check-ins.
      const out = await ReviewService.sendSMS('rr-th5');

      expect(out).toEqual({ sent: true, unrecorded: true });
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending');
      // Never the generic 5-minute retry: the pre-send fence holds.
      expect(row.scheduled_for.getTime()).toBeGreaterThan(Date.now() + 71 * 3600000);
    });

    test('sendSMS on a thrown ACCEPTED post-handoff error marks the row sent, never retries', async () => {
      const mock = makeMock({
        customers: [{ id: 'th-1', first_name: 'Rae', last_name: 'Q', phone: '+19410000097', nearest_location_id: 'venice' }],
        review_requests: [
          { id: 'rr-th1', customer_id: 'th-1', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 'tok-th1', location_id: 'venice' },
        ],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockImplementationOnce(() => {
        throw Object.assign(new Error('audit write failed'), {
          providerOutcome: { sent: true, deliveryOutcome: 'accepted', auditLogId: 'audit-th1' },
        });
      });

      await ReviewService.sendSMS('rr-th1');

      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('sent');
      expect(row.sms_sent_at).toBeTruthy();
      expect(row.scheduled_for == null).toBe(true); // never queued for a retry that would duplicate the text (fence restored)
    });

    test('sendSMS on a thrown UNCERTAIN post-handoff error holds the row, never retries', async () => {
      const mock = makeMock({
        customers: [{ id: 'th-2', first_name: 'Sam', last_name: 'Q', phone: '+19410000098', nearest_location_id: 'venice' }],
        review_requests: [
          { id: 'rr-th2', customer_id: 'th-2', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 'tok-th2', location_id: 'venice' },
        ],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockImplementationOnce(() => {
        throw Object.assign(new Error('audit write failed'), {
          providerOutcome: { sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE' },
        });
      });

      const out = await ReviewService.sendSMS('rr-th2');

      // day0_ask is an ASK template — sendSMS opened a reservation before the
      // handoff, and the throw's providerOutcome is normalized back into the
      // normal result flow (the inner try/catch around sendCustomerMessage),
      // which routes an uncertain outcome with a live reservation through the
      // SAME reservation-retaining hold a non-thrown uncertain result uses:
      // status stays 'pending' with scheduled_for pushed out the full ask
      // spacing, never 'deferred' — that park is reserved for non-ask
      // templates, which never hold a reservation to retain (codex #4338 P1,
      // reconciled against #4331's reservation feature).
      expect(out).toMatchObject({ deferred: 'provider_uncertain' });
      expect(new Date(out.nextAllowedAt).getTime()).toBeGreaterThanOrEqual(Date.now() + 72 * 3600000 - 1000);
      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending'); // held via the reservation, not parked as 'deferred'
      expect(row.scheduled_for).toEqual(out.nextAllowedAt); // never queued for a blind 5-min retry that could duplicate the text
      const reservation = mock.__state.rows.sms_log[0];
      expect(reservation.status).toBe('sending');
      expect(JSON.parse(reservation.metadata).review_ask_reservation).toBe(true);
    });

    // codex #4338 P1, round 3: a RETURNED uncertain result whose own
    // deferred-status DB write then fails used to let that write's exception
    // reach the generic 5-minute retry queue — the known ambiguous outcome
    // was lost the moment the bookkeeping call itself failed.
    test('sendSMS on a RETURNED uncertain result whose deferred-status write fails still never queues a retry', async () => {
      const mock = makeMock({
        customers: [{ id: 'th-4', first_name: 'Uri', last_name: 'Q', phone: '+19410000100', nearest_location_id: 'venice' }],
        // resolution_check is a NON-ask (no-link) template — no reservation
        // is opened for it, so this exercises the #4338 r3 guard's own
        // try/catch-wrapped deferred-status write, not the ask-template
        // reservation hold (which never writes status:'deferred' at all —
        // see the sibling "thrown UNCERTAIN post-handoff" test above).
        review_requests: [
          { id: 'rr-th4', customer_id: 'th-4', channel: 'sms', status: 'pending', template_key: 'resolution_check', token: 'tok-th4', location_id: 'venice' },
        ],
      }, {
        onUpdate: (table, patch) => {
          if (table === 'review_requests' && patch.status === 'deferred') throw new Error('pg blip on deferred-status write');
        },
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockResolvedValueOnce({
        sent: false, blocked: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE', auditLogId: 'audit-th4',
      });

      await ReviewService.sendSMS('rr-th4');

      const row = mock.__state.rows.review_requests[0];
      // The write failed, so status could not flip to 'deferred' — but the
      // row must never become DUE: the non-ask pre-send fence (pre-push
      // codex P1 on #4331) already pushed scheduled_for past the spacing
      // window before the provider call, so processScheduled (which picks
      // scheduled_for <= now) keeps this row out of an automatic resend.
      expect(row.status).toBe('pending');
      expect(row.scheduled_for.getTime()).toBeGreaterThan(Date.now() + 71 * 3600000);
    });

    test('sendSMS on an ordinary pre-handoff throw (no providerOutcome) still retries exactly as before', async () => {
      const mock = makeMock({
        customers: [{ id: 'th-3', first_name: 'Tia', last_name: 'Q', phone: '+19410000099', nearest_location_id: 'venice' }],
        review_requests: [
          { id: 'rr-th3', customer_id: 'th-3', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 'tok-th3', location_id: 'venice' },
        ],
      });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockImplementationOnce(() => { throw new Error('network down'); });

      await ReviewService.sendSMS('rr-th3');

      const row = mock.__state.rows.review_requests[0];
      expect(row.status).toBe('pending'); // unchanged
      expect(row.scheduled_for).toBeTruthy(); // queued for the cron's 5-minute retry
    });

    test('a record-scoped enrollment signs with the linked visit\'s technician, never a newer visit\'s (codex #4139 r2)', async () => {
      const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
      const mock = makeMock({
        customers: [{ id: 'd0-9', first_name: 'Ivy', last_name: 'P', phone: '+19410000098', nearest_location_id: 'venice' }],
        service_records: [{ id: 'sr-d09', customer_id: 'd0-9', scheduled_service_id: 'ss-d09-old' }],
        // tech_name rides the visit rows (the mock's leftJoin is a no-op).
        scheduled_services: [
          { id: 'ss-d09-old', customer_id: 'd0-9', status: 'completed', scheduled_date: d(30), service_type: 'pest control', technician_id: 'tech-a', tech_name: 'Older Tech' },
          { id: 'ss-d09-new', customer_id: 'd0-9', status: 'completed', scheduled_date: d(1), service_type: 'pest control', technician_id: 'tech-b', tech_name: 'Newer Tech' },
        ],
        technicians: [{ id: 'tech-a', name: 'Older Tech' }, { id: 'tech-b', name: 'Newer Tech' }],
      });
      db.mockImplementation(mock);

      const result = await ReviewService.startReviewSequence({ customerId: 'd0-9', serviceRecordId: 'sr-d09', startedBy: 'invoice' });

      expect(result.started).toBe(true);
      expect(mock.__state.rows.review_sequences[0].tech_name).toBe('Older Tech');
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('Hi Ivy! Older with Waves.');
    });

    test('a cadence touch signs with the record\'s technician even when the sequence cached another name (codex #4139 r3)', async () => {
      const mock = makeMock({
        customers: [{ id: 'd0-10', first_name: 'Uma', last_name: 'P', phone: '+19410000099', nearest_location_id: 'venice' }],
        service_records: [{ id: 'sr-d10', customer_id: 'd0-10', technician_id: 'tech-a', service_type: 'pest control', service_date: '2026-09-01' }],
        technicians: [{ id: 'tech-a', name: 'Older Tech' }, { id: 'tech-b', name: 'Newer Tech' }],
        review_sequences: [{
          id: 'seq-d10', customer_id: 'd0-10', status: 'active', current_step: 0, touches_sent: 0,
          // Enrolled before the deployment: the cache holds a newer visit's tech.
          tech_name: 'Newer Tech', service_record_id: 'sr-d10',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);

      const out = await ReviewService.processReviewSequences();

      expect(out.sent).toBe(1);
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('Hi Uma! Older with Waves.');
    });

    test('Codex r4: tech voice drafts AS the record\'s technician, never the name cached on the sequence', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'd0-11', first_name: 'Uma', last_name: 'P', phone: '+19410000098', nearest_location_id: 'venice' }],
        service_records: [{ id: 'sr-d11', customer_id: 'd0-11', technician_id: 'tech-a', service_type: 'pest control', service_date: '2026-09-01' }],
        technicians: [{ id: 'tech-a', name: 'Older Tech' }, { id: 'tech-b', name: 'Newer Tech' }],
        review_sequences: [{
          id: 'seq-d11', customer_id: 'd0-11', status: 'active', current_step: 0, touches_sent: 0,
          tech_name: 'Newer Tech', service_record_id: 'sr-d11',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);

      await ReviewService.processReviewSequences();

      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0].techName).toBe('Older');
    });

    test('GitHub r5: a record technician whose name will not resolve drafts with NO name, never the cached one', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'd0-12', first_name: 'Uma', last_name: 'P', phone: '+19410000097', nearest_location_id: 'venice' }],
        service_records: [{ id: 'sr-d12', customer_id: 'd0-12', technician_id: 'tech-gone', service_type: 'pest control', service_date: '2026-09-01' }],
        technicians: [{ id: 'tech-b', name: 'Newer Tech' }],
        review_sequences: [{
          id: 'seq-d12', customer_id: 'd0-12', status: 'active', current_step: 0, touches_sent: 0,
          tech_name: 'Newer Tech', service_record_id: 'sr-d12',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);
      await ReviewService.processReviewSequences();
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0].techName).toBeNull();
    });

    test('#5524 r1: a record-scoped cadence whose visit has no technician drafts with no name, never the cached one', async () => {
      mockGates.reviewAskTechVoice = true;
      const mock = makeMock({
        customers: [{ id: 'd0-13', first_name: 'Uma', last_name: 'P', phone: '+19410000096', nearest_location_id: 'venice' }],
        service_records: [{ id: 'sr-d13', customer_id: 'd0-13', technician_id: null, service_type: 'pest control', service_date: '2026-09-01' }],
        technicians: [{ id: 'tech-b', name: 'Newer Tech' }],
        review_sequences: [{
          id: 'seq-d13', customer_id: 'd0-13', status: 'active', current_step: 0, touches_sent: 0,
          tech_name: 'Newer Tech', service_record_id: 'sr-d13',
          plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
          started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000),
        }],
      });
      db.mockImplementation(mock);
      await ReviewService.processReviewSequences();
      expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
      expect(mockDraftTechVoice.mock.calls[0][0].techName).toBeNull();
    });

    test('a drawer send with no techName resolves the technician from the latest completed visit (codex #4139 r1)', async () => {
      const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
      const mock = makeMock({
        customers: [{ id: 'd0-8', first_name: 'Ora', last_name: 'P', phone: '+19410000097', nearest_location_id: 'venice' }],
        // The mock's leftJoin is a no-op, so the technician's name rides the
        // visit row under the joined alias.
        scheduled_services: [{ id: 'ss-d08', customer_id: 'd0-8', status: 'completed', scheduled_date: d(1), service_type: 'pest control', technician_id: 'tech-9', tech_name: 'Christopher Longname' }],
        technicians: [{ id: 'tech-9', name: 'Christopher Longname' }],
      });
      db.mockImplementation(mock);

      const result = await ReviewService.sendGatedAsk({ customerId: 'd0-8', channel: 'sms', templateId: 'day0_ask', triggeredBy: 'admin' });

      expect(result.outcome).toBe('sent');
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('Hi Ora! Christopher with Waves.');
    });
  });

  test('a one-off send (no sequence) NEVER drafts — the operator template is exactly what sends', async () => {
    mockDraftAskBody.mockResolvedValue('SHOULD NOT BE USED {review_url}');
    const mock = makeMock({
      customers: [{ id: 'oo-1', first_name: 'Ben', last_name: 'Z', phone: '+19410000060', nearest_location_id: 'bradenton' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'sms',
      templateId: 'friendly_ask',
      triggeredBy: 'admin',
    });

    expect(out.ok).toBe(true);
    expect(mockDraftAskBody).not.toHaveBeenCalled();
    const touch = mock.__state.rows.review_requests[0];
    expect(touch.custom_body == null).toBe(true);
    expect(touch.template_key).toBe('friendly_ask');
  });

  test('#5524 r10: a draft saved before the neutral-copy rules is dropped on retry, never resent', async () => {
    const staleDraft = 'Hi Stan, hope the ants stayed gone. If we earned it: {review_url}. Anything off, just reply here.';
    const mock = makeMock(reminderStepFixture('seq-st2', { id: 'st2-1', first_name: 'Stan', last_name: 'P', phone: '+19410000063', nearest_location_id: 'bradenton' }, {
      review_requests: [{ id: 'rr-st2', sequence_id: 'seq-st2', sequence_step: 1, customer_id: 'st2-1', channel: 'sms', custom_body: staleDraft, template_key: 'soft_reminder_personalized', status: 'deferred', created_at: new Date(Date.now() - 1800000) }],
    }));
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).not.toMatch(/earned it|just reply/i);
  });

  test('a retried reminder step reuses the previously persisted draft instead of re-drafting', async () => {
    const priorDraft = 'Hi Stan, hope the ants stayed gone. Drop a quick review: {review_url}';
    const mock = makeMock(reminderStepFixture('seq-rt', { id: 'rt-1', first_name: 'Stan', last_name: 'P', phone: '+19410000061', nearest_location_id: 'bradenton' }, {
      // A prior attempt already drafted + persisted for this step (send deferred).
      review_requests: [{ id: 'rr-rt', sequence_id: 'seq-rt', sequence_step: 1, customer_id: 'rt-1', channel: 'sms', custom_body: priorDraft, status: 'deferred', created_at: new Date(Date.now() - 1800000) }],
    }));
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(out.sent).toBe(1);
    expect(mockDraftAskBody).not.toHaveBeenCalled();
    const retry = mock.__state.rows.review_requests.find((r) => r.sequence_step === 1 && r.id !== 'rr-rt');
    expect(retry.custom_body).toBe(priorDraft);
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).toContain('hope the ants stayed gone');
  });

  test('tech voice on: a persisted draft is reused the same ET day, but a retry on a later day drafts afresh (it may say "today")', async () => {
    mockGates.reviewAskTechVoice = true;
    const priorDraft = "It's Adam, thanks for waiting on me this morning. A Google review would really help: {review_url}";
    const fresh = "It's Adam, thanks again for Tuesday. A Google review would really help: {review_url}";
    mockDraftTechVoice.mockResolvedValue(fresh);
    const fixture = (id, createdAt, templateKey = 'soft_reminder_tech_voice') => makeMock(reminderStepFixture(`seq-${id}`, { id, first_name: 'Stan', last_name: 'P', phone: '+19410000061', nearest_location_id: 'bradenton' }, {
      // A real row records the visit it was drafted about.
      review_requests: [{ id: `rr-${id}`, sequence_id: `seq-${id}`, sequence_step: 1, customer_id: id, channel: 'sms', custom_body: priorDraft, status: 'deferred', created_at: createdAt, template_key: templateKey, service_type: 'pest control', technician_id: null, service_record_id: `sr-${id}`, service_date: new Date() }],
      service_records: [{ id: `sr-${id}`, customer_id: id, technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date() }],
      review_sequences: [{
        id: `seq-${id}`, customer_id: id, status: 'active', current_step: 1, touches_sent: 1, service_type: 'pest control', tech_name: 'Adam', service_record_id: `sr-${id}`,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(Date.now() - 4 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
    }));

    let mock = fixture('tvd-1', new Date(Date.now() - 2 * 86400000));
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('thanks again for Tuesday');

    mockDraftTechVoice.mockClear();
    mockSendCustomerMessage.mockClear();
    mock = fixture('tvd-2', new Date());
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    expect(mockDraftTechVoice).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('waiting on me this morning');

    // #5524 r22: same day, but the anchored visit date changed since: never reused.
    mockSendCustomerMessage.mockClear();
    mockDraftTechVoice.mockClear();
    mock = fixture('tvd-5', new Date());
    mock.__state.rows.review_requests.find((r) => r.id === 'rr-tvd-5').service_date = new Date(Date.now() - 3 * 86400000);
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);

    // #5524 r20: same day, but the visit's technician changed since: never reused.
    mockSendCustomerMessage.mockClear();
    mockDraftTechVoice.mockClear();
    mock = fixture('tvd-4', new Date());
    mock.__state.rows.review_requests.find((r) => r.id === 'rr-tvd-4').technician_id = 'tech-someone-else';
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('thanks again for Tuesday');

    // Same day, but persisted by the older drafter before the switch: never
    // reused, since it skipped the fact check.
    mockSendCustomerMessage.mockClear();
    mockDraftTechVoice.mockClear();
    mock = fixture('tvd-3', new Date(), 'soft_reminder_personalized');
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('thanks again for Tuesday');
  });

  test('#6423 r1: a same-day AI Day-0 draft saved by the old writer is not reused', async () => {
    mockGates.reviewAskTechVoice = true;
    const aiDraft = "Haley, I noted a moderate level of cockroach activity. A Google review would really help: {review_url}";
    const fixed = "Hi Stan, it's Adam from Waves. Thanks for having us out today. A Google review would really help: {review_url}";
    mockDraftTechVoice.mockResolvedValue(fixed);
    const id = 'fx0-1';
    const mock = makeMock({
      customers: [{ id, first_name: 'Stan', last_name: 'P', phone: '+19410000061', nearest_location_id: 'bradenton' }],
      service_records: [{ id: `sr-${id}`, customer_id: id, technician_id: null, service_type: 'pest control', status: 'completed', service_date: new Date() }],
      review_sequences: [{
        id: `seq-${id}`, customer_id: id, status: 'active', current_step: 0, touches_sent: 0, service_type: 'pest control', tech_name: 'Adam', service_record_id: `sr-${id}`,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder' }]),
        started_at: new Date(), next_run_at: new Date(Date.now() - 60000),
      }],
      // A deferred same-day attempt persisted an AI draft before the gate flipped.
      review_requests: [{ id: `rr-${id}`, sequence_id: `seq-${id}`, sequence_step: 0, customer_id: id, channel: 'sms', custom_body: aiDraft, status: 'deferred', created_at: new Date(), template_key: 'day0_ask_tech_voice', service_type: 'pest control', technician_id: null, service_record_id: `sr-${id}`, service_date: new Date() }],
    });
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).toContain("it's Adam from Waves. Thanks for having us out today.");
    expect(sentBody).not.toContain('cockroach');
  });

  test('Fable P2: with tech voice OFF, a deferred tech-voice draft is never reused (it may say "today")', async () => {
    const priorDraft = "It's Adam, thanks for waiting on me this morning. A Google review would really help: {review_url}";
    const mock = makeMock(reminderStepFixture('seq-tvo', { id: 'tvo-1', first_name: 'Stan', last_name: 'P', phone: '+19410000061', nearest_location_id: 'bradenton' }, {
      review_requests: [{ id: 'rr-tvo', sequence_id: 'seq-tvo', sequence_step: 1, customer_id: 'tvo-1', channel: 'sms', custom_body: priorDraft, status: 'deferred', created_at: new Date(), template_key: 'soft_reminder_tech_voice' }],
    }));
    db.mockImplementation(mock);
    expect((await ReviewService.processReviewSequences()).sent).toBe(1);
    expect(mockSendCustomerMessage.mock.calls[0][0].body).not.toContain('waiting on me this morning');
  });

  test('a retry does NOT reuse a persisted draft when the recipient is no longer the account holder', async () => {
    const priorDraft = 'Hi Stan, hope the ants stayed gone. If we earned it: {review_url}. Anything off, just reply here.';
    const mock = makeMock(reminderStepFixture('seq-rc', {
      // SMS now routes to a service contact whose phone differs from the
      // account holder's — the account-holder draft must NOT follow them.
      id: 'rc-1', first_name: 'Stan', last_name: 'P', phone: '+19410000061', service_contact_phone: '+19419999999', nearest_location_id: 'bradenton',
    }, {
      review_requests: [{ id: 'rr-rc', sequence_id: 'seq-rc', sequence_step: 1, customer_id: 'rc-1', channel: 'sms', custom_body: priorDraft, status: 'deferred', created_at: new Date(Date.now() - 1800000) }],
    }));
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(out.sent).toBe(1);
    expect(mockDraftAskBody).not.toHaveBeenCalled();
    const retry = mock.__state.rows.review_requests.find((r) => r.sequence_step === 1 && r.id !== 'rr-rc');
    expect(retry.custom_body == null).toBe(true);
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).not.toContain('hope the ants stayed gone');
    expect(sentBody).toContain('Quick nudge from Waves'); // soft_reminder template
  });

  test('a scheduled-but-never-sent review-looking SMS does not trigger the manual-ask standdown', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'ma-3', first_name: 'Joy', last_name: 'H', phone: '+19410000049', nearest_location_id: 'bradenton' }],
      sms_log: [{ id: 'sms-3', customer_id: 'ma-3', direction: 'outbound', status: 'scheduled', message_body: 'review us: https://g.page/r/waves/review', created_at: new Date(Date.now() - 86400000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ma-3', completedAt: new Date() });

    expect(result.started).toBe(true);
  });

  test('a manual ask sent AFTER enrollment stops the cadence at the next touch (manual_ask_recent)', async () => {
    const startedAt = new Date(Date.now() - 3 * 86400000);
    const mock = makeMock({
      customers: [{ id: 'ma-4', first_name: 'Ana', last_name: 'K', phone: '+19410000050', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seq-ma', customer_id: 'ma-4', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true }]),
        started_at: startedAt, next_run_at: new Date(Date.now() - 60000),
      }],
      // Owner hand-sent an ask a day after enrollment — no correlated
      // review_requests send within ±10 min.
      sms_log: [{ id: 'sms-4', customer_id: 'ma-4', direction: 'outbound', status: 'sent', message_body: 'Hey Ana, would love a Google review: https://g.page/r/waves/review', created_at: new Date(startedAt.getTime() + 86400000) }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('manual_ask_recent');
  });

  test('a reservation opened just before enrollment but confirmed sent afterward still retires the cadence (codex review-request.js:1476 P1)', async () => {
    const startedAt = new Date(Date.now() - 3 * 86400000);
    // Communications opened the reservation moments before post-service
    // enrollment ran — includeReservations: false missed it there because
    // it was still 'sending'. The provider then confirmed delivery a
    // moment AFTER the sequence started; the reservation's created_at
    // still predates started_at (the placeholder is opened before the
    // send), but its confirmation (updated_at) does not.
    const reservedAt = new Date(startedAt.getTime() - 30000);
    const confirmedAt = new Date(startedAt.getTime() + 45000);
    const mock = makeMock({
      customers: [{ id: 'ma-5', first_name: 'Reserved', last_name: 'K', phone: '+19410000051', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seq-ma-reserve', customer_id: 'ma-5', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true }]),
        started_at: startedAt, next_run_at: new Date(Date.now() - 60000),
      }],
      sms_log: [{
        id: 'sms-5', customer_id: 'ma-5', direction: 'outbound', status: 'sent',
        message_body: 'https://wavespest.co/l/abc123', metadata: { review_ask_reservation: true },
        created_at: reservedAt, updated_at: confirmedAt,
      }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('manual_ask_recent');
  });

  test('a booked follow-up child via followup_source_service_id drives the multi-treatment plans (canonical CTA linkage)', async () => {
    mockGates.reviewSequences = true;
    const future = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'fs-1', first_name: 'Max', last_name: 'V', phone: '+19410000051', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-fs1', customer_id: 'fs-1', scheduled_service_id: 'ss-src' }],
      scheduled_services: [
        { id: 'ss-src', customer_id: 'fs-1', status: 'completed', scheduled_date: '2026-08-01' },
        { id: 'ss-inc', customer_id: 'fs-1', followup_source_service_id: 'ss-src', status: 'confirmed', scheduled_date: future },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'fs-1', serviceRecordId: 'sr-fs1', completedAt: new Date() });

    expect(result.started).toBe(true);
    const plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');
  });

  test('an email-resolved first-treatment ask keeps its cap-exempt provenance (first_treatment_ask_email)', async () => {
    const mock = makeMock({
      customers: [{ id: 'fe-1', first_name: 'Lea', last_name: 'B', phone: '+19410000052', email: 'x@y.com', nearest_location_id: 'bradenton' }],
      notification_prefs: [{ customer_id: 'fe-1', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'email' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'sms', templateId: 'first_treatment_ask',
      sequenceId: 'seq-fe', sequenceStep: 0, manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(true);
    expect(out.channel).toBe('email');
    expect(mock.__state.rows.review_requests[0].template_key).toBe('first_treatment_ask_email');
  });

  test('a cadence stops with reason "clicked" once a touch was redirected to Google (direct-link engagement)', async () => {
    const mock = makeMock({
      customers: [{ id: 'cl-1', first_name: 'Ivy', last_name: 'W', phone: '+19410000034', nearest_location_id: 'bradenton' }],
      review_sequences: [{
        id: 'seq-cl', customer_id: 'cl-1', status: 'active', current_step: 1, touches_sent: 1,
        plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true }]),
        started_at: new Date(Date.now() - 3 * 86400000), next_run_at: new Date(Date.now() - 60000),
      }],
      review_requests: [{ id: 'rr-cl', sequence_id: 'seq-cl', customer_id: 'cl-1', channel: 'sms', sms_sent_at: new Date(Date.now() - 3 * 86400000), redirected_at: new Date(Date.now() - 2 * 86400000), redirected_to_google: true }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('clicked');
  });
});

describe('codex #3235 r6 — series correlation + personalization gating', () => {
  test('another series\' first-treatment ask still counts: cross-series final enrollment inside 30d is cooldown-blocked', async () => {
    mockGates.reviewSequences = true;
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
    const recent = new Date(Date.now() - 12 * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'xs-1', first_name: 'Amy', last_name: 'T', phone: '+19410000060', nearest_location_id: 'bradenton' }],
      // Series A (bed bug) delivered its cap-exempt first ask 10 days ago.
      review_sequences: [{ id: 'seq-A', customer_id: 'xs-1', service_record_id: 'sr-A1', status: 'completed', stop_reason: 'completed', plan: '[]', started_at: tenDaysAgo }],
      review_requests: [{ id: 'rr-A', customer_id: 'xs-1', sequence_id: 'seq-A', template_key: 'first_treatment_ask', channel: 'sms', status: 'sent', sms_sent_at: tenDaysAgo, sent_at: tenDaysAgo }],
      // Series B (roach) is now completing its FINAL visit.
      service_records: [
        { id: 'sr-A1', customer_id: 'xs-1', scheduled_service_id: 'ss-A1' },
        { id: 'sr-B2', customer_id: 'xs-1', scheduled_service_id: 'ss-B2' },
      ],
      scheduled_services: [
        { id: 'ss-A1', customer_id: 'xs-1', service_id: 'svc-bedbug', status: 'completed', scheduled_date: recent, service_key: 'bed_bug_treatment' },
        { id: 'ss-B1', customer_id: 'xs-1', service_id: 'svc-roach', status: 'completed', scheduled_date: recent, service_key: 'cockroach_control' },
        { id: 'ss-B2', customer_id: 'xs-1', service_id: 'svc-roach', status: 'completed', scheduled_date: new Date().toISOString().slice(0, 10), service_key: 'cockroach_control', parent_service_id: 'ss-B1' },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'xs-1', serviceRecordId: 'sr-B2', completedAt: new Date() });

    // Series B's final-visit exemption covers only series B's own sequences —
    // series A's ask 10 days ago keeps the cooldown in force.
    expect(result.started).toBe(false);
    expect(result.reason).toBe('cooldown');
  });

  test('the SAME series\' first-treatment ask is exempt: final-visit enrollment proceeds', async () => {
    mockGates.reviewSequences = true;
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
    const recent = new Date(Date.now() - 12 * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'xs-2', first_name: 'Leo', last_name: 'U', phone: '+19410000061', nearest_location_id: 'bradenton' }],
      review_sequences: [{ id: 'seq-C1', customer_id: 'xs-2', service_record_id: 'sr-C1', status: 'completed', stop_reason: 'completed', plan: '[]', started_at: tenDaysAgo }],
      review_requests: [{ id: 'rr-C', customer_id: 'xs-2', sequence_id: 'seq-C1', template_key: 'first_treatment_ask', channel: 'sms', status: 'sent', sms_sent_at: tenDaysAgo, sent_at: tenDaysAgo }],
      service_records: [
        { id: 'sr-C1', customer_id: 'xs-2', scheduled_service_id: 'ss-C1' },
        { id: 'sr-C2', customer_id: 'xs-2', scheduled_service_id: 'ss-C2' },
      ],
      scheduled_services: [
        { id: 'ss-C1', customer_id: 'xs-2', service_id: 'svc-roach', status: 'completed', scheduled_date: recent, service_key: 'cockroach_control' },
        { id: 'ss-C2', customer_id: 'xs-2', service_id: 'svc-roach', status: 'completed', scheduled_date: new Date().toISOString().slice(0, 10), service_key: 'cockroach_control', parent_service_id: 'ss-C1' },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'xs-2', serviceRecordId: 'sr-C2', completedAt: new Date() });

    expect(result.started).toBe(true);
    expect(JSON.parse(mock.__state.rows.review_sequences.find((r) => r.id !== 'seq-C1').plan)).toHaveLength(3);
  });

  test('email personalization is skipped when the active template lacks {{intro_paragraph}}', async () => {
    mockDraftEmailIntro.mockResolvedValue('should never be requested');
    const mock = makeMock({
      email_templates: [{ id: 'tpl-x', template_key: 'review_request_email', active_version_id: 'ver-x' }],
      // Operator republished without the variable — drafting must not run.
      email_template_versions: [{ id: 'ver-x', blocks: '[{"type":"paragraph","content":"Operator copy"}]' }],
      customers: [{ id: 'pg-1', first_name: 'Deb', last_name: 'Z', phone: '+19410000062', email: 'x@y.com', nearest_location_id: 'sarasota' }],
      notification_prefs: [{ customer_id: 'pg-1', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'sms' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'email', templateId: 'final_nudge',
      sequenceId: 'seq-pg', sequenceStep: 2, manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(true);
    expect(mockDraftEmailIntro).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_requests[0].template_key).toBe('review_request_email');
  });
});

describe('codex #3235 r7 — lineage walk + visit-context exemption', () => {
  test('a 3-visit chain: the final visit exempts the FIRST visit\'s ask through the middle hop', async () => {
    mockGates.reviewSequences = true;
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'ch-1', first_name: 'Rob', last_name: 'W', phone: '+19410000063', nearest_location_id: 'bradenton' }],
      review_sequences: [{ id: 'seq-v1', customer_id: 'ch-1', service_record_id: 'sr-v1', status: 'completed', stop_reason: 'completed', plan: '[]', started_at: tenDaysAgo }],
      review_requests: [{ id: 'rr-v1', customer_id: 'ch-1', sequence_id: 'seq-v1', template_key: 'first_treatment_ask', channel: 'sms', status: 'sent', sms_sent_at: tenDaysAgo, sent_at: tenDaysAgo }],
      service_records: [
        { id: 'sr-v1', customer_id: 'ch-1', scheduled_service_id: 'ss-v1' },
        { id: 'sr-v3', customer_id: 'ch-1', scheduled_service_id: 'ss-v3' },
      ],
      scheduled_services: [
        { id: 'ss-v1', customer_id: 'ch-1', status: 'completed', scheduled_date: d(14) },
        { id: 'ss-v2', customer_id: 'ch-1', parent_service_id: 'ss-v1', status: 'completed', scheduled_date: d(7) },
        { id: 'ss-v3', customer_id: 'ch-1', parent_service_id: 'ss-v2', status: 'completed', scheduled_date: d(0) },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ch-1', serviceRecordId: 'sr-v3', completedAt: new Date() });

    expect(result.started).toBe(true);
    const seq = mock.__state.rows.review_sequences.find((r) => r.id !== 'seq-v1');
    expect(JSON.parse(seq.plan)).toHaveLength(3);
  });

  test('a final visit completed with only a scheduled_services id (no record row) still exempts its series ask', async () => {
    mockGates.reviewSequences = true;
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'nv-1', first_name: 'Mia', last_name: 'X', phone: '+19410000064', nearest_location_id: 'bradenton' }],
      review_sequences: [{ id: 'seq-n1', customer_id: 'nv-1', service_record_id: 'sr-n1', status: 'completed', stop_reason: 'completed', plan: '[]', started_at: tenDaysAgo }],
      review_requests: [{ id: 'rr-n1', customer_id: 'nv-1', sequence_id: 'seq-n1', template_key: 'first_treatment_ask', channel: 'sms', status: 'sent', sms_sent_at: tenDaysAgo, sent_at: tenDaysAgo }],
      service_records: [{ id: 'sr-n1', customer_id: 'nv-1', scheduled_service_id: 'ss-n1' }],
      scheduled_services: [
        { id: 'ss-n1', customer_id: 'nv-1', status: 'completed', scheduled_date: d(10) },
        { id: 'ss-n2', customer_id: 'nv-1', followup_source_service_id: 'ss-n1', status: 'completed', scheduled_date: d(0) },
      ],
    });
    db.mockImplementation(mock);

    // No service_records row for the final visit — only the visit id.
    const result = await ReviewService.enrollPostService({ customerId: 'nv-1', scheduledServiceId: 'ss-n2', completedAt: new Date() });

    expect(result.started).toBe(true);
    const seq = mock.__state.rows.review_sequences.find((r) => r.id !== 'seq-n1');
    expect(JSON.parse(seq.plan)).toHaveLength(3);
    // The visit identity is persisted for the runner's own lineage walk.
    expect(seq.scheduled_service_id).toBe('ss-n2');
  });
});

describe('codex #3235 r8 — record-less sequence corners', () => {
  test('a record-less first-visit sequence (scheduled_service_id only) is still exempt at the final visit', async () => {
    mockGates.reviewSequences = true;
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'rl-1', first_name: 'Sam', last_name: 'Y', phone: '+19410000065', nearest_location_id: 'bradenton' }],
      // Visit-1 sequence enrolled BEFORE its service_records row existed:
      // service_record_id NULL, only the persisted visit id.
      review_sequences: [{ id: 'seq-rl1', customer_id: 'rl-1', service_record_id: null, scheduled_service_id: 'ss-rl1', status: 'completed', stop_reason: 'completed', plan: '[]', started_at: tenDaysAgo }],
      review_requests: [{ id: 'rr-rl1', customer_id: 'rl-1', sequence_id: 'seq-rl1', template_key: 'first_treatment_ask', channel: 'sms', status: 'sent', sms_sent_at: tenDaysAgo, sent_at: tenDaysAgo }],
      service_records: [{ id: 'sr-rl2', customer_id: 'rl-1', scheduled_service_id: 'ss-rl2' }],
      scheduled_services: [
        { id: 'ss-rl1', customer_id: 'rl-1', status: 'completed', scheduled_date: d(10) },
        { id: 'ss-rl2', customer_id: 'rl-1', parent_service_id: 'ss-rl1', status: 'completed', scheduled_date: d(0) },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'rl-1', serviceRecordId: 'sr-rl2', completedAt: new Date() });

    expect(result.started).toBe(true);
    const seq = mock.__state.rows.review_sequences.find((r) => r.id !== 'seq-rl1');
    expect(JSON.parse(seq.plan)).toHaveLength(3);
  });

  test('a touch on a record-less sequence recovers date/tech from the persisted visit id', async () => {
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'rl-2', first_name: 'Kay', last_name: 'V', phone: '+19410000066', nearest_location_id: 'bradenton' }],
      scheduled_services: [{ id: 'ss-rl3', customer_id: 'rl-2', status: 'completed', scheduled_date: d(1), service_type: 'Bed Bug Treatment', technician_id: 'tech-9' }],
      technicians: [{ id: 'tech-9', name: 'Adam Benetti' }],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.sendOutreachTouch({
      customer: mock.__state.rows.customers[0],
      channel: 'sms', templateId: 'first_treatment_ask',
      scheduledServiceId: 'ss-rl3',
      sequenceId: 'seq-rl3', sequenceStep: 0, manageRetryVia: 'sequence',
    });

    expect(out.ok).toBe(true);
    const row = mock.__state.rows.review_requests[0];
    // Visit context recovered from the scheduled_services row (the mock's
    // leftJoin is a no-op, so tech name resolution stays best-effort here —
    // date + type + technician_id are the load-bearing recoveries).
    expect(row.service_type).toBe('Bed Bug Treatment');
    expect(row.service_date).toBe(d(1));
    expect(row.technician_id).toBe('tech-9');
  });
});

describe('codex #3235 r9 — canonical liveness + late-booked follow-up', () => {
  test('a RESCHEDULED follow-up child still marks the source visit first-in-series', async () => {
    mockGates.reviewSequences = true;
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const future = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'rs-1', first_name: 'Joe', last_name: 'M', phone: '+19410000067', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-rs1', customer_id: 'rs-1', scheduled_service_id: 'ss-rs1' }],
      scheduled_services: [
        { id: 'ss-rs1', customer_id: 'rs-1', status: 'completed', scheduled_date: d(0) },
        // The booked follow-up is mid-reschedule — the obligation lane treats
        // it as live (only cancelled/skipped/no_show are dead).
        { id: 'ss-rs2', customer_id: 'rs-1', followup_source_service_id: 'ss-rs1', status: 'rescheduled', scheduled_date: future },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'rs-1', serviceRecordId: 'sr-rs1', completedAt: new Date() });

    expect(result.started).toBe(true);
    const plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');
  });

  test('a follow-up booked AFTER enrollment reclassifies the still-unsent sequence at first send', async () => {
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const future = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const threeTouch = JSON.stringify([
      { day: 0, channel: 'sms', templateKey: 'friendly_ask' },
      { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
      { day: 6, channel: 'email', templateKey: 'final_nudge' },
    ]);
    const mock = makeMock({
      customers: [{ id: 'lb-1', first_name: 'Ann', last_name: 'O', phone: '+19410000068', nearest_location_id: 'bradenton' }],
      // Enrolled as one-time at completion…
      review_sequences: [{ id: 'seq-lb', customer_id: 'lb-1', service_record_id: 'sr-lb1', status: 'active', current_step: 0, touches_sent: 0, started_by: 'post_service', plan: threeTouch, started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000) }],
      service_records: [{ id: 'sr-lb1', customer_id: 'lb-1', scheduled_service_id: 'ss-lb1' }],
      scheduled_services: [
        { id: 'ss-lb1', customer_id: 'lb-1', status: 'completed', scheduled_date: d(0) },
        // …then staff booked the follow-up minutes later.
        { id: 'ss-lb2', customer_id: 'lb-1', followup_source_service_id: 'ss-lb1', status: 'confirmed', scheduled_date: future },
      ],
    });
    db.mockImplementation(mock);

    const out = await ReviewService.processReviewSequences();

    expect(out.sent).toBe(1);
    const seq = mock.__state.rows.review_sequences[0];
    expect(JSON.parse(seq.plan)).toHaveLength(1);
    expect(JSON.parse(seq.plan)[0].templateKey).toBe('first_treatment_ask');
    const body = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(body).toMatch(/First visit done/);
  });
});

describe('codex #3235 r10 — failure propagation, record-less dedupe, history anchoring', () => {
  test('a plan-resolution failure skips enrollment instead of defaulting to the 3-touch cadence', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'pf-1', first_name: 'Ida', last_name: 'R', phone: '+19410000069', nearest_location_id: 'bradenton' }],
    });
    db.mockImplementation(mock);
    const spy = jest.spyOn(ReviewService, 'resolveSequencePlanForEnrollment').mockResolvedValue({ error: true });
    try {
      const result = await ReviewService.enrollPostService({ customerId: 'pf-1', completedAt: new Date() });
      expect(result.started).toBe(false);
      expect(result.reason).toBe('plan_resolution_failed');
      expect(mock.__state.rows.review_sequences).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('a record-less enrollment dedupes by the persisted scheduled visit id', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'vd-1', first_name: 'Ora', last_name: 'S', phone: '+19410000070', nearest_location_id: 'bradenton' }],
      scheduled_services: [{ id: 'ss-vd', customer_id: 'vd-1', status: 'completed', scheduled_date: new Date(Date.now() - 40 * 86400000).toISOString().slice(0, 10) }],
      review_sequences: [{ id: 'seq-vd', customer_id: 'vd-1', service_record_id: null, scheduled_service_id: 'ss-vd', status: 'completed', stop_reason: 'completed', plan: '[]', started_at: new Date(Date.now() - 40 * 86400000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'vd-1', scheduledServiceId: 'ss-vd', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('service_record_enrolled');
    expect(mock.__state.rows.review_sequences).toHaveLength(1);
  });

  test('a later completed treatment cannot make an earlier visit look final (history anchored to the visit)', async () => {
    mockGates.reviewSequences = true;
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'ha-1', first_name: 'Zed', last_name: 'Q', phone: '+19410000071', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-ha1', customer_id: 'ha-1', scheduled_service_id: 'ss-ha1' }],
      scheduled_services: [
        // Visit 1 (enrolling late, e.g. via a delayed invoice payment)…
        { id: 'ss-ha1', customer_id: 'ha-1', service_id: 'svc-roach', status: 'completed', scheduled_date: d(20), service_key: 'cockroach_control' },
        // …while visit 2 has ALREADY happened. It is LATER than visit 1, so
        // it must not count as visit 1's "prior" treatment.
        { id: 'ss-ha2', customer_id: 'ha-1', service_id: 'svc-roach', status: 'completed', scheduled_date: d(6), service_key: 'cockroach_control' },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ha-1', serviceRecordId: 'sr-ha1', completedAt: new Date() });

    expect(result.started).toBe(true);
    const plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');
  });
});

describe('codex #3235 r11 — completed descendants, package separation, long chains', () => {
  const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

  test('a late-paid middle visit whose child already COMPLETED is not classified final (series_completed)', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'cd-1', first_name: 'Tia', last_name: 'A', phone: '+19410000072', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-cd2', customer_id: 'cd-1', scheduled_service_id: 'ss-cd2' }],
      scheduled_services: [
        { id: 'ss-cd1', customer_id: 'cd-1', status: 'completed', scheduled_date: d(20) },
        { id: 'ss-cd2', customer_id: 'cd-1', parent_service_id: 'ss-cd1', status: 'completed', scheduled_date: d(12) },
        { id: 'ss-cd3', customer_id: 'cd-1', parent_service_id: 'ss-cd2', status: 'completed', scheduled_date: d(4) },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'cd-1', serviceRecordId: 'sr-cd2', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('series_completed');
  });

  test('a new package starting outside 2x the follow-up interval is a FIRST visit, not the old package\'s final', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'np-1', first_name: 'Gus', last_name: 'B', phone: '+19410000073', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-np2', customer_id: 'np-1', scheduled_service_id: 'ss-np2' }],
      scheduled_services: [
        // Previous package's visit 45 days ago; catalog interval 14d → window 28d.
        { id: 'ss-np1', customer_id: 'np-1', service_id: 'svc-roach', status: 'completed', scheduled_date: d(45), service_key: 'cockroach_control', follow_up_interval_days: 14 },
        { id: 'ss-np2', customer_id: 'np-1', service_id: 'svc-roach', status: 'completed', scheduled_date: d(0), service_key: 'cockroach_control', follow_up_interval_days: 14 },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'np-1', serviceRecordId: 'sr-np2', completedAt: new Date() });

    expect(result.started).toBe(true);
    const plan = JSON.parse(mock.__state.rows.review_sequences[0].plan);
    expect(plan).toHaveLength(1);
    expect(plan[0].templateKey).toBe('first_treatment_ask');
  });

  test('a 9-visit linked chain still reaches the root sequence for the exemption', async () => {
    mockGates.reviewSequences = true;
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
    const visits = [];
    for (let i = 1; i <= 9; i += 1) {
      visits.push({
        id: `ss-l${i}`, customer_id: 'lc-1', status: 'completed',
        scheduled_date: d(30 - i * 3),
        ...(i > 1 ? { parent_service_id: `ss-l${i - 1}` } : {}),
      });
    }
    const mock = makeMock({
      customers: [{ id: 'lc-1', first_name: 'Roy', last_name: 'C', phone: '+19410000074', nearest_location_id: 'bradenton' }],
      review_sequences: [{ id: 'seq-root', customer_id: 'lc-1', service_record_id: null, scheduled_service_id: 'ss-l1', status: 'completed', stop_reason: 'completed', plan: '[]', started_at: tenDaysAgo }],
      review_requests: [{ id: 'rr-root', customer_id: 'lc-1', sequence_id: 'seq-root', template_key: 'first_treatment_ask', channel: 'sms', status: 'sent', sms_sent_at: tenDaysAgo, sent_at: tenDaysAgo }],
      service_records: [{ id: 'sr-l9', customer_id: 'lc-1', scheduled_service_id: 'ss-l9' }],
      scheduled_services: visits,
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'lc-1', serviceRecordId: 'sr-l9', completedAt: new Date() });

    expect(result.started).toBe(true);
    const seq = mock.__state.rows.review_sequences.find((r) => r.id !== 'seq-root');
    expect(JSON.parse(seq.plan)).toHaveLength(3);
  });
});

describe('codex #3235 r12 — ET dates, 1:1 correlation, manual cap-exempt sends', () => {
  test('a pg UTC-midnight Date anchor stays on its ET calendar day (window boundaries hold)', async () => {
    mockGates.reviewSequences = true;
    const dayStr = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const mock = makeMock({
      customers: [{ id: 'et-9', first_name: 'Ned', last_name: 'D', phone: '+19410000075', nearest_location_id: 'bradenton' }],
      service_records: [{ id: 'sr-et2', customer_id: 'et-9', scheduled_service_id: 'ss-et2' }],
      scheduled_services: [
        { id: 'ss-et1', customer_id: 'et-9', service_id: 'svc-roach', status: 'completed', scheduled_date: dayStr(14), service_key: 'cockroach_control', follow_up_interval_days: 14 },
        // Anchor arrives as a pg-style UTC-midnight Date — 8 PM ET the night
        // before; a naive ET conversion would shift the window a day back.
        { id: 'ss-et2', customer_id: 'et-9', service_id: 'svc-roach', status: 'completed', scheduled_date: new Date(`${dayStr(0)}T00:00:00.000Z`), service_key: 'cockroach_control', follow_up_interval_days: 14 },
      ],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'et-9', serviceRecordId: 'sr-et2', completedAt: new Date() });

    // Visit 14 days earlier sits INSIDE the 28-day window → final visit.
    expect(result.started).toBe(true);
    expect(JSON.parse(mock.__state.rows.review_sequences[0].plan)).toHaveLength(3);
  });

  test('a hand-sent ask minutes after an automated one is still detected (1:1 correlation)', async () => {
    mockGates.reviewSequences = true;
    const base = Date.now() - 2 * 86400000;
    const mock = makeMock({
      customers: [{ id: 'oo-1', first_name: 'Pia', last_name: 'E', phone: '+19410000076', nearest_location_id: 'bradenton' }],
      sms_log: [
        // The automated pipeline ask…
        { id: 'sms-a', customer_id: 'oo-1', direction: 'outbound', status: 'sent', message_body: 'Hi Pia! A quick Google review would mean the world: https://portal.test/l/aaa', created_at: new Date(base) },
        // …and the owner's hand-sent ask 4 minutes later.
        { id: 'sms-b', customer_id: 'oo-1', direction: 'outbound', status: 'sent', message_body: 'Pia it was great seeing you, review us here: https://g.page/r/waves/review', created_at: new Date(base + 4 * 60000) },
      ],
      review_requests: [{ id: 'rr-oo', customer_id: 'oo-1', template_key: 'friendly_ask', channel: 'sms', status: 'sent', sms_sent_at: new Date(base), sent_at: new Date(base) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'oo-1', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('manual_ask_recent');
  });

  test('a manual (sequence-less) send of a cap-exempt template never triggers the legacy follow-up', async () => {
    const mock = makeMock({
      customers: [{ id: 'mx-1', first_name: 'Ugo', last_name: 'F', phone: '+19410000077', nearest_location_id: 'bradenton' }],
    });
    db.mockImplementation(mock);

    await ReviewService.sendOutreachTouch({ customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'first_treatment_ask', manageRetryVia: 'cron' });

    expect(mock.__state.rows.review_requests[0].followup_sent).toBe(true);
  });
});

describe('codex #3235 r13 — orphaned pipeline sends', () => {
  test('a pipeline send with no sms_log row of its own cannot excuse a manual ask', async () => {
    mockGates.reviewSequences = true;
    const base = Date.now() - 2 * 86400000;
    const mock = makeMock({
      customers: [{ id: 'or-1', first_name: 'Lil', last_name: 'G', phone: '+19410000078', nearest_location_id: 'bradenton' }],
      // ONLY the manual text exists in sms_log — the automated send's log
      // insert failed (twilio.js swallows that error), leaving an orphaned
      // review_requests timestamp 4 minutes earlier.
      sms_log: [
        { id: 'sms-m', customer_id: 'or-1', direction: 'outbound', status: 'sent', message_body: 'Lil, review us here: https://g.page/r/waves/review', created_at: new Date(base + 4 * 60000) },
      ],
      review_requests: [{ id: 'rr-or', customer_id: 'or-1', template_key: 'friendly_ask', channel: 'sms', status: 'sent', sms_sent_at: new Date(base), sent_at: new Date(base) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'or-1', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('manual_ask_recent');
  });
});

describe('codex #3235 r15 — review-scoped orphan correspondence', () => {
  test('an unrelated outbound text near an orphaned review send does not legitimize it', async () => {
    mockGates.reviewSequences = true;
    const base = Date.now() - 2 * 86400000;
    const mock = makeMock({
      customers: [{ id: 'ur-1', first_name: 'Bea', last_name: 'H', phone: '+19410000079', nearest_location_id: 'bradenton' }],
      sms_log: [
        // An invoice text 30s after the orphaned review send — NOT review-looking.
        { id: 'sms-inv', customer_id: 'ur-1', direction: 'outbound', status: 'sent', message_body: 'Your Waves invoice is ready: https://portal.test/pay/xyz', created_at: new Date(base + 30000) },
        // The owner's manual ask 5 minutes later.
        { id: 'sms-man', customer_id: 'ur-1', direction: 'outbound', status: 'sent', message_body: 'Bea, review us here: https://g.page/r/waves/review', created_at: new Date(base + 5 * 60000) },
      ],
      review_requests: [{ id: 'rr-ur', customer_id: 'ur-1', template_key: 'friendly_ask', channel: 'sms', status: 'sent', sms_sent_at: new Date(base), sent_at: new Date(base) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ur-1', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('manual_ask_recent');
  });
});

describe('codex #3235 r18 — Maps links count as manual asks', () => {
  test('a hand-sent maps.app.goo.gl review link triggers the standdown', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({
      customers: [{ id: 'mp-1', first_name: 'Dot', last_name: 'I', phone: '+19410000080', nearest_location_id: 'bradenton' }],
      sms_log: [{ id: 'sms-mp', customer_id: 'mp-1', direction: 'outbound', status: 'sent', message_body: 'Please share your feedback: https://maps.app.goo.gl/AbC123', created_at: new Date(Date.now() - 86400000) }],
    });
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'mp-1', completedAt: new Date() });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('manual_ask_recent');
  });
});

describe('codex #3235 r19 — first-send re-resolution failure defers', () => {
  test('a failed re-resolution defers the touch instead of sending the stale plan', async () => {
    const threeTouch = JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]);
    const mock = makeMock({
      customers: [{ id: 'df-1', first_name: 'Hal', last_name: 'J', phone: '+19410000081', nearest_location_id: 'bradenton' }],
      review_sequences: [{ id: 'seq-df', customer_id: 'df-1', service_record_id: 'sr-df', status: 'active', current_step: 0, touches_sent: 0, started_by: 'post_service', plan: threeTouch, started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000) }],
    });
    db.mockImplementation(mock);
    const spy = jest.spyOn(ReviewService, 'resolveSequencePlanForEnrollment').mockResolvedValue({ error: true });
    try {
      const out = await ReviewService.processReviewSequences();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(out.sent).toBe(0);
      const seq = mock.__state.rows.review_sequences[0];
      expect(seq.status).toBe('active');
      expect(new Date(seq.next_run_at).getTime()).toBeGreaterThan(Date.now());
    } finally {
      spy.mockRestore();
    }
  });
});

// The Twilio adapter catches provider errors and reports them as
// `sent: false` / PROVIDER_FAILURE instead of raising. On a row the summary
// handoff left `sending`, the request WAS made and its response was lost, so
// the deferral bookkeeping would reset the row and send a second ask on top of
// a delivered one (audit P1).
describe('legacy sendSMS — ambiguous returned provider failure', () => {
  const rows = () => ({
    customers: [{ id: 'unc-1', first_name: 'Lee', last_name: 'P', phone: '+19410000195', nearest_location_id: 'venice' }],
    review_requests: [{
      id: 'rr-unc-1', customer_id: 'unc-1', channel: 'sms', status: 'sending', template_key: 'day0_ask',
      tech_name: null, token: 'tok-unc-1', location_id: 'venice', claimed_at: new Date(),
    }],
  });

  test('keeps the claim standing instead of requeuing it', async () => {
    // The row is `pending` when sendSMS starts (the pre-send fence only
    // stores against a pending row); the summary handoff inside the
    // provider call is what marks it `sending` before the request is made.
    const state = rows();
    state.review_requests[0].status = 'pending';
    const mock = makeMock(state);
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockImplementationOnce(async () => {
      mock.__state.rows.review_requests[0].status = 'sending';
      return {
        sent: false, blocked: false, code: 'PROVIDER_FAILURE', reason: 'connection reset',
        retryable: true, deferred: true, nextAllowedAt: new Date(Date.now() + 300000).toISOString(),
      };
    });

    const out = await ReviewService.sendSMS('rr-unc-1');

    expect(out).toMatchObject({ sent: false, uncertain: true, reason: 'provider_uncertain' });
    expect(mock.__state.rows.review_requests[0].status).toBe('sending');
    expect(mock.__state.rows.review_requests[0].sms_sent_at).toBeFalsy();
  });

  test('a released row takes the ordinary deferral', async () => {
    const state = rows();
    state.review_requests[0].status = 'pending';
    state.review_requests[0].claimed_at = null;
    const mock = makeMock(state);
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockResolvedValueOnce({
      sent: false, deliveryOutcome: 'not_sent', blocked: false, code: 'PROVIDER_FAILURE', reason: 'connection reset',
      retryable: true, deferred: true, nextAllowedAt: new Date(Date.now() + 300000).toISOString(),
    });

    expect(await ReviewService.sendSMS('rr-unc-1')).toMatchObject({ deferred: 'provider_retry' });
    expect(mock.__state.rows.review_requests[0].status).toBe('pending');
    expect(mock.__state.rows.review_requests[0].scheduled_for).toBeTruthy();
  });
});

// Codex P1: sendSMS's `uncertain`/`claimLost` outcomes leave the row exactly
// as the in-flight attempt found it — no scheduled_for — for the
// stranded-send reconciliation (or the claim's owner) to resolve;
// processScheduled only ever selects status='pending' rows WITH a
// scheduled_for, so neither outcome is a queued retry. unsentOutcome (feeding
// create()/_createGated, and from there /trigger, /tech-trigger and the
// Intelligence Bar tool) used to fold both into the same generic `deferred`
// shape a real cron-owned retry produces, telling the operator a text "will
// go out automatically" that no cron pass could ever pick up.
describe('unsentOutcome — uncertain and claim-held sends are not a queued retry', () => {
  test('an uncertain provider handoff reports a distinct code, not the generic deferred shape', async () => {
    const mock = makeMock({
      customers: [{ id: 'unc-out-1', first_name: 'Lee', phone: '+19410000196', nearest_location_id: 'venice' }],
    });
    db.mockImplementation(mock);
    const sendSpy = jest.spyOn(ReviewService, 'sendSMS')
      .mockResolvedValueOnce({ sent: false, uncertain: true, reason: 'provider_uncertain', requestId: 'ignored' });

    try {
      const request = await ReviewService.create({ customerId: 'unc-out-1', triggeredBy: 'tech' });
      expect(request.sendOutcome).toEqual({ sent: false, uncertain: true, reason: 'provider_uncertain', nextAllowedAt: null });
      // Not the generic deferred shape a real cron-owned retry uses — a
      // caller keying off `.deferred` to decide whether a retry is queued
      // must not see one here.
      expect(request.sendOutcome.deferred).toBeUndefined();
    } finally { sendSpy.mockRestore(); }
  });

  test('a claim another sender already holds also reports the distinct code, not the generic deferred shape', async () => {
    const mock = makeMock({
      customers: [{ id: 'unc-out-2', first_name: 'Sam', phone: '+19410000197', nearest_location_id: 'venice' }],
    });
    db.mockImplementation(mock);
    const sendSpy = jest.spyOn(ReviewService, 'sendSMS')
      .mockResolvedValueOnce({ sent: false, claimLost: true, reason: 'review_claim_lost', requestId: 'ignored' });

    try {
      const request = await ReviewService.create({ customerId: 'unc-out-2', triggeredBy: 'tech' });
      expect(request.sendOutcome).toEqual({ sent: false, uncertain: true, reason: 'review_claim_lost', nextAllowedAt: null });
      expect(request.sendOutcome.deferred).toBeUndefined();
    } finally { sendSpy.mockRestore(); }
  });

  test('an ordinary provider-retry deferral keeps its real nextAllowedAt (the queued-retry copy stays honest)', async () => {
    const retryAt = new Date(Date.now() + 5 * 60000).toISOString();
    const mock = makeMock({
      customers: [{ id: 'unc-out-3', first_name: 'Di', phone: '+19410000198', nearest_location_id: 'venice' }],
    });
    db.mockImplementation(mock);
    const sendSpy = jest.spyOn(ReviewService, 'sendSMS')
      .mockResolvedValueOnce({ deferred: 'provider_retry', nextAllowedAt: retryAt });

    try {
      const request = await ReviewService.create({ customerId: 'unc-out-3', triggeredBy: 'tech' });
      expect(request.sendOutcome).toEqual({ sent: false, deferred: 'provider_retry', nextAllowedAt: retryAt });
    } finally { sendSpy.mockRestore(); }
  });
});

describe('shared ask history foundation', () => {
  const history = require('../services/review-ask-history');
  const base = new Date('2035-01-01T15:00:00Z').getTime();
  function installHistory({ sms = [], sends = [] } = {}) {
    const mock = makeMock({
      sms_log: sms.map(({ at, body, status = 'sent', metadata = {} }) => ({
        customer_id: 'history-customer', direction: 'outbound', status, metadata,
        message_body: body || 'Please review us: https://g.page/r/example/review', created_at: new Date(at),
      })),
      review_requests: sends.map(at => ({ customer_id: 'history-customer', sms_sent_at: new Date(at) })),
    });
    db.mockImplementation(mock);
    return mock;
  }

  test('the newest manual ask retains its own timestamp after a pipeline ask', async () => {
    installHistory({ sms: [{ at: base }, { at: base + 240000 }], sends: [base] });
    const at = await ReviewService.manualReviewAskSentRecently('history-customer', {
      since: new Date(base - 1), returnAt: true, failClosed: true,
    });
    expect(at).toEqual(new Date(base + 240000));
    expect(at.getTime() + history.ASK_SPACING_MS).toBe(base + 240000 + 72 * 3600000);
  });

  test('a manual ask inside the correspondence window cannot steal the exact pipeline match', async () => {
    installHistory({ sms: [{ at: base }, { at: base + 30000 }], sends: [base] });
    expect(await history.lastManualAskAt('history-customer', { since: new Date(base - 1) }))
      .toEqual(new Date(base + 30000));
  });

  test('correlation includes the pipeline log immediately before the history boundary', async () => {
    installHistory({ sms: [{ at: base - 30000 }, { at: base + 30000 }], sends: [base - 30000] });
    expect(await history.lastManualAskAt('history-customer', { since: new Date(base) }))
      .toEqual(new Date(base + 30000));
  });

  test('multiple pipeline logs are each consumed once before selecting a manual ask', async () => {
    installHistory({ sms: [{ at: base }, { at: base + 60000 }, { at: base + 90000 }], sends: [base, base + 60000] });
    expect(await history.lastManualAskAt('history-customer', { since: new Date(base - 1) }))
      .toEqual(new Date(base + 90000));
  });

  test('an orphan pipeline stamp does not erase a later manual ask', async () => {
    installHistory({ sms: [{ at: base + 240000 }], sends: [base] });
    expect(await history.lastManualAskAt('history-customer', { since: new Date(base - 1) }))
      .toEqual(new Date(base + 240000));
  });

  test.each([
    'Thanks for your Google review',
    'We really appreciate your Google review.',
    'Your Google review meant the world to us.',
    'Thanks for leaving us a Google review',
    'Office directions: https://maps.app.goo.gl/abc123',
    'Meet here: https://goo.gl/maps/abc123',
    'https://maps.google.com/?q=office',
    'Our office: https://g.page/office-location',
    'Please review your invoice: https://portal.test/pay/abc',
    'Please review and sign your agreement: https://portal.test/contract/abc',
    'Could you review the service report?',
    'Please submit your review of the attached estimate.',
    'Please submit your review for the attached estimate.',
    // codex #4326 finding 2: a noun ("comments"/"feedback"/"notes") between
    // "review" and the document preposition must not defeat the carve-out.
    'Please share your review comments on the attached estimate.',
    'Share your review notes for the updated contract, please.',
    'Please add your review feedback on the attached proposal.',
    'Shipping details: https://vendor.example/rate/abc',
    'Please review your invoice: https://portal.test/l/abc123',
    'Your invoice is ready: https://portal.test/l/abc123',
    'We discussed your Google review yesterday.',
    'Thanks so much for the Google review you left us!',
    // codex #4326 r3: support chatter about the link is not a request.
    'The review link is broken; I’ll resend it later.',
    'I fixed the review link.',
    'Let me know if the review link works now.',
  ])('unrelated acknowledgment/support text is not an ask: %s', async body => {
    installHistory({ sms: [{ at: base, body }] });
    expect(await history.lastManualAskAt('history-customer', { since: new Date(base - 1) })).toBeNull();
  });

  test.each([
    'Could you leave a Google review?',
    'Could I ask you for a Google review?',
    'Can we ask for your honest review?',
    'https://portal.wavespestcontrol.com/rate/abc',
    'portal.wavespestcontrol.com/api/rate/abc/go',
    'We’d appreciate a Google review.',
    'We’d be grateful for a Google review.',
    'A quick Google review would make my day.',
    'A quick Google review would mean the world.',
    'A Google review would be greatly appreciated.',
    'A 5-star Google review would mean the world.',
    'We would appreciate a five-star review.',
    'Could I ask you for a five-star Google review?',
    'We would really love your honest review.',
    'A review could help our little crew.',
    'Would you mind leaving us a Google review?',
    'https://g.page/office-slug/review',
    'A quick review helps: https://portal.test/l/abc123',
    'A quick review means a lot: https://portal.test/l/abc123',
    'Please consider posting a Google review.',
    'How about writing a review?',
    'Please review us when you have a moment.',
    'Share your experience in a review.',
    'A review would mean a lot: https://portal.test/l/abc123',
    'https://www.yelp.com/writeareview/biz/example',
    'https://facebook.com/example/reviews',
    'Please leave a review: https://maps.app.goo.gl/abc123',
    'We’d appreciate it if you left us a Google review.',
    'It would mean a lot if you left us a review.',
    'If you could leave us a quick Google review, that would help.',
    // codex #4326 finding 1: present-tense invitations (no would/could) —
    // this is the repo's own Day-0 template wording (review-outreach-templates.js).
    'If we earned it, a Google review means a lot.',
    'A quick review helps us out a ton.',
    'A quick Google review really helps.',
    'A 5-star review supports our small crew.',
    'That review link one more time:',
    'Here is that review link one more time.',
    'Here’s your review link again.',
    'Review link: https://portal.test/l/abc123',
  ])('request intent and review destinations count: %s', body => {
    expect(history.looksLikeReviewAsk(body)).toBe(true);
  });

  test('every real ask template in review-outreach-templates.js is recognized on its own wording', () => {
    // Rendered with review_url stripped: a staff member forwarding this exact
    // wording without the (per-customer) link must still trip the standdown
    // (codex #4326 finding 1 — the repo's own Day-0 wording was the reported
    // gap). Two templates lean entirely on the link with no textual review
    // mention at all ("If we earned it:" / "sharing your experience?") — that
    // is a structural template-design limit, not a classifier bug, so they
    // are pinned here as known link-dependent rather than silently ignored.
    const templates = require('../services/review-outreach-templates');
    const LINK_DEPENDENT_ONLY = new Set();
    for (const t of templates.OUTREACH_TEMPLATES) {
      if (!templates.isAskTemplate(t.id)) continue; // no-link check-ins are not asks
      const bodyWithoutUrl = templates.renderOutreachBody(t.body, {
        first: 'Jamie', tech: 'Bob', sender: 'Bob with Waves', review_url: '',
      });
      const detected = history.looksLikeReviewAsk(bodyWithoutUrl);
      if (LINK_DEPENDENT_ONLY.has(t.id)) {
        expect(detected).toBe(false);
      } else {
        expect(detected).toBe(true);
      }
    }
  });

  test('an unresolved manual review reservation cannot be matched away by a pipeline stamp', async () => {
    installHistory({ sms: [{ at: base, status: 'sending', metadata: { review_ask_reservation: true } }], sends: [base] });
    expect(await history.lastManualAskAt('history-customer', { since: new Date(base - 1) })).toEqual(new Date(base));
  });

  test('a confirmed review reservation is staff-ask evidence even when reservations are excluded and only a short link remains', async () => {
    installHistory({
      sms: [{ at: base, status: 'sent', body: 'https://wavespest.co/l/abc123', metadata: { review_ask_reservation: true } }],
    });
    expect(history.looksLikeReviewAsk('https://wavespest.co/l/abc123')).toBe(false);
    expect(await ReviewService.manualReviewAskSentRecently('history-customer', {
      since: new Date(base - 1), returnAt: true, failClosed: true, includeReservations: false,
    })).toEqual(new Date(base));
  });

  test('a confirmed reservation still correlates to its automated request, while an unresolved one stays excluded', async () => {
    installHistory({
      sms: [{ at: base, status: 'sent', body: 'https://wavespest.co/l/abc123', metadata: { review_ask_reservation: true } }],
      sends: [base],
    });
    expect(await history.lastManualAskAt('history-customer', {
      since: new Date(base - 1), includeReservations: false,
    })).toBeNull();

    installHistory({
      sms: [{ at: base, status: 'sending', body: 'https://wavespest.co/l/abc123', metadata: { review_ask_reservation: true } }],
    });
    expect(await history.lastManualAskAt('history-customer', {
      since: new Date(base - 1), includeReservations: false,
    })).toBeNull();
    expect(await history.lastManualAskAt('history-customer', {
      since: new Date(base - 1), includeReservations: true,
    })).toEqual(new Date(base));
  });

  test('a reservation confirmed after the boundary is evidence via its confirmation time, even though its placeholder predates the boundary (codex review-request.js:1476 P1)', async () => {
    const reservedAt = new Date(base - 300000);
    const confirmedAt = new Date(base + 120000);
    const mock = makeMock({
      sms_log: [{
        customer_id: 'history-customer', direction: 'outbound', status: 'sent',
        message_body: 'https://wavespest.co/l/abc123', metadata: { review_ask_reservation: true },
        created_at: reservedAt, updated_at: confirmedAt,
      }],
    });
    db.mockImplementation(mock);

    expect(await history.lastManualAskAt('history-customer', {
      since: new Date(base), includeReservations: false,
    })).toEqual(confirmedAt);

    // An unconfirmed (still 'sending') reservation opened before the
    // boundary is NOT evidence — only a resolved confirmation anchors past
    // its placeholder's created_at.
    const stillSending = makeMock({
      sms_log: [{
        customer_id: 'history-customer', direction: 'outbound', status: 'sending',
        message_body: 'https://wavespest.co/l/abc123', metadata: { review_ask_reservation: true },
        created_at: reservedAt, updated_at: reservedAt,
      }],
    });
    db.mockImplementation(stillSending);
    expect(await history.lastManualAskAt('history-customer', {
      since: new Date(base), includeReservations: false,
    })).toBeNull();
  });

  test('ordinary in-flight messages do not count as accepted review asks', async () => {
    installHistory({ sms: [{ at: base, status: 'sending' }] });
    expect(await history.lastManualAskAt('history-customer', { since: new Date(base - 1) })).toBeNull();
  });

  test('no manual ask returns null for timestamps and false for the enrollment contract', async () => {
    installHistory({ sms: [{ at: base }], sends: [base] });
    expect(await ReviewService.manualReviewAskSentRecently('history-customer', { since: new Date(base - 1), returnAt: true })).toBeNull();
    expect(await ReviewService.manualReviewAskSentRecently('history-customer', { since: new Date(base - 1) })).toBe(false);
  });

  test('dispatch history errors propagate while enrollment retains its fail-open contract', async () => {
    db.mockImplementation(() => { throw new Error('history unavailable'); });
    await expect(ReviewService.manualReviewAskSentRecently('history-customer', { failClosed: true, returnAt: true })).rejects.toThrow('history unavailable');
    expect(await ReviewService.manualReviewAskSentRecently('history-customer')).toBe(false);
  });

  test('the later delivered channel anchors spacing even when requests arrive out of order', () => {
    expect(history.latestDeliveredAt([
      { sms_sent_at: new Date(base), sent_at: new Date(base + 3600000) },
      { sms_sent_at: new Date(base + 60000), sent_at: null },
    ])).toEqual(new Date(base + 3600000));
    expect(history.latestDeliveredAt([{ sms_sent_at: null, sent_at: null }])).toBeNull();
  });

  test('legacy follow-up reservations are spacing evidence, not confirmed delivery', () => {
    const deliveredAt = new Date(base);
    const reservedAt = new Date(base + 3600000);
    const rows = [{ sms_sent_at: deliveredAt, followup_reserved_at: reservedAt }];
    expect(history.latestDeliveredAt(rows)).toEqual(reservedAt);
    expect(history.latestDeliveredAt(rows, { includeReservations: false })).toEqual(deliveredAt);
  });

  // codex #4326 finding 3: processFollowups (review-request.js) delivers the
  // separate review_request_followup SMS several days after the original
  // ask. The reducer must count that delivery too, or a caller enforcing
  // ASK_SPACING_MS from this shared history under-counts the elapsed time
  // and can fire the next ask too soon. (followup_delivered_at is what
  // deliveredAskRows resolves from messaging_audit_log — see its postgres
  // coverage in review-ask-history-postgres.test.js for why the raw
  // review_requests.followup_sent_at column is NOT used directly: it is
  // also stamped for dedup/no-consent/blocked paths that never reached the
  // customer.)
  test('a delivered legacy follow-up outranks the original ask timestamp', () => {
    expect(history.latestDeliveredAt([
      { sms_sent_at: new Date(base), sent_at: null, followup_delivered_at: new Date(base + 4 * 86400000) },
    ])).toEqual(new Date(base + 4 * 86400000));
  });

  test('a row with only a follow-up timestamp still counts', () => {
    expect(history.latestDeliveredAt([
      { sms_sent_at: null, sent_at: null, followup_delivered_at: new Date(base) },
    ])).toEqual(new Date(base));
    expect(history.latestDeliveredAt([{ sms_sent_at: null, sent_at: null, followup_delivered_at: null }])).toBeNull();
  });
});


test('the real cadence runner waits for a manual dispatch and then observes its delivered ask', async () => {
  const { dispatchReviewAsk } = require('../services/review-ask-dispatch');
  const now = new Date();
  const mock = makeMock({
    customers: [{ id: 'manual-race', first_name: 'Synthetic', phone: '+12025550101' }],
    review_sequences: [{ id: 'race-seq', customer_id: 'manual-race', status: 'active',
      current_step: 0, touches_sent: 0, plan: '[{"day":0,"channel":"sms","templateKey":"day0_ask"}]',
      started_at: new Date(now.getTime() - 3600000), next_run_at: new Date(now.getTime() - 1) }],
    sms_log: [],
  });
  db.mockImplementation(mock);
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { finish = resolve; });
  const staff = dispatchReviewAsk('manual-race', async () => {
    entered();
    await wait;
    mock.__state.rows.sms_log.push({ customer_id: 'manual-race', direction: 'outbound', status: 'sent',
      message_body: 'Please leave a Google review.', created_at: new Date() });
    return { sent: true };
  });
  try {
    await started;
    expect(await ReviewService._runSequenceStep('race-seq')).toMatchObject({ ran: false, reason: 'customer_lock_held' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  } finally { finish(); }
  await staff;
  expect(await ReviewService._runSequenceStep('race-seq')).toMatchObject({ ran: false, reason: 'manual_ask_recent' });
  expect(mockSendCustomerMessage).not.toHaveBeenCalled();
});


test.each(['spacing', 'pin'])('a %s write that loses the pending row cannot revive or send it', async (kind) => {
  const mock = makeMock({
    customers: [{ id: 'lost-pending', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'bradenton' }],
    review_requests: [{ id: 'pending-row', customer_id: 'lost-pending', token: 'pending-token', status: 'pending', template_key: 'day0_ask' }],
    sms_log: kind === 'spacing' ? [{ customer_id: 'lost-pending', direction: 'outbound', status: 'sent',
      message_body: 'Please leave a Google review.', created_at: new Date() }] : [],
  }, {
    onUpdate: (table, patch, state) => {
      if (table === 'review_requests' && (patch.scheduled_for || patch.approved_phone)) {
        state.rows.review_requests[0].status = 'suppressed';
      }
    },
  });
  db.mockImplementation(mock);
  await expect(ReviewService.sendSMS('pending-row', kind === 'pin' ? { expectedPhone: '+12025550101' } : {}))
    .rejects.toThrow(kind === 'pin' ? /recipient could not be stored/ : /retry could not be stored/);
  expect(mock.__state.rows.review_requests[0].status).toBe('suppressed');
  expect(mock.__state.rows.review_requests[0].scheduled_for).toBeUndefined();
  expect(mockSendCustomerMessage).not.toHaveBeenCalled();
});

describe('direct outreach serialization', () => {
  test('a transient accepted stamp failure records the send before allowing another outreach attempt', async () => {
    const customer = { id: 'direct-stamp-retry', first_name: 'Synthetic', phone: '+12025550101' };
    let failStamp = true;
    const mock = makeMock({ customers: [customer] }, { onUpdate: (table, patch) => {
      if (table === 'review_requests' && patch.sms_sent_at && failStamp) {
        failStamp = false;
        throw new Error('transient delivery stamp failure');
      }
    } });
    db.mockImplementation(mock);

    expect(await ReviewService.sendOutreachTouch({ customer, channel: 'sms' })).toMatchObject({ ok: true, sent: true });
    expect(mock.__state.rows.review_requests[0]).toMatchObject({ status: 'sent', sms_sent_at: expect.any(Date) });
    expect(mock.__state.rows.sms_log).toHaveLength(0);
    expect(await ReviewService.sendOutreachTouch({ customer, channel: 'sms' })).toMatchObject({ ok: false, deferred: true });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test.each(['sms', 'email'])('%s respects a delivered staff ask and retains truthful retry ownership', async channel => {
    const customer = { id: 'direct-spacing', first_name: 'Synthetic', phone: '+12025550101', email: 'synthetic@example.test' };
    const deliveredAt = new Date();
    const mock = makeMock({ customers: [customer], notification_prefs: [{ customer_id: customer.id, email_enabled: true, review_request: true }], sms_log: [{ customer_id: customer.id,
      direction: 'outbound', status: 'sent', message_body: 'Please leave a Google review.', created_at: deliveredAt }] });
    db.mockImplementation(mock);
    const result = await ReviewService.sendOutreachTouch({ customer, channel });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    expect(new Date(result.nextAllowedAt).getTime()).toBe(deliveredAt.getTime() + 72 * 3600000);
    const request = mock.__state.rows.review_requests[0];
    if (channel === 'sms') {
      expect(result).toMatchObject({ ok: false, deferred: true });
      expect(request.status).toBe('pending');
      expect(request.scheduled_for).toBeTruthy();
    } else {
      expect(result).toMatchObject({ ok: false, blocked: true, code: 'REVIEW_ASK_SPACING' });
      expect(result.deferred).toBeUndefined();
      expect(request).toBeUndefined();
      expect(mock.__state.rows.review_requests).toEqual([]);
    }
  });

  test('history failure refuses a direct email without promising a queued retry', async () => {
    const customer = { id: 'direct-history', first_name: 'Synthetic', phone: '+12025550101', email: 'synthetic@example.test' };
    const mock = makeMock({ customers: [customer], notification_prefs: [{ customer_id: customer.id, email_enabled: true, review_request: true }] }, { throwSelectWhen: q => q.table === 'sms_log' });
    db.mockImplementation(mock);
    const result = await ReviewService.sendOutreachTouch({ customer, channel: 'email' });
    expect(result).toMatchObject({ blocked: true, code: 'REVIEW_HISTORY_UNAVAILABLE', httpStatus: 503 });
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_requests).toEqual([]);
  });

  // The cleanup delete runs on the SAME database whose outage produced the
  // 503 in the first place, so it fails for the same reason. Throwing here
  // would convert a truthful "try again later" hold into a generic 500 — and
  // on the satisfaction page, into the bare fallback link the hold exists to
  // suppress (Codex #4332 P2).
  test('a cleanup delete that fails twice falls back to suppressing the row instead of leaving it pending forever (codex #4332 P2, r2)', async () => {
    const customer = { id: 'direct-cleanup', first_name: 'Synthetic', phone: '+12025550101', email: 'synthetic@example.test' };
    const mock = makeMock({ customers: [customer], notification_prefs: [{ customer_id: customer.id, email_enabled: true, review_request: true }] },
      { throwSelectWhen: q => q.table === 'sms_log', throwDeleteFor: ['review_requests'] });
    db.mockImplementation(mock);
    const result = await ReviewService.sendOutreachTouch({ customer, channel: 'email' });
    expect(result).toMatchObject({ ok: false, blocked: true, code: 'REVIEW_HISTORY_UNAVAILABLE', httpStatus: 503, channel: 'email' });
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    // Both delete attempts failed (throwDeleteFor) — the fallback plain
    // UPDATE (not a delete, so it survives everything but the DB itself
    // being unreachable) marks the row terminal instead of leaving it
    // 'pending' with no retry owner, accumulating across every future
    // retry that hits the same outage.
    expect(mock.__state.rows.review_requests).toHaveLength(1);
    expect(mock.__state.rows.review_requests[0].status).toBe('suppressed');
  });


  test('a cadence retry releases the PRIOR failed attempt\'s orphaned reservation for the same step (codex #4331 P2)', async () => {
    // Seeds the exact state an earlier ambiguous-outcome pass on this same
    // sequence step leaves behind: the request row marked 'failed' by
    // _applyOutreachSendResult, its sms_log reservation deliberately left
    // 'sending' as 72h ask-spacing evidence rather than released there.
    const customer = { id: 'cadence-retry-1', first_name: 'Ida', last_name: 'V', phone: '+19410000188', nearest_location_id: 'venice' };
    const staleAt = new Date(Date.now() - 3600000);
    const mock = makeMock({
      customers: [customer],
      review_requests: [{
        id: 'prior-failed-1', customer_id: customer.id, status: 'failed', channel: 'sms',
        template_key: 'day0_ask', token: 'prior-tok', sequence_id: 'seq-retry-1', sequence_step: 1,
        created_at: staleAt,
      }],
      sms_log: [{
        id: 'res-prior-1', customer_id: customer.id, direction: 'outbound', status: 'sending',
        message_body: 'Would you leave us a quick review?', to_phone: customer.phone,
        metadata: { review_ask_reservation: true, review_request_id: 'prior-failed-1' },
        created_at: staleAt, updated_at: staleAt,
      }],
    });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: true, deliveryOutcome: 'accepted', auditLogId: 'audit-retry-1' });

    const out = await ReviewService.sendOutreachTouch({
      customer, channel: 'sms', templateId: 'day0_ask',
      sequenceId: 'seq-retry-1', sequenceStep: 1, manageRetryVia: 'sequence',
    });

    expect(out).toMatchObject({ ok: true, sent: true });
    // A fresh row was minted for this retry — the prior one is untouched
    // except for its now-released reservation.
    expect(mock.__state.rows.review_requests).toHaveLength(2);
    expect(mock.__state.rows.review_requests.find(r => r.id === 'prior-failed-1').status).toBe('failed');
    // No orphaned reservation remains for EITHER request: the prior one was
    // released by this retry, and the new one's own reservation was
    // released on acceptance by the ordinary accepted-send bookkeeping.
    const stillSending = mock.__state.rows.sms_log.filter(r => r.status === 'sending');
    expect(stillSending).toHaveLength(0);
    expect(mock.__state.rows.sms_log.some(r => r.id === 'res-prior-1')).toBe(false);
  });

  test('a prior-reservation release that throws once is retried and released, not abandoned (codex #4331 P2, r2)', async () => {
    const customer = { id: 'cadence-retry-2', first_name: 'Ida', phone: '+19410000189', nearest_location_id: 'venice' };
    const staleAt = new Date(Date.now() - 3600000);
    const mock = makeMock({
      customers: [customer],
      review_requests: [{
        id: 'prior-failed-2', customer_id: customer.id, status: 'failed', channel: 'sms',
        template_key: 'day0_ask', token: 'prior-tok-2', sequence_id: 'seq-retry-2', sequence_step: 1,
        created_at: staleAt,
      }],
      sms_log: [{
        id: 'res-prior-2', customer_id: customer.id, direction: 'outbound', status: 'sending',
        message_body: 'Would you leave us a quick review?', to_phone: customer.phone,
        metadata: { review_ask_reservation: true, review_request_id: 'prior-failed-2' },
        created_at: staleAt, updated_at: staleAt,
      }],
    });
    // The FIRST sms_log delete in this whole run is the prior reservation's
    // release (sendOutreachTouch's cleanup runs before this attempt's own
    // reservation even exists) — throw only on it, so the retry (the
    // second attempt on the SAME delete) is what's actually verified.
    let delCalls = 0;
    db.mockImplementation((tbl) => {
      const q = mock(tbl);
      if (String(tbl).split(/\s+as\s+/i)[0] === 'sms_log') {
        const realDel = q.del.bind(q);
        q.del = async () => {
          delCalls += 1;
          if (delCalls === 1) throw new Error('transient pg blip on release');
          return realDel();
        };
      }
      return q;
    });
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: true, deliveryOutcome: 'accepted', auditLogId: 'audit-retry-2' });

    const out = await ReviewService.sendOutreachTouch({
      customer, channel: 'sms', templateId: 'day0_ask',
      sequenceId: 'seq-retry-2', sequenceStep: 1, manageRetryVia: 'sequence',
    });

    expect(out).toMatchObject({ ok: true, sent: true });
    expect(delCalls).toBeGreaterThanOrEqual(2);
    // Released on retry — no orphan, and never marked release_pending
    // since the retry itself succeeded.
    expect(mock.__state.rows.sms_log.some(r => r.id === 'res-prior-2')).toBe(false);
    expect(mock.__state.rows.sms_log.filter(r => r.status === 'sending')).toHaveLength(0);
  });

  test('a prior-reservation release that fails twice is marked release_pending, and the stranded-send sweep finishes it (codex #4331 P2, r2)', async () => {
    const customer = { id: 'cadence-retry-3', first_name: 'Ida', phone: '+19410000190', nearest_location_id: 'venice' };
    const staleAt = new Date(Date.now() - 3600000);
    const mock = makeMock({
      customers: [customer],
      review_requests: [{
        id: 'prior-failed-3', customer_id: customer.id, status: 'failed', channel: 'sms',
        template_key: 'day0_ask', token: 'prior-tok-3', sequence_id: 'seq-retry-3', sequence_step: 1,
        created_at: staleAt,
      }],
      sms_log: [{
        id: 'res-prior-3', customer_id: customer.id, direction: 'outbound', status: 'sending',
        message_body: 'Would you leave us a quick review?', to_phone: customer.phone,
        metadata: { review_ask_reservation: true, review_request_id: 'prior-failed-3' },
        created_at: staleAt, updated_at: staleAt,
      }],
    });
    // Every sms_log delete in this run is stampWithRetry's own attempt +
    // retry on the PRIOR reservation's release — an uncertain send outcome
    // below never releases the NEW row's own reservation (kept live as
    // spacing evidence by design), so nothing else calls .del() here and
    // the shared mock's coarse {status,customer_id} filtering (it ignores
    // the review_request_id predicate) can't collide two reservations for
    // the same customer together.
    let delCalls = 0;
    db.mockImplementation((tbl) => {
      const q = mock(tbl);
      if (String(tbl).split(/\s+as\s+/i)[0] === 'sms_log') {
        q.del = async () => {
          delCalls += 1;
          throw new Error('transient pg blip on release');
        };
      }
      return q;
    });
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE' });

    const out = await ReviewService.sendOutreachTouch({
      customer, channel: 'sms', templateId: 'day0_ask',
      sequenceId: 'seq-retry-3', sequenceStep: 1, manageRetryVia: 'sequence',
    });

    expect(out).toMatchObject({ ok: false, deferred: true, reason: 'provider_uncertain' });
    expect(delCalls).toBe(2); // stampWithRetry's one attempt plus its one retry, then it gives up
    const priorReservation = mock.__state.rows.sms_log.find(r => r.id === 'res-prior-3');
    expect(priorReservation).toBeTruthy();
    expect(priorReservation.status).toBe('sending');
    const meta = typeof priorReservation.metadata === 'string' ? JSON.parse(priorReservation.metadata) : priorReservation.metadata;
    expect(meta).toMatchObject({ release_pending: true, review_request_id: 'prior-failed-3' });

    // The sweep runs later (no more forced failures) and finishes what the
    // inline retry could not.
    db.mockImplementation(mock);
    const released = await require('../services/messaging/review-ask-reservation').releasePending();
    expect(released).toBe(1);
    expect(mock.__state.rows.sms_log.some(r => r.id === 'res-prior-3')).toBe(false);
  });


  test('persistedReviewRetryAt distinguishes a genuinely missing schedule from a verification read failure (codex #4331 P2)', async () => {
    const { persistedReviewRetryAt } = ReviewService.__private;
    const at = new Date(Date.now() + 5 * 60000);
    const mock = makeMock({
      review_requests: [
        { id: 'prat-missing', status: 'pending', scheduled_for: null },
        { id: 'prat-present', status: 'pending', scheduled_for: at },
      ],
    });
    db.mockImplementation(mock);

    // Confirmed missing: the read SUCCEEDS and genuinely finds nothing —
    // resolves to null, does not throw.
    await expect(persistedReviewRetryAt('prat-missing')).resolves.toBeNull();
    // A real persisted schedule resolves to it.
    await expect(persistedReviewRetryAt('prat-present')).resolves.toEqual(at);

    // Verification UNAVAILABLE (a transient read error) — the row may
    // still be exactly as written; only its confirmation failed. Must
    // THROW rather than collapse into the same null a confirmed-missing
    // row returns, so a caller with a third "nothing is queued" branch
    // (sendGatedAsk) can't mistake one for the other. .first() resolves
    // directly in this file's mock (bypassing its then()-based
    // throwSelectWhen hook), so the read is broken directly here instead.
    db.mockImplementation((tbl) => {
      const q = mock(tbl);
      if (String(tbl).split(/\s+as\s+/i)[0] === 'review_requests') {
        const realFirst = q.first.bind(q);
        q.first = async (...args) => {
          if (q.notNull.includes('scheduled_for')) throw new Error('pg connection reset');
          return realFirst(...args);
        };
      }
      return q;
    });
    await expect(persistedReviewRetryAt('prat-present')).rejects.toThrow();
  });


  test('direct SMS holds the lock through provider acceptance and the durable stamp', async () => {
    const customer = { id: 'direct-lock', first_name: 'Synthetic', phone: '+12025550101' };
    let stampHeld = false;
    const mock = makeMock({ customers: [customer] }, { onUpdate: (table, patch) => {
      if (table === 'review_requests' && patch.sms_sent_at) stampHeld = global.__reviewLockHeld.has('review-send:direct-lock');
    } });
    db.mockImplementation(mock);
    let entered, finish;
    const started = new Promise(resolve => { entered = resolve; });
    const wait = new Promise(resolve => { finish = resolve; });
    mockSendCustomerMessage.mockImplementationOnce(async () => { entered(); await wait; return { sent: true, deliveryOutcome: 'accepted' }; });
    const first = ReviewService.sendOutreachTouch({ customer, channel: 'sms' });
    try {
      await started;
      const second = await require('../services/review-ask-dispatch').dispatchReviewAsk(customer.id, () => { throw new Error('must not dispatch'); });
      expect(second.code).toBe('REVIEW_SEND_BUSY');
    } finally { finish(); }
    expect(await first).toMatchObject({ ok: true, sent: true });
    expect(stampHeld).toBe(true);
    expect(global.__reviewLockHeld.has('review-send:direct-lock')).toBe(false);
  });

  test.each([
    ['explicit uncertainty', 'uncertain'],
    ['a missing outcome', undefined],
  ])('direct SMS with %s blocks another ask and leaves no confirmed delivery timestamp', async (_label, deliveryOutcome) => {
    const customer = { id: 'direct-uncertain', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'bradenton' };
    const mock = makeMock({ customers: [customer] });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, ...(deliveryOutcome ? { deliveryOutcome } : {}), retryable: true, code: 'PROVIDER_FAILURE' });

    const first = await ReviewService.sendOutreachTouch({ customer, channel: 'sms' });
    const second = await ReviewService.sendOutreachTouch({ customer, channel: 'sms' });

    expect(first).toMatchObject({ ok: false, deferred: true, reason: 'provider_uncertain' });
    expect(new Date(first.nextAllowedAt).getTime()).toBeGreaterThanOrEqual(Date.now() + 72 * 3600000 - 1000);
    expect(second).toMatchObject({ ok: false, deferred: true, code: 'REVIEW_ASK_SPACING' });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    const firstRequest = mock.__state.rows.review_requests[0];
    expect(firstRequest.sms_sent_at).toBeUndefined();
    expect(firstRequest.sent_at).toBeUndefined();
    const reservation = mock.__state.rows.sms_log[0];
    expect(reservation.status).toBe('sending');
    expect(JSON.parse(reservation.metadata).review_request_id).toBe(firstRequest.id);
  });
});


describe('legacy follow-up delivery spacing', () => {
  function setup({ ageHours = 80, manualAt = null, onUpdate, throwSelectWhen } = {}) {
    const customer = { id: 'legacy-lock', first_name: 'Synthetic', phone: '+12025550101' };
    const request = { id: 'legacy-row', customer_id: customer.id, status: 'sent', followup_sent: false,
      sms_sent_at: new Date(Date.now() - ageHours * 3600000), score: null, rated_at: null };
    const mock = makeMock({ customers: [customer], review_requests: [request], sms_log: manualAt ? [{
      customer_id: customer.id, direction: 'outbound', status: 'sent', message_body: 'Please leave a review.', created_at: manualAt,
    }] : [] }, { onUpdate, throwSelectWhen });
    db.mockImplementation(mock);
    mockSendCustomerMessage.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-legacy' });
    mockRenderSmsTemplate.mockResolvedValue('Please leave a Google review: https://g.page/r/example/review');
    return { mock, request };
  }

  test.each([24, 71.99])('does not dispatch only %s hours after the original delivery', async ageHours => {
    setup({ ageHours });
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a recent staff ask holds an otherwise due follow-up', async () => {
    setup({ manualAt: new Date(Date.now() - 3600000) });
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('twenty spacing-held customers leave room for later customers on the next tick', async () => {
    const { mock, request } = setup({ manualAt: new Date(Date.now() - 3600000) });
    const rows = mock.__state.rows;
    for (let i = 1; i < 21; i++) {
      const customerId = `batch-${i}`;
      rows.customers.push({ ...rows.customers[0], id: customerId });
      rows.review_requests.push({ ...request, id: `row-${i}`, customer_id: customerId });
      if (i < 20) rows.sms_log.push({ ...rows.sms_log[0], customer_id: customerId });
    }
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(rows.review_requests.slice(0, 20).every(r => r.followup_next_attempt_at > new Date())).toBe(true);
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 1 });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage.mock.calls[0][0].customerId).toBe('batch-20');
    // The held row becomes eligible again when the retry and spacing floor expire.
    rows.review_requests[0].followup_next_attempt_at = new Date(Date.now() - 1);
    rows.sms_log[0].created_at = new Date(Date.now() - 73 * 3600000);
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 1 });
  });

  test('unavailable history leaves the follow-up for a later worker tick', async () => {
    const { request } = setup({ throwSelectWhen: q => q.table === 'sms_log' });
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(request.followup_sent).toBe(false);
  });

  test.each([false, true])('accepted follow-up is stamped under lock, including provider audit throws (%s)', async throws => {
    let stampedUnderLock = false;
    const { request } = setup({ onUpdate: (table, patch) => {
      if (table === 'review_requests' && patch.followup_delivered_at) stampedUnderLock = global.__reviewLockHeld.has('review-send:legacy-lock');
    } });
    if (throws) mockSendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit failed'), { providerOutcome: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-legacy' } }));
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 1 });
    expect(stampedUnderLock).toBe(true);
    expect(request.followup_delivered_at).toBeInstanceOf(Date);
    expect(request.sent_at).toBeUndefined(); // Do not clear an owed Both email leg.
    const dispatch = jest.fn();
    expect(await require('../services/review-ask-dispatch').dispatchReviewAsk(request.customer_id, dispatch))
      .toMatchObject({ code: 'REVIEW_ASK_SPACING' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  test('a lost accepted-delivery stamp stays durably handled and reports reconciliation needed', async () => {
    const { request } = setup({ onUpdate: (table, patch) => {
      if (table === 'review_requests' && patch.followup_delivered_at) throw new Error('delivery stamp unavailable');
    } });
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0, unrecordedDeliveries: 1 });
    expect(request.followup_sent).toBe(true);
    expect(request.followup_delivered_at).toBeUndefined();
    expect(request.followup_reserved_at).toBeInstanceOf(Date);
    const other = jest.fn();
    expect(await require('../services/review-ask-dispatch').dispatchReviewAsk(request.customer_id, other)).toMatchObject({ code: 'REVIEW_ASK_SPACING' });
    expect(other).not.toHaveBeenCalled();
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])('a definite retryable refusal reopens the reserved follow-up, including audit throws (%s)', async auditThrows => {
    const { request } = setup();
    const outcome = { sent: false, deliveryOutcome: 'not_sent', retryable: true, code: 'PROVIDER_RETRY' };
    if (auditThrows) mockSendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit failed'), { providerOutcome: outcome }));
    else mockSendCustomerMessage.mockResolvedValueOnce(outcome);
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(request.followup_sent).toBe(false);
    expect(request.followup_reserved_at).toBeNull();
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 1 });
  });

  test('retries the reservation release once after a transient DB error on definite non-delivery (codex #4333 P2)', async () => {
    let attempts = 0;
    const { request } = setup({ onUpdate: (table, patch) => {
      if (table === 'review_requests' && patch.followup_sent === false) {
        attempts++;
        if (attempts === 1) throw new Error('connection terminated');
      }
    } });
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', retryable: true, code: 'PROVIDER_RETRY' });

    // The first release attempt threw; the retry inside stampWithRetry
    // recovered it, so nothing is reported lost and the row is reopened.
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(attempts).toBe(2);
    expect(request.followup_sent).toBe(false);
    expect(request.followup_reserved_at).toBeNull();
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 1 });
  });

  test('a lost reservation-release write is reported, not silently stranded, on definite non-delivery (codex #4333 P2)', async () => {
    const { request } = setup({ onUpdate: (table, patch) => {
      if (table === 'review_requests' && patch.followup_sent === false) throw new Error('connection terminated');
    } });
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', retryable: true, code: 'PROVIDER_RETRY' });

    // Both attempts failed: the row stays stamped followup_sent=true (the
    // pre-provider reservation) even though no SMS was ever sent — exactly
    // the silent-loss the finding calls out — but it is now surfaced via
    // unrecordedReleases instead of vanishing from every future eligibility
    // scan unreported.
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0, unrecordedReleases: 1 });
    expect(request.followup_sent).toBe(true);
    expect(request.followup_reserved_at).toBeInstanceOf(Date);
  });

  test.each([false, true])('an uncertain follow-up result keeps its reservation and cannot resend (%s)', async auditThrows => {
    const { request } = setup();
    const outcome = { sent: false, deliveryOutcome: 'uncertain', retryable: true, code: 'PROVIDER_RETRY' };
    if (auditThrows) mockSendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit failed'), { providerOutcome: outcome }));
    else mockSendCustomerMessage.mockResolvedValueOnce(outcome);

    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0, suppressed: 0 });
    expect(request.followup_sent).toBe(true);
    expect(request.followup_sent_at).toBeInstanceOf(Date);
    expect(request.followup_reserved_at).toBeInstanceOf(Date);
    expect(request.followup_delivered_at).toBeUndefined();
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('another worker cannot send the follow-up during provider dispatch', async () => {
    setup();
    let entered, finish;
    const started = new Promise(resolve => { entered = resolve; });
    const wait = new Promise(resolve => { finish = resolve; });
    mockSendCustomerMessage.mockImplementationOnce(async () => { entered(); await wait; return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-legacy' }; });
    const first = ReviewService.processFollowups();
    try {
      await started;
      expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    } finally { finish(); }
    expect(await first).toMatchObject({ sent: 1 });
  });

  test.each(['gate-blocked', 'template-disabled', 'owner-silence'])('suppressed follow-up releases spacing without delivery: %s', async providerMessageId => {
    const { request } = setup();
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: true, deliveryOutcome: 'not_sent', providerMessageId });
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0, suppressed: 1 });
    expect(request.followup_reserved_at).toBeNull();
    expect(request.followup_delivered_at).toBeUndefined();
    expect(await require('../services/review-ask-history').lastDeliveredAskAt(request.customer_id)).toEqual(request.sms_sent_at);
  });

  test('suppression is not a delivered ask timestamp', async () => {
    const { request } = setup();
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'not_sent', blocked: true, code: 'PURPOSE_OPTED_OUT' });
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0, suppressed: 1 });
    expect(request.followup_sent_at).toBeInstanceOf(Date);
    expect(request.followup_delivered_at).toBeUndefined();
    expect(await require('../services/review-ask-history').lastDeliveredAskAt(request.customer_id)).toEqual(request.sms_sent_at);
  });
});

test.each([false, true])('failed approval persistence parks an existing scheduled row, or reports parking failure (%s)', async parkingFails => {
  let parkedUnderLock = false;
  const mock = makeMock({
    customers: [{ id: 'pin-failure', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'bradenton' }],
    review_requests: [{ id: 'queued-pin', customer_id: 'pin-failure', service_record_id: 'pin-service', token: 'pin-token',
      status: 'pending', scheduled_for: new Date(Date.now() - 60000), approved_phone: null }],
  }, { onUpdate: (table, patch) => {
    if (table !== 'review_requests') return;
    if (patch.approved_phone) throw new Error('pin write unavailable');
    if (patch.status === 'suppressed') {
      parkedUnderLock = global.__reviewLockHeld.has('review-send:pin-failure');
      if (parkingFails) throw new Error('parking unavailable');
    }
  } });
  db.mockImplementation(mock);
  const gate = jest.spyOn(ReviewService, 'checkUnscheduledAskGates').mockResolvedValue({ allowed: true });
  try {
    await expect(ReviewService.create({ customerId: 'pin-failure', serviceRecordId: 'pin-service',
      triggeredBy: 'admin', expectedPhone: '+12025550101' }))
      .rejects.toThrow(parkingFails ? /parking the queued ask FAILED/ : /queued ask was parked/);
  } finally { gate.mockRestore(); }
  expect(parkedUnderLock).toBe(true);
  expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  expect(mock.__state.rows.review_requests[0].status).toBe(parkingFails ? 'pending' : 'suppressed');
  if (!parkingFails) {
    mock.__state.rows.customers[0].phone = '+12025550999';
    await ReviewService.processScheduled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  }
});


test('failed approval persistence removes a newly created unsent request so a fresh retry can proceed', async () => {
  let failPin = true;
  const mock = makeMock({
    customers: [{ id: 'fresh-pin', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'bradenton' }],
  }, { onUpdate: (table, patch) => {
    if (table === 'review_requests' && patch.approved_phone && failPin) throw new Error('pin write unavailable');
  } });
  db.mockImplementation(mock);
  const gate = jest.spyOn(ReviewService, 'checkUnscheduledAskGates').mockResolvedValue({ allowed: true });
  const args = { customerId: 'fresh-pin', triggeredBy: 'admin', expectedPhone: '+12025550101' };
  try {
    await expect(ReviewService.create(args)).rejects.toMatchObject({ code: 'approved_phone_persistence_failed' });
    expect(mock.__state.rows.review_requests).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    failPin = false;
    await ReviewService.create(args);
    expect(mock.__state.rows.review_requests).toHaveLength(1);
    expect(mock.__state.rows.review_requests[0]).toMatchObject({ approved_phone: '+12025550101' });
    expect(mock.__state.rows.review_requests[0].status).not.toBe('suppressed');
  } finally { gate.mockRestore(); }
});


test.each(['scheduled', 'failed', 'blocked', 'canceled', 'cancelled', 'undelivered'])('recovered %s reservations hold spacing without becoming confirmed staff asks', async status => {
  const at = new Date();
  const query = { where: jest.fn(() => query), whereRaw: jest.fn(() => query), whereNotNull: jest.fn(() => query), orderBy: jest.fn(() => query),
    select: jest.fn(async () => [{ status, created_at: at, updated_at: at, message_body: 'Please leave a Google review.', metadata: { review_ask_reservation: true } }]) };
  db.mockImplementation(() => query);
  const history = require('../services/review-ask-history');
  expect(await history.lastManualAskAt('recovered-reservation', { since: at })).toEqual(at);
  expect(await history.lastManualAskAt('recovered-reservation', { since: at, includeReservations: false })).toBeNull();
});


test('failed spacing-retry persistence removes only the newly created unsent request', async () => {
  let failRetryWrite = true;
  const mock = makeMock({
    customers: [{ id: 'fresh-spacing', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'bradenton' }],
    sms_log: [{ id: 'manual-ask', customer_id: 'fresh-spacing', direction: 'outbound', status: 'sent',
      message_body: 'Please leave a Google review.', created_at: new Date() }],
  }, { onUpdate: (table, patch) => {
    if (table === 'review_requests' && patch.scheduled_for && failRetryWrite) throw new Error('retry write unavailable');
  } });
  db.mockImplementation(mock);
  const gate = jest.spyOn(ReviewService, 'checkUnscheduledAskGates').mockResolvedValue({ allowed: true });
  const args = { customerId: 'fresh-spacing', triggeredBy: 'admin' };
  try {
    await expect(ReviewService.create(args)).rejects.toMatchObject({ code: 'review_retry_persistence_failed' });
    expect(mock.__state.rows.review_requests).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    failRetryWrite = false;
    const retried = await ReviewService.create(args);
    expect(retried.sendOutcome).toMatchObject({ sent: false, deferred: 'spacing' });
    expect(mock.__state.rows.review_requests).toHaveLength(1);
    expect(mock.__state.rows.review_requests[0].scheduled_for).toBeInstanceOf(Date);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  } finally { gate.mockRestore(); }
});


test('failed spacing-retry persistence never deletes an existing queued request', async () => {
  const queued = { id: 'existing-spacing', customer_id: 'existing-spacing-customer', service_record_id: 'existing-service',
    status: 'pending', scheduled_for: new Date(Date.now() - 60000), token: 'existing-token', created_at: new Date() };
  const mock = makeMock({
    customers: [{ id: 'existing-spacing-customer', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'bradenton' }],
    review_requests: [queued],
    sms_log: [{ id: 'manual-ask', customer_id: 'existing-spacing-customer', direction: 'outbound', status: 'sent',
      message_body: 'Please leave a Google review.', created_at: new Date() }],
  }, { onUpdate: (table, patch) => {
    if (table === 'review_requests' && patch.scheduled_for) throw new Error('retry write unavailable');
  } });
  db.mockImplementation(mock);

  await expect(ReviewService.create({ customerId: 'existing-spacing-customer', serviceRecordId: 'existing-service', triggeredBy: 'admin' }))
    .rejects.toMatchObject({ code: 'review_retry_persistence_failed' });
  expect(mock.__state.rows.review_requests).toEqual([queued]);
  expect(mockSendCustomerMessage).not.toHaveBeenCalled();
});


test('a held email deletes its minted short code together with the pending request', async () => {
  const customer = { id: 'held-email-code', first_name: 'Synthetic', phone: '+12025550101', email: 'synthetic@example.test' };
  const mock = makeMock({ customers: [customer], short_codes: [],
    notification_prefs: [{ customer_id: customer.id, email_enabled: true, review_request: true }] },
  { throwSelectWhen: q => q.table === 'sms_log' });
  db.mockImplementation(mock);
  require('../services/short-url').shortenOrPassthrough.mockImplementationOnce(async (url, options) => {
    mock.__state.rows.short_codes.push({ kind: options.kind, entity_type: options.entityType, entity_id: String(options.entityId), code: 'held-code' });
    return 'https://portal.test/l/held-code';
  });
  const result = await ReviewService.sendOutreachTouch({ customer, channel: 'email' });
  expect(result).toMatchObject({ blocked: true, code: 'REVIEW_HISTORY_UNAVAILABLE' });
  expect(mock.__state.rows.review_requests).toEqual([]);
  expect(mock.__state.rows.short_codes).toEqual([]);
  expect(mockEmailSendTemplate).not.toHaveBeenCalled();
});

test('a queued SMS retry renews its expired unsent review link before provider handoff', async () => {
  const customer = { id: 'expired-retry', first_name: 'Synthetic', phone: '+12025550101', nearest_location_id: 'venice' };
  const expired = new Date(Date.now() - 86400000);
  const mock = makeMock({ customers: [customer], review_requests: [{ id: 'expired-ask', customer_id: customer.id,
    status: 'pending', channel: 'sms', template_key: 'friendly_ask', location_id: 'venice', token: 'expired-token', expires_at: expired,
    scheduled_for: new Date(Date.now() - 60000), created_at: new Date(Date.now() - 15 * 86400000) }] });
  db.mockImplementation(mock);
  const before = Date.now();
  mockSendCustomerMessage.mockImplementationOnce(async () => {
    expect(new Date(mock.__state.rows.review_requests[0].expires_at).getTime()).toBeGreaterThanOrEqual(before + 14 * 86400000);
    return { sent: true, deliveryOutcome: 'accepted' };
  });
  await ReviewService.sendSMS('expired-ask');
  expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  expect(mock.__state.rows.review_requests[0].sms_sent_at).toBeTruthy();
});

// Send-time suppression (owner ruling 2026-09-29): once a customer taps a
// tracked review link (review_requests.redirected_at) every sender re-checks
// it at the moment its ask would leave — inside the review-send lock — so a
// state the /go stop cannot see or reach (a redeeming cadence that later
// starts, a stranded 'sending' row released to the scheduler, an uncertain
// summary that enrolls after recovery) still sends nothing.
describe('send-time click guard (services/review-click-guard.js)', () => {
  // This block pins the visit-anchored guard on its own: the 180-day tap pause (its own describe, below) is stood in
  // for, so an older tap does not pause the automatic asks these cases expect to go.
  const pauseSpies = [];
  beforeEach(() => {
    const ClickGuard = require('../services/review-click-guard');
    pauseSpies.push(jest.spyOn(ClickGuard, 'tapPauseForRequest').mockResolvedValue(false), jest.spyOn(ClickGuard, 'tapPauseActive').mockResolvedValue(false));
  });
  afterEach(() => { while (pauseSpies.length) pauseSpies.pop().mockRestore(); });
  const VISIT = new Date(Date.now() - 4 * 86400000);
  const CLICKED = new Date(Date.now() - 2 * 86400000);
  const customer = { id: 'clk-1', first_name: 'Pat', last_name: 'Lee', phone: '+19410000901', nearest_location_id: 'venice' };
  const record = { id: 'rec-clk', customer_id: 'clk-1', service_date: VISIT.toISOString().slice(0, 10) };
  // A tracked click on ANOTHER row of the customer (no sequence linkage), after the visit.
  const click = (over = {}) => ({ id: 'rr-clicked', customer_id: 'clk-1', channel: 'sms', status: 'opened', sms_sent_at: VISIT, token: 'tclk', redirected_at: CLICKED, followup_sent: true, ...over });
  const plan = JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 3, channel: 'sms', templateKey: 'soft_reminder' }]);
  const dueSequence = (over = {}) => ({
    id: 'seq-clk', customer_id: 'clk-1', status: 'active', current_step: 0, touches_sent: 0, plan,
    service_record_id: 'rec-clk', started_at: VISIT, next_run_at: new Date(Date.now() - 60000), ...over,
  });
  const queuedAsk = (over = {}) => ({
    id: 'rr-queued', customer_id: 'clk-1', channel: 'sms', status: 'pending', template_key: 'day0_ask', token: 'tq', location_id: 'venice',
    scheduled_for: new Date(Date.now() - 60000), created_at: new Date(Date.now() - 3 * 86400000), triggered_by: 'auto',
    service_record_id: 'rec-clk', ...over,
  });

  test('a cadence step after the click is suppressed at send time: nothing reaches the provider, the cadence stops as clicked', async () => {
    const mock = makeMock({ customers: [customer], service_records: [record], review_sequences: [dueSequence({ current_step: 1, touches_sent: 1 })], review_requests: [click({ sms_sent_at: null })] });
    db.mockImplementation(mock);
    const out = await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });
  });

  test('a cadence that only STARTS after the click (a redeeming lease redeemed later) is suppressed at its very first touch', async () => {
    const mock = makeMock({ customers: [customer], service_records: [record], review_sequences: [dueSequence()], review_requests: [click({ sms_sent_at: null })] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });
    expect(mock.__state.rows.review_requests).toHaveLength(1); // no new touch row was minted
  });

  test('a REDEEMING lease that the sweep really redeems later starts a cadence whose first touch is suppressed (nothing sent, no touch minted)', async () => {
    const mock = makeMock({
      customers: [customer], service_records: [record], review_requests: [click({ sms_sent_at: null })],
      review_sequences: [{
        id: 'seq-lease', customer_id: 'clk-1', status: 'redeeming', plan, current_step: 0, service_record_id: 'rec-clk',
        started_at: new Date(Date.now() - 3600000), completed_at: new Date(Date.now() - 3600000), updated_at: new Date(Date.now() - 20 * 60000), next_run_at: null,
      }],
    });
    db.mockImplementation(mock);
    const out = await ReviewService.processReviewSequences(); // the sweep redeems the lease, then the due step runs
    expect(out.redeemed).toBe(1);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_requests).toHaveLength(1);
    expect(mock.__state.rows.review_sequences.map((r) => [r.id !== 'seq-lease', r.status, r.stop_reason])).toEqual([[true, 'stopped', 'clicked']]);
  });

  test('an ADMIN-started cadence (no visit ids) anchors at its own start: a later click on an older unrelated link suppresses its next touch even when no stop ran', async () => {
    const STARTED = new Date(Date.now() - 3 * 86400000);
    // The click is on an older, unrelated request (not linked to the cadence); no stopFutureAsks ran.
    const unrelated = click({ id: 'rr-old', service_record_id: null, sms_sent_at: new Date(Date.now() - 30 * 86400000), redirected_at: CLICKED });
    const adminSeq = dueSequence({ id: 'seq-admin', service_record_id: null, created_at: STARTED, started_at: STARTED, current_step: 1, touches_sent: 1 });
    const mock = makeMock({ customers: [customer], review_sequences: [adminSeq], review_requests: [unrelated] });
    db.mockImplementation(mock);
    const out = await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });
  });

  test('control: an admin-started cadence is NOT suppressed by a click from before it started', async () => {
    const STARTED = new Date(Date.now() - 1 * 86400000); // after CLICKED (2 days ago)
    const adminSeq = dueSequence({ id: 'seq-admin2', service_record_id: null, created_at: STARTED, started_at: STARTED, current_step: 1, touches_sent: 1 });
    const mock = makeMock({ customers: [customer], review_sequences: [adminSeq], review_requests: [click({ id: 'rr-old2', service_record_id: null })] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mock.__state.rows.review_sequences[0].stop_reason).not.toBe('clicked');
  });

  test('a queued ask released back to the scheduler (a stranded send, an uncertain summary that enrolled later) is suppressed by processScheduled', async () => {
    const mock = makeMock({ customers: [customer], service_records: [record], review_requests: [click(), queuedAsk()] });
    db.mockImplementation(mock);
    const out = await ReviewService.processScheduled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
    expect(mock.__state.rows.review_requests.find((r) => r.id === 'rr-queued').status).toBe('suppressed');
  });

  test('the Day-3 text follow-up is suppressed and marked handled', async () => {
    const delivered = { id: 'rr-fu', customer_id: 'clk-1', status: 'sent', channel: 'sms', followup_sent: false, sms_sent_at: new Date(Date.now() - 80 * 3600000), service_record_id: 'rec-clk', score: null, rated_at: null, token: 'tfu' };
    const mock = makeMock({ customers: [customer], service_records: [record], review_requests: [click({ id: 'rr-other', redirected_at: new Date(Date.now() - 3600000) }), delivered] });
    db.mockImplementation(mock);
    await ReviewService.processFollowups();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_requests.find((r) => r.id === 'rr-fu')).toMatchObject({ followup_sent: true });
  });

  test('a manual retry on a delivered same-service row reports the tap instead of handing its URL back (Codex #5367 r8 P2)', async () => {
    const delivered = () => ({ id: 'rr-tech', customer_id: 'clk-1', status: 'sent', channel: 'sms', template_key: 'day0_ask', sms_sent_at: VISIT, service_record_id: 'rec-clk', token: 'ttech', triggered_by: 'tech', created_at: VISIT });
    let mock = makeMock({ customers: [customer], service_records: [record], review_requests: [delivered(), click({ id: 'rr-other' })] });
    db.mockImplementation(mock);
    const clicked = await ReviewService.create({ customerId: 'clk-1', serviceRecordId: 'rec-clk', triggeredBy: 'tech' });
    expect(clicked.sendOutcome).toEqual({ sent: false, failed: 'review_link_clicked', nextAllowedAt: null });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    mock = makeMock({ customers: [customer], service_records: [record], review_requests: [delivered()] });
    db.mockImplementation(mock);
    const untouched = await ReviewService.create({ customerId: 'clk-1', serviceRecordId: 'rec-clk', triggeredBy: 'tech' });
    expect(untouched.id).toBe('rr-tech');
    expect(untouched.sendOutcome).toBeUndefined();
  });

  test('the composer inline email leg is suppressed too', async () => {
    const row = { id: 'rr-inline', customer_id: 'clk-1', status: 'sent', channel: 'sms', sms_sent_at: new Date(Date.now() - 3600000), triggered_by: 'admin', token: 'tin', email_leg_owed_at: new Date(), created_at: new Date(Date.now() - 7200000) };
    const mock = makeMock({ customers: [customer], review_requests: [row, click({ redirected_at: new Date(Date.now() - 600000) })] });
    db.mockImplementation(mock);
    expect(await ReviewService.sendInlineEmailCopy('rr-inline')).toEqual({ sent: false, reason: 'review_link_clicked' });
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
  });

  test('anchoring: a click for an EARLIER visit suppresses nothing for a newer visit, and an operator one-off is only suppressed by a click after it was queued', async () => {
    // Newer visit (today): the old click (2 days ago) predates its date.
    const newer = { id: 'rec-new', customer_id: 'clk-1', service_date: new Date().toISOString().slice(0, 10) };
    let mock = makeMock({ customers: [customer], service_records: [record, newer], review_requests: [click(), queuedAsk({ id: 'rr-new', service_record_id: 'rec-new', created_at: new Date() })] });
    db.mockImplementation(mock);
    expect((await ReviewService.processScheduled()).sent).toBe(1);

    // Operator one-off queued AFTER the click: not suppressed; queued BEFORE it: suppressed.
    mockSendCustomerMessage.mockClear();
    mock = makeMock({ customers: [customer], review_requests: [click(), queuedAsk({ id: 'rr-op-after', triggered_by: 'admin', service_record_id: null, created_at: new Date() })] });
    db.mockImplementation(mock);
    expect((await ReviewService.processScheduled()).sent).toBe(1);
    mockSendCustomerMessage.mockClear();
    mock = makeMock({ customers: [customer], review_requests: [click(), queuedAsk({ id: 'rr-op-before', triggered_by: 'admin', service_record_id: null, created_at: new Date(Date.now() - 3 * 86400000) })] });
    db.mockImplementation(mock);
    expect((await ReviewService.processScheduled()).sent).toBe(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an operator one-off WITH visit ids anchors on the visit, not on its own creation: a click after the visit suppresses it even though the row was minted after the click', async () => {
    const mock = makeMock({ customers: [customer], service_records: [record], review_requests: [click(), queuedAsk({ id: 'rr-op-visit', triggered_by: 'admin', created_at: new Date() })] });
    db.mockImplementation(mock);
    expect((await ReviewService.processScheduled()).sent).toBe(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_requests.find((r) => r.id === 'rr-op-visit').status).toBe('suppressed');
  });

  describe('an operator one-off with NO visit and NO cadence (Quick Links / admin / tech-trigger / IB) anchors on the newest completed visit', () => {
    test('a click after that visit: the touch is refused with review_link_clicked, and sendGatedAsk surfaces it as a blocked outcome with that reason', async () => {
      const mock = makeMock({ customers: [customer], service_records: [{ ...record, status: 'completed' }], review_requests: [click({ sms_sent_at: null })] });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({ customer, channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'admin', manageRetryVia: 'cron' });
      expect(out).toMatchObject({ ok: false, reason: 'review_link_clicked', terminal: true });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const gated = await ReviewService.sendGatedAsk({ customerId: 'clk-1', channel: 'sms', triggeredBy: 'admin' });
      expect(gated).toMatchObject({ outcome: 'blocked', reason: 'review_link_clicked' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    });

    test('a click from BEFORE the newest visit does not suppress a new one-off (control)', async () => {
      const older = click({ sms_sent_at: null, redirected_at: new Date(VISIT.getTime() - 10 * 86400000) });
      const mock = makeMock({ customers: [customer], service_records: [{ ...record, status: 'completed' }], review_requests: [older] });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({ customer, channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'admin', manageRetryVia: 'cron' });
      expect(out).toMatchObject({ ok: true, sent: true });
    });

    test('a manual create() WITHOUT a visit anchors at the newest completed visit: a click after that visit refuses the SMS even though the row is brand new', async () => {
      const mock = makeMock({ customers: [customer], service_records: [{ ...record, status: 'completed' }], review_requests: [click({ sms_sent_at: null })] });
      db.mockImplementation(mock);
      const row = await ReviewService.create({ customerId: 'clk-1', triggeredBy: 'admin', delayMinutes: 0 }).catch((e) => ({ err: e }));
      if (row.err) return expect(row.err.message).not.toBeUndefined(); // a gate refusal precedes the send in this harness
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(row.sendOutcome).toMatchObject({ sent: false, failed: 'review_link_clicked' });
    });

    test('the operator send path reports why: a suppressed create() carries sendOutcome.failed = review_link_clicked', async () => {
      const mock = makeMock({ customers: [customer], service_records: [record], review_requests: [click({ sms_sent_at: null })] });
      db.mockImplementation(mock);
      const row = await ReviewService.create({ customerId: 'clk-1', serviceRecordId: 'rec-clk', triggeredBy: 'admin', delayMinutes: 0 }).catch((e) => ({ err: e }));
      if (row.err) return expect(row.err.message).not.toBeUndefined(); // a gate refusal precedes the send in this harness
      expect(row.sendOutcome).toMatchObject({ sent: false, failed: 'review_link_clicked' });
    });
  });

  test('a cadence whose visit record is GONE anchors at its own start: a click after it began stops it as clicked, a click from before it began does not', async () => {
    const began = new Date(Date.now() - 5 * 86400000);
    const gone = dueSequence({ service_record_id: 'rec-deleted', started_at: began, created_at: began });
    let mock = makeMock({ customers: [customer], review_sequences: [gone], review_requests: [click({ sms_sent_at: null })] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });

    mock = makeMock({ customers: [customer], review_sequences: [dueSequence({ service_record_id: 'rec-deleted', started_at: began, created_at: began })], review_requests: [click({ sms_sent_at: null, redirected_at: new Date(began.getTime() - 86400000) })] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  describe('a visit anchors at its recorded COMPLETION instant, ET midnight only when none is recorded', () => {
    const day = VISIT.toISOString().slice(0, 10);
    const at = (hhmmZ) => new Date(`${day}T${hhmmZ}:00Z`); // EDT: 14:00Z = 10:00 ET
    const visits = () => [
      { id: 'rec-a', customer_id: 'clk-1', status: 'completed', service_date: day, ended_at: at('14:00') }, // 10:00 ET
      { id: 'rec-b', customer_id: 'clk-1', status: 'completed', service_date: day, ended_at: at('20:00') }, // 4:00 PM ET
    ];
    const clickAt = (when) => click({ sms_sent_at: null, redirected_at: when });
    const sent = async (records, clickRow, recordId) => {
      const mock = makeMock({ customers: [customer], service_records: records, review_requests: [clickRow, queuedAsk({ id: `rr-${recordId}`, service_record_id: recordId, created_at: new Date() })] });
      db.mockImplementation(mock);
      mockSendCustomerMessage.mockClear();
      return (await ReviewService.processScheduled()).sent;
    };

    test('two same-day visits: a click BETWEEN them (1 PM) suppresses the first visit\'s ask but not the second\'s; a click after the second (5 PM) suppresses both', async () => {
      expect(await sent(visits(), clickAt(at('17:00')), 'rec-a')).toBe(0);
      expect(await sent(visits(), clickAt(at('17:00')), 'rec-b')).toBe(1);
      expect(await sent(visits(), clickAt(at('21:00')), 'rec-b')).toBe(0);
    });

    test('the operator path agrees: newest visit is the later completion, so a click between the two visits does not suppress a one-off', async () => {
      // (the in-memory harness ignores orderByRaw, so list the later completion first, as the real ORDER BY would)
      const mock = makeMock({ customers: [customer], service_records: visits().reverse(), review_requests: [clickAt(at('17:00'))] });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({ customer, channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'admin', manageRetryVia: 'cron' });
      expect(out).toMatchObject({ ok: true, sent: true });
    });

    test('a visit with NO timestamp still anchors at ET midnight of its date (a click hours after midnight suppresses)', async () => {
      const noStamp = [{ id: 'rec-a', customer_id: 'clk-1', status: 'completed', service_date: day }];
      expect(await sent(noStamp, clickAt(at('06:00')), 'rec-a')).toBe(0); // 2 AM ET of the visit day, after midnight
      expect(await sent(noStamp, clickAt(new Date(at('04:00').getTime() - 1)), 'rec-a')).toBe(1); // 11:59 PM ET the evening before
    });

    test('a completed record with NO ended_at takes its LINKED scheduled visit\'s completion instant before the date fallback: a morning click before check-out does not suppress, one after does', async () => {
      const rec = [{ id: 'rec-a', customer_id: 'clk-1', status: 'completed', service_date: day, scheduled_service_id: 'ss-r' }];
      const withVisit = () => makeMock({
        customers: [customer], service_records: rec,
        scheduled_services: [{ id: 'ss-r', customer_id: 'clk-1', status: 'completed', scheduled_date: day, check_out_time: at('20:00') }], // 4 PM ET
        review_requests: [], sms_log: [],
      });
      for (const [clickWhen, expected] of [[at('12:00'), 1], [at('21:00'), 0]]) {
        const mock = withVisit();
        mock.__state.rows.review_requests.push(clickAt(clickWhen), queuedAsk({ id: 'rr-a', service_record_id: 'rec-a', created_at: new Date() }));
        db.mockImplementation(mock);
        mockSendCustomerMessage.mockClear();
        expect((await ReviewService.processScheduled()).sent).toBe(expected);
      }
    });

    test('a scheduled visit anchors at its check-out / completion stamp', async () => {
      const mock = makeMock({
        customers: [customer],
        scheduled_services: [{ id: 'ss-2', customer_id: 'clk-1', status: 'completed', scheduled_date: day, check_out_time: at('20:00') }],
        review_requests: [clickAt(at('17:00'))],
      });
      db.mockImplementation(mock);
      const out = await ReviewService.sendOutreachTouch({ customer, channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'admin', manageRetryVia: 'cron' });
      expect(out).toMatchObject({ ok: true, sent: true }); // the click predates the visit's 4 PM completion
    });
  });

  test('a completed visit with NO service record (scheduled_services only) anchors an operator one-off: a click after it suppresses, a click from before it does not', async () => {
    const visit = { id: 'ss-1', customer_id: 'clk-1', status: 'completed', scheduled_date: VISIT.toISOString().slice(0, 10) };
    let mock = makeMock({ customers: [customer], scheduled_services: [visit], review_requests: [click({ sms_sent_at: null })] });
    db.mockImplementation(mock);
    let out = await ReviewService.sendOutreachTouch({ customer, channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'admin', manageRetryVia: 'cron' });
    expect(out).toMatchObject({ ok: false, reason: 'review_link_clicked', terminal: true });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    mock = makeMock({ customers: [customer], scheduled_services: [visit], review_requests: [click({ sms_sent_at: null, redirected_at: new Date(VISIT.getTime() - 10 * 86400000) })] });
    db.mockImplementation(mock);
    out = await ReviewService.sendOutreachTouch({ customer, channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'admin', manageRetryVia: 'cron' });
    expect(out).toMatchObject({ ok: true, sent: true });
  });

  describe('a click ends link-bearing ASKS, never private no-link check-ins', () => {
    const askThenCheckin = JSON.stringify([
      { day: 0, channel: 'sms', templateKey: 'friendly_ask' },
      { day: 3, channel: 'sms', templateKey: 'resolution_check' },
      { day: 8, channel: 'sms', templateKey: 'soft_reminder' },
    ]);
    const runDue = async (mock) => { mock.__state.rows.review_sequences[0].next_run_at = new Date(Date.now() - 60000); return ReviewService.processReviewSequences(); };

    test('a direct check-in touch after a click still sends (the guard applies to asks only)', async () => {
      db.mockImplementation(makeMock({ customers: [customer], service_records: [{ ...record, status: 'completed' }], review_requests: [click({ sms_sent_at: null })] }));
      const out = await ReviewService.sendOutreachTouch({ customer, channel: 'sms', templateId: 'resolution_check', triggeredBy: 'admin', manageRetryVia: 'cron' });
      expect(out).toMatchObject({ ok: true, sent: true });
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    test('[ask, resolution_check, ask] clicked before step 1: the first ask is skipped uncounted, the check-in sends at its step, the final ask is skipped, and it ends as clicked', async () => {
      const mock = makeMock({
        customers: [customer], service_records: [record],
        review_sequences: [dueSequence({ plan: askThenCheckin })], review_requests: [click({ sms_sent_at: null })],
      });
      db.mockImplementation(mock);
      const seqOf = () => mock.__state.rows.review_sequences[0];

      // Step 0 (an ask): skipped — nothing sent, no touch counted, advanced to the check-in.
      await ReviewService.processReviewSequences();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(seqOf()).toMatchObject({ status: 'active', current_step: 1, touches_sent: 0 });
      expect(new Date(seqOf().next_run_at).getTime()).toBeGreaterThan(Date.now());

      // Step 1 (the private check-in): sends normally and is counted.
      await runDue(mock);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(seqOf()).toMatchObject({ status: 'active', current_step: 2, touches_sent: 1 });

      // Step 2 (the final ask): only asks remain, so it is skipped by stopping as clicked.
      await runDue(mock);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(seqOf()).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });
    });

    test('an all-ask cadence clicked is stopped as clicked, as before', async () => {
      const mock = makeMock({ customers: [customer], service_records: [record], review_sequences: [dueSequence()], review_requests: [click({ sms_sent_at: null })] });
      db.mockImplementation(mock);
      await ReviewService.processReviewSequences();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'stopped', stop_reason: 'clicked' });
    });

    test('the runner backstop (the sequence\'s own row was clicked) also skips an ask but keeps a check-in cadence alive', async () => {
      const own = { id: 'rr-own', customer_id: 'clk-1', sequence_id: 'seq-clk', channel: 'sms', status: 'opened', sms_sent_at: VISIT, redirected_at: CLICKED, followup_sent: true, token: 'town' };
      const mock = makeMock({ customers: [customer], service_records: [record], review_sequences: [dueSequence({ plan: askThenCheckin })], review_requests: [own] });
      db.mockImplementation(mock);
      await ReviewService.processReviewSequences();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'active', current_step: 1, touches_sent: 0 });
    });
  });

  test('control: with NO click the same queued ask and cadence step really send', async () => {
    let mock = makeMock({ customers: [customer], service_records: [record], review_requests: [queuedAsk()] });
    db.mockImplementation(mock);
    expect((await ReviewService.processScheduled()).sent).toBe(1);
    mockSendCustomerMessage.mockClear();
    mock = makeMock({ customers: [customer], service_records: [record], review_sequences: [dueSequence()] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });
});

describe('review-ask holds (GATE_REVIEW_ASK_TECH_VOICE, build plan PR 2)', () => {

  // A day-4 text due now, after a day-0 ask five days ago.
  const book = (seqOver = {}) => makeMock({
    customers: [{ id: 'hold-1', first_name: 'Rosa', last_name: 'M', phone: '+19410000301', nearest_location_id: 'bradenton' }],
    review_sequences: [{
      id: 'seq-hold', customer_id: 'hold-1', status: 'active', current_step: 1, touches_sent: 1,
      plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }, { day: 4, channel: 'sms', templateKey: 'soft_reminder' }, { day: 7, channel: 'email' }]),
      started_at: new Date(Date.now() - 5 * 86400000), next_run_at: new Date(Date.now() - 60000), ...seqOver,
    }],
  });
  const seqRow = (mock) => mock.__state.rows.review_sequences[0];
  const decisionOf = (mock) => JSON.parse(seqRow(mock).decision);

  test('switch off: no hold is read and the step sends as before', async () => {
    const mock = book();
    db.mockImplementation(mock);
    await ReviewService._runSequenceStep('seq-hold');
    expect(mockPaymentHold).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('a row moved to a later time after the runner selected it is not sent (codex #6471 pre-push P1)', async () => {
    const mock = book({ next_run_at: new Date(Date.now() + 9 * 60000) }); // pullAskAfterHeldReport re-planned it
    db.mockImplementation(mock);
    const out = await ReviewService._runSequenceStep('seq-hold');
    expect(out).toMatchObject({ ran: false, deferred: true, reason: 'not_due' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(seqRow(mock)).toMatchObject({ current_step: 1, touches_sent: 1 });
  });

  test('a held final step completes the cadence at once (never left active past its plan)', async () => {
    mockGates.reviewAskTechVoice = true;
    const mock = book({ current_step: 2, touches_sent: 2, payment_hold_step: 2, payment_hold_since: new Date(Date.now() - 4 * 86400000) });
    db.mockImplementation(mock);
    const out = await ReviewService._runSequenceStep('seq-hold');
    expect(out).toMatchObject({ stepSkipped: true, completed: true, reason: 'ask_dropped_payment_hold' });
    expect(seqRow(mock)).toMatchObject({ status: 'completed', stop_reason: 'completed', current_step: 3, next_run_at: null });
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
  });

  test('an overdue bill holds the ask a day at a time; past three days from the first hold the step is dropped and the cadence moves on', async () => {
    mockGates.reviewAskTechVoice = true;
    const mock = book();
    db.mockImplementation(mock);
    mockPaymentHold.mockResolvedValue({ reason: 'overdue_invoice', invoiceId: 'inv-9' });
    const first = await ReviewService._runSequenceStep('seq-hold');
    expect(first).toMatchObject({ deferred: true, reason: 'payment_hold' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const held = decisionOf(mock);
    expect(held).toMatchObject({ reason: 'payment_hold', detail: { step: 1, hold: 'overdue_invoice', invoiceId: 'inv-9' } });
    const retryIn = new Date(seqRow(mock).next_run_at).getTime() - Date.now();
    expect(retryIn).toBeGreaterThan(23 * 3600000);
    expect(retryIn).toBeLessThanOrEqual(3 * 86400000);
    // The hold's start rides its own columns, not the decision another deferral rewrites.
    expect(seqRow(mock).payment_hold_step).toBe(1);
    const since = new Date(seqRow(mock).payment_hold_since).getTime();
    seqRow(mock).decision = JSON.stringify({ reason: 'spacing_lookup_unavailable' });
    await ReviewService._runSequenceStep('seq-hold');
    expect(new Date(seqRow(mock).payment_hold_since).getTime()).toBe(since);
    // Once the first hold is three days old the step is dropped.
    seqRow(mock).payment_hold_since = new Date(Date.now() - 3 * 86400000 - 60000);
    seqRow(mock).next_run_at = new Date(Date.now() - 1000); // the later tick: the row is due again
    const later = await ReviewService._runSequenceStep('seq-hold');
    expect(later).toMatchObject({ stepSkipped: true, reason: 'ask_dropped_payment_hold' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(seqRow(mock)).toMatchObject({ status: 'active', current_step: 2, touches_sent: 1 });
    expect(decisionOf(mock)).toMatchObject({ reason: 'ask_dropped_payment_hold', detail: { step: 1, hold: 'overdue_invoice' } });
    // ... and the drop is kept for the review page (the next step overwrites the decision)
    expect(mock.__state.rows.review_ask_drafts).toEqual([expect.objectContaining({ sequence_id: 'seq-hold', sequence_step: 1, outcome: 'held', reason: 'payment_hold_dropped' })]);
  });

  test('#5682 r8: delivery evidence for many requests is one sms_log read, matched by marker, request and customer', async () => {
    const at = new Date('2026-10-02T15:04:00Z');
    const log = (over) => ({ customer_id: 'c-1', direction: 'outbound', status: 'sent', created_at: at, metadata: { review_ask_reservation: true, review_request_id: 'rr-1' }, ...over });
    const mock = makeMock({ sms_log: [
      log({ id: 'sms-1' }),
      log({ id: 'sms-2', metadata: JSON.stringify({ review_request_id: 'rr-2' }) }), // no reservation marker
      log({ id: 'sms-3', customer_id: 'c-other', metadata: { review_ask_reservation: true, review_request_id: 'rr-3' } }), // another customer's row
    ] });
    const tables = [];
    db.mockImplementation((table) => { tables.push(table); return mock(table); });
    const found = await ReviewService.reviewAskDeliveryEvidenceFor([
      { id: 'rr-1', customer_id: 'c-1' }, { id: 'rr-2', customer_id: 'c-1' }, { id: 'rr-3', customer_id: 'c-3' }, { id: null, customer_id: 'c-1' },
    ]);
    expect([...found.keys()]).toEqual(['rr-1']);
    expect(found.get('rr-1')).toMatchObject({ id: 'sms-1', created_at: at });
    expect(tables).toEqual(['sms_log']);
    // nothing to look up: no read at all
    tables.length = 0;
    expect((await ReviewService.reviewAskDeliveryEvidenceFor([])).size).toBe(0);
    expect(tables).toEqual([]);
  });

  test('#5682 r6: the drop is listed only when the step actually advanced, and a history write that fails never blocks the advance', async () => {
    mockGates.reviewAskTechVoice = true;
    mockPaymentHold.mockResolvedValue({ reason: 'overdue_invoice', invoiceId: 'inv-9' });
    const held = { payment_hold_step: 1, payment_hold_since: new Date(Date.now() - 4 * 86400000) };
    // The cadence stops between the runner's read and its advance: nothing moved, so no drop is listed.
    const stopped = book(held);
    db.mockImplementation((table) => {
      const q = stopped(table);
      if (table === 'review_sequences') {
        const update = q.update.bind(q);
        q.update = (patch) => { if ('current_step' in patch) seqRow(stopped).status = 'stopped'; return update(patch); };
      }
      return q;
    });
    await ReviewService._runSequenceStep('seq-hold');
    expect(seqRow(stopped).current_step).toBe(1);
    expect(stopped.__state.rows.review_ask_drafts || []).toEqual([]);
    // The history table cannot be written: the step still advances, once, with no row.
    const blip = book(held);
    db.mockImplementation((table) => {
      const q = blip(table);
      if (table === 'review_ask_drafts') q.insert = () => Promise.reject(new Error('db blip'));
      return q;
    });
    // This suite's passthrough transaction has no rollback; a real one undoes the advance.
    const passthrough = db.transaction;
    db.transaction = async (fn) => {
      const before = { ...seqRow(blip) };
      try { return await fn(db); } catch (err) { Object.assign(seqRow(blip), before); throw err; }
    };
    const out = await ReviewService._runSequenceStep('seq-hold').finally(() => { db.transaction = passthrough; });
    expect(out).toMatchObject({ stepSkipped: true, reason: 'ask_dropped_payment_hold' });
    expect(seqRow(blip)).toMatchObject({ status: 'active', current_step: 2 });
    expect(blip.__state.rows.review_ask_drafts || []).toEqual([]);
  });

  test('a step held past its window is dropped even when the bill was paid in between (it would go out late)', async () => {
    mockGates.reviewAskTechVoice = true;
    const mock = book({ payment_hold_step: 1, payment_hold_since: new Date(Date.now() - 4 * 86400000) });
    db.mockImplementation(mock);
    const out = await ReviewService._runSequenceStep('seq-hold');
    expect(out).toMatchObject({ stepSkipped: true, reason: 'ask_dropped_payment_hold' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(decisionOf(mock)).toMatchObject({ detail: { hold: 'cleared_after_window' } });
    // A hold recorded for an EARLIER step never touches this one.
    const other = book({ payment_hold_step: 0, payment_hold_since: new Date(Date.now() - 6 * 86400000) });
    db.mockImplementation(other);
    await ReviewService._runSequenceStep('seq-hold');
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('a payment reminder in the last three days holds the ask until three days after that reminder', async () => {
    mockGates.reviewAskTechVoice = true;
    const mock = book();
    db.mockImplementation(mock);
    const until = new Date(Date.now() + 2 * 86400000);
    mockPaymentHold.mockResolvedValueOnce({ reason: 'payment_reminder_recent', at: new Date(Date.now() - 86400000), until });
    await ReviewService._runSequenceStep('seq-hold');
    expect(new Date(seqRow(mock).next_run_at).getTime()).toBe(until.getTime());
    expect(decisionOf(mock)).toMatchObject({ reason: 'payment_hold', detail: { hold: 'payment_reminder_recent' } });
  });

  test('a drafted text that repeats an earlier touch is held: nothing sent, no request row, the cadence moves to its next step', async () => {
    mockGates.reviewAskTechVoice = true;
    const mock = book({ service_record_id: 'sr-hold' });
    mock.__state.rows.service_records = [{ id: 'sr-hold', customer_id: 'hold-1', service_type: 'pest control', status: 'completed', service_date: new Date(Date.now() - 5 * 86400000) }];
    db.mockImplementation(mock);
    mockDraftTechVoice.mockRejectedValueOnce(Object.assign(new Error('held'), {
      heldTouch: { step: 1, heldBody: 'How are the ants? {review_url}', sentence: 'How are the ants?', earlierQuote: 'How are the ants doing', earlierStep: 0 },
    }));
    const out = await ReviewService._runSequenceStep('seq-hold');
    expect(out).toMatchObject({ stepSkipped: true, reason: 'ask_held_repeat', step: 1 });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_requests || []).toHaveLength(0);
    expect(seqRow(mock)).toMatchObject({ status: 'active', current_step: 2, touches_sent: 1 });
    expect(decisionOf(mock)).toMatchObject({
      reason: 'ask_held_repeat',
      detail: { step: 1, heldBody: 'How are the ants? {review_url}', sentence: 'How are the ants?', earlierQuote: 'How are the ants doing', earlierStep: 0 },
    });
  });

  test('a recent friction hold on Day 0 records ask_held_friction, sends nothing, and advances the cadence', async () => {
    mockGates.reviewAskTechVoice = true;
    mockGates.reviewAskDay0Comms = true;
    const mock = book({ current_step: 0, service_record_id: 'sr-hold' });
    mock.__state.rows.service_records = [{ id: 'sr-hold', customer_id: 'hold-1', service_type: 'pest control', status: 'completed', service_date: new Date() }];
    db.mockImplementation(mock);
    mockDraftTechVoice.mockRejectedValueOnce(Object.assign(new Error('friction'), {
      heldTouch: { step: 0, kind: 'friction', reason: 'recent_friction', source: 'sms', signal: 'billing_dispute' },
    }));
    const out = await ReviewService._runSequenceStep('seq-hold');
    expect(out).toMatchObject({ stepSkipped: true, reason: 'ask_held_friction', step: 0 });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_requests || []).toHaveLength(0);
    expect(decisionOf(mock)).toMatchObject({
      reason: 'ask_held_friction',
      detail: { step: 0, kind: 'friction', reason: 'recent_friction', source: 'sms', signal: 'billing_dispute' },
    });
  });

  test('same-day retry rechecks friction BEFORE reusing a saved Day-0 or Day-4 draft', async () => {
    const { HeldTouch } = require('../services/review-ask-drafter');
    mockGates.reviewAskTechVoice = true;
    mockGates.reviewAskDay0Comms = true;
    const savedBody = "Hi Hold, thanks for chatting about those ants. A Google review helps: {review_url}";
    for (const [step, templateKey] of [[0, 'day0_ask_tech_voice'], [1, 'review_followup_sms_tech_voice']]) {
      const now = new Date();
      const heldMock = book({ current_step: step, service_record_id: 'sr-hold', service_date: now });
      heldMock.__state.rows.service_records = [{ id: 'sr-hold', customer_id: 'hold-1', service_type: 'pest control', status: 'completed', service_date: now }];
      heldMock.__state.rows.review_requests = [{
        id: `prior-${step}`,
        sequence_id: 'seq-hold',
        sequence_step: step,
        channel: 'sms',
        template_key: templateKey,
        custom_body: savedBody,
        technician_id: null,
        service_type: 'pest control',
        service_record_id: 'sr-hold',
        service_date: now,
        created_at: now,
      }];
      db.mockImplementation(heldMock);
      mockHoldIfRecentFriction.mockRejectedValueOnce(new HeldTouch({ step, kind: 'friction', reason: 'recent_friction', source: 'sms', signal: 'complaint' }));
      const heldOut = await ReviewService._runSequenceStep('seq-hold');
      expect(heldOut).toMatchObject({ stepSkipped: true, reason: 'ask_held_friction', step });
      expect(mockDraftTechVoice).not.toHaveBeenCalled();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();

      // Clean retry reuses the saved draft without calling draftTechVoice.
      const cleanMock = book({ current_step: step, service_record_id: 'sr-hold', service_date: now });
      cleanMock.__state.rows.service_records = [{ id: 'sr-hold', customer_id: 'hold-1', service_type: 'pest control', status: 'completed', service_date: now }];
      cleanMock.__state.rows.review_requests = [...heldMock.__state.rows.review_requests];
      db.mockImplementation(cleanMock);
      mockHoldIfRecentFriction.mockResolvedValueOnce(true);
      await ReviewService._runSequenceStep('seq-hold');
      expect(mockDraftTechVoice).not.toHaveBeenCalled();
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(mockSendCustomerMessage.mock.calls[0][0].body).toContain('thanks for chatting about those ants.');
      mockSendCustomerMessage.mockClear();
    }
  });
});


// GATE_REVIEW_ASK_AFTER_REPORT (owner 2026-10-22): the Automatic Day-0 ask is
// due 10 minutes after enrollment — the report text, or the payment — for
// every service line. Off = the smart send window, untouched.
describe('GATE_REVIEW_ASK_AFTER_REPORT — Day-0 ask 10 minutes after the report text', () => {
  const MIN = 60000;
  const DELAY = ReviewService.REVIEW_AFTER_REPORT_DELAY_MINUTES;
  // Fake only Date: the mock db is promise based and must keep real microtasks/timers.
  const freezeAt = (iso) => jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
  });
  const customer = (id) => ({ customers: [{ id, first_name: 'Test', last_name: 'Customer', phone: '+19410000990', nearest_location_id: 'sarasota' }] });
  const decisionOf = (mock) => { const d = mock.__state.rows.review_sequences[0].decision; return typeof d === 'string' ? JSON.parse(d) : d; };

  afterEach(() => { jest.useRealTimers(); });

  test('the constant is ten minutes', () => {
    expect(DELAY).toBe(10);
  });

  // 2026-10-20 is a Tuesday; 2026-10-24 a Saturday. ET is UTC-4 in October.
  test.each([
    ['pest control', 'Quarterly Pest Control', '2026-10-20T15:00:00Z'],
    ['lawn care (smart window: 4:30 PM)', 'Lawn Care', '2026-10-20T14:00:00Z'],
    ['mosquito (smart window: evening)', 'Mosquito Control', '2026-10-20T14:00:00Z'],
    ['tree and shrub', 'Tree & Shrub Care', '2026-10-20T14:00:00Z'],
    ['WDO inspection (smart window: +90 min)', 'WDO Inspection', '2026-10-20T14:00:00Z'],
    ['a Saturday visit (smart window: Sunday 10:30 AM)', 'Quarterly Pest Control', '2026-10-24T15:00:00Z'],
    ['a visit after 3 PM (smart window: next morning)', 'Quarterly Pest Control', '2026-10-20T20:30:00Z'],
    ['lawn care after 3 PM (smart window: next morning)', 'Lawn Care', '2026-10-20T20:30:00Z'],
  ])('gate on: %s is due exactly 10 minutes after enrollment', async (_label, serviceType, nowIso) => {
    freezeAt(nowIso);
    mockGates.reviewSequences = true;
    mockGates.reviewAskAfterReport = true;
    const mock = makeMock(customer('ar-1'));
    db.mockImplementation(mock);

    const result = await ReviewService.enrollPostService({ customerId: 'ar-1', serviceType, completedAt: new Date(), legacyDelayMinutes: 120, reportTextAnchor: { status: 'sent', at: new Date().toISOString() } });

    expect(result.started).toBe(true);
    const seq = mock.__state.rows.review_sequences[0];
    expect(new Date(seq.next_run_at).getTime()).toBe(Date.now() + DELAY * MIN);
    expect(decisionOf(mock)).toMatchObject({ reason: 'after_report', ownerAction: 'none' });
  });

  test('gate off: the same enrollments keep the smart send window (lawn at 10 AM = 4:30 PM, not +10 min)', async () => {
    freezeAt('2026-10-20T14:00:00Z'); // 10:00 AM ET Tuesday
    mockGates.reviewSequences = true;
    const mock = makeMock(customer('ar-2'));
    db.mockImplementation(mock);

    await ReviewService.enrollPostService({ customerId: 'ar-2', serviceType: 'Lawn Care', completedAt: new Date() });

    const at = new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime();
    expect(at).not.toBe(Date.now() + DELAY * MIN);
    // 4:30 PM ET anchored, +-15 min jitter inside the hour: 20:30Z +- 15 min, clamped to 20:00-20:59Z.
    expect(at).toBeGreaterThanOrEqual(new Date('2026-10-20T20:00:00Z').getTime());
    expect(at).toBeLessThanOrEqual(new Date('2026-10-20T20:59:00Z').getTime());
    expect(decisionOf(mock)).toMatchObject({ reason: 'smart_window' });
  });

  test.each([
    ['Now / customer asked for the link (0)', 0, 0],
    ['an explicit 45 minutes', 45, 45],
    ['Tomorrow 8 AM style long delay (600)', 600, 600],
  ])('gate on: explicit operator timing still wins — %s', async (_label, delayMinutes, expectedMinutes) => {
    freezeAt('2026-10-20T15:00:00Z');
    mockGates.reviewSequences = true;
    mockGates.reviewAskAfterReport = true;
    const mock = makeMock(customer('ar-3'));
    db.mockImplementation(mock);

    await ReviewService.enrollPostService({ customerId: 'ar-3', serviceType: 'Lawn Care', completedAt: new Date(), delayMinutes });

    expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime()).toBe(Date.now() + expectedMinutes * MIN);
    expect(decisionOf(mock)).toMatchObject({ reason: 'operator_timing' });
  });

  test('gate on: an hours-old sent anchor still means 10 minutes from NOW (a late enrollment never lands in the past)', async () => {
    freezeAt('2026-10-20T18:00:00Z');
    mockGates.reviewSequences = true;
    mockGates.reviewAskAfterReport = true;
    const mock = makeMock(customer('ar-9'));
    db.mockImplementation(mock);
    await ReviewService.enrollPostService({ customerId: 'ar-9', serviceType: 'Lawn Care', reportTextAnchor: { status: 'sent', at: '2026-10-20T12:00:00Z' } });
    expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime()).toBe(Date.now() + DELAY * MIN);
  });

  test('gate on: a "paid" anchor is payment time + 10 minutes', async () => {
    freezeAt('2026-10-20T22:00:00Z');
    mockGates.reviewSequences = true;
    mockGates.reviewAskAfterReport = true;
    const mock = makeMock(customer('ar-10'));
    db.mockImplementation(mock);
    await ReviewService.enrollPostService({ customerId: 'ar-10', serviceType: 'Quarterly Pest Control', reportTextAnchor: { status: 'paid', at: new Date() } });
    expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime()).toBe(Date.now() + DELAY * MIN);
    expect(decisionOf(mock)).toMatchObject({ reason: 'after_report' });
  });

  describe('a smart-window ask waits while its own report is still queued (codex #6471 r3 P2)', () => {
    const seqRowFor = (over = {}) => ({
      id: 'seq-q', customer_id: 'ar-q', status: 'active', current_step: 0, touches_sent: 0, service_record_id: 'sr-q', started_by: 'post_service',
      plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
      started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 1000),
      decision: JSON.stringify({ reason: 'smart_window' }), ...over,
    });
    const bookQ = (notes, over) => makeMock({
      ...customer('ar-q'),
      review_sequences: [seqRowFor(over)],
      service_records: [{ id: 'sr-q', customer_id: 'ar-q', service_type: 'Quarterly Pest Control', status: 'completed', structured_notes: notes }],
    });

    test('report still queued: no send, re-checked in 5 minutes, reason stays smart_window for the replay pull', async () => {
      mockGates.reviewAskAfterReport = true;
      const mock = bookQ({ completionSmsStatus: 'deferred', completionSmsDeferredTo: new Date().toISOString() });
      db.mockImplementation(mock);
      const out = await ReviewService._runSequenceStep('seq-q');
      expect(out).toMatchObject({ ran: false, deferred: true, reason: 'report_queued' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      const row = mock.__state.rows.review_sequences[0];
      expect(new Date(row.next_run_at).getTime() - Date.now()).toBeGreaterThan(4 * 60000);
      expect(JSON.parse(row.decision)).toMatchObject({ reason: 'smart_window' });
    });

    test('report delivered 3 minutes ago (the replay finalize, before its pull): held until 10 minutes after the delivery (codex #6471 pre-push P1)', async () => {
      mockGates.reviewAskAfterReport = true;
      const deliveredAt = new Date(Date.now() - 3 * 60000);
      const mock = bookQ({ completionSmsStatus: 'sent', completionSmsDeferredTo: new Date(Date.now() - 3600000).toISOString(), completionSmsDeferredDeliveredAt: deliveredAt.toISOString() });
      db.mockImplementation(mock);
      const out = await ReviewService._runSequenceStep('seq-q');
      expect(out).toMatchObject({ ran: false, deferred: true, reason: 'report_queued' });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime()).toBe(deliveredAt.getTime() + 10 * 60000);
    });

    test.each([
      ['the report went out', { completionSmsStatus: 'sent' }, {}],
      ['the held report went to the customer App (codex #6471 r4 P2)', { completionSmsStatus: 'sent', sentSmsChannel: 'push', completionSmsDeferredDeliveredAt: new Date(Date.now() - 3 * 60000).toISOString() }, {}],
      ['the held report went out over 10 minutes ago', { completionSmsStatus: 'sent', completionSmsDeferredDeliveredAt: new Date(Date.now() - 11 * 60000).toISOString() }, {}],
      ['the gate is off', { completionSmsStatus: 'deferred' }, {}, false],
      ['enrolled over 24 hours ago', { completionSmsStatus: 'deferred' }, { started_at: new Date(Date.now() - 25 * 3600000) }],
      ['an operator timing', { completionSmsStatus: 'deferred' }, { decision: JSON.stringify({ reason: 'operator_timing' }) }],
      ['a captured customer request on the cadence (codex #6471 r6 P2)', { completionSmsStatus: 'deferred' }, { customer_requested: JSON.stringify({ by: 'office', at: new Date().toISOString(), source: 'completion' }) }],
    ])('%s: the ask sends as before', async (_label, notes, over, gate = true) => {
      mockGates.reviewAskAfterReport = gate;
      const mock = bookQ(notes, over);
      db.mockImplementation(mock);
      const out = await ReviewService._runSequenceStep('seq-q');
      expect(out?.reason).not.toBe('report_queued');
    });
  });

  describe('the report text decides (quiet hours, failed, blocked)', () => {

    test.each([
      ['failed', { status: 'failed' }],
      ['blocked', { status: 'blocked' }],
      ['skipped', { status: 'skipped_recap_sms_already_sent' }],
      ['no phone', { status: 'no_phone' }],
      ['not requested', { status: 'not_requested' }],
      ['unknown', { status: 'whatever' }],
      ['a deferred text with no release time', { status: 'deferred' }],
      ['a text held for the morning (9 PM completion)', { status: 'deferred', at: '2026-10-21T12:00:00.000Z' }],
      ['no anchor at all', null],
    ])('%s: the smart send window, reason smart_window', async (_label, anchor) => {
      freezeAt('2026-10-20T14:00:00Z'); // 10 AM ET Tuesday; lawn smart window = 4:30 PM
      mockGates.reviewSequences = true;
      mockGates.reviewAskAfterReport = true;
      const mock = makeMock(customer('ar-f1'));
      db.mockImplementation(mock);

      await ReviewService.enrollPostService({ customerId: 'ar-f1', serviceType: 'Lawn Care', completedAt: new Date(), reportTextAnchor: anchor });

      const at = new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime();
      expect(at).toBeGreaterThanOrEqual(new Date('2026-10-20T20:00:00Z').getTime());
      expect(at).toBeLessThanOrEqual(new Date('2026-10-20T20:59:00Z').getTime());
      expect(decisionOf(mock)).toMatchObject({ reason: 'smart_window' });
    });

    test('the unpaid-invoice path: a report the send window held for the morning keeps the smart window, even when payment lands overnight', async () => {
      freezeAt('2026-10-20T02:00:00Z'); // 10 PM ET, paid on the spot after an after-hours completion
      mockGates.reviewSequences = true;
      mockGates.reviewAskAfterReport = true;
      const mock = makeMock(customer('ar-q2'));
      mock.__state.rows.service_records = [{ id: 'sr-q2', customer_id: 'ar-q2', service_type: 'Quarterly Pest Control', status: 'completed', structured_notes: { completionSmsStatus: 'deferred', completionSmsDeferredTo: '2026-10-20T12:00:00.000Z' } }];
      db.mockImplementation(mock);

      await ReviewService.enrollForPaidInvoice({ id: 'inv-q2', invoice_number: 'T-2', customer_id: 'ar-q2', service_record_id: 'sr-q2', visit_completion_packet_id: null });

      expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).toISOString()).not.toBe('2026-10-20T12:10:00.000Z');
      expect(decisionOf(mock)).toMatchObject({ reason: 'smart_window' });
    });

    test.each([
      ['failed', { completionSmsStatus: 'failed' }],
      ['blocked', { completionSmsStatus: 'blocked' }],
      ['skipped', { completionSmsStatus: 'skipped_recap_sms_already_sent' }],
      ['missing', {}],
      ['held for the morning, then delivered', { completionSmsStatus: 'sent', completionSmsDeferredTo: '2026-10-20T12:00:00.000Z', completionSmsDeferredDeliveredAt: '2026-10-20T12:03:00.000Z' }],
      ['sent by the customer App', { completionSmsStatus: 'sent', sentSmsAt: '2026-10-20T13:00:00.000Z', sentSmsChannel: 'push' }],
    ])('the paid-invoice path: a %s report text earns no paid anchor and keeps the smart window', async (_label, notes) => {
      freezeAt('2026-10-20T14:00:00Z'); // 10 AM ET Tuesday
      mockGates.reviewSequences = true;
      mockGates.reviewAskAfterReport = true;
      const mock = makeMock(customer('ar-pf'));
      mock.__state.rows.service_records = [{ id: 'sr-pf', customer_id: 'ar-pf', service_type: 'Quarterly Pest Control', status: 'completed', structured_notes: notes }];
      db.mockImplementation(mock);

      await ReviewService.enrollForPaidInvoice({ id: 'inv-pf', invoice_number: 'T-PF', customer_id: 'ar-pf', service_record_id: 'sr-pf', visit_completion_packet_id: null });

      const at = new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime();
      expect(at).toBeGreaterThan(new Date('2026-10-20T14:30:00Z').getTime());
      expect(decisionOf(mock)).toMatchObject({ reason: 'smart_window' });
    });

    test.each([
      ['sent', { completionSmsStatus: 'sent', sentSmsAt: '2026-10-20T13:00:00.000Z' }],
    ])('the paid-invoice path: a %s report text earns the paid anchor (payment + 10 minutes)', async (_label, notes) => {
      freezeAt('2026-10-20T14:00:00Z');
      mockGates.reviewSequences = true;
      mockGates.reviewAskAfterReport = true;
      const mock = makeMock(customer('ar-pd'));
      mock.__state.rows.service_records = [{ id: 'sr-pd', customer_id: 'ar-pd', service_type: 'Quarterly Pest Control', status: 'completed', structured_notes: notes }];
      db.mockImplementation(mock);

      await ReviewService.enrollForPaidInvoice({ id: 'inv-pd', invoice_number: 'T-PD', customer_id: 'ar-pd', service_record_id: 'sr-pd', visit_completion_packet_id: null });

      expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).toISOString()).toBe('2026-10-20T14:10:00.000Z');
      expect(decisionOf(mock)).toMatchObject({ reason: 'after_report' });
    });

  });

  test('gate on: a customer-requested link still records customer_requested', async () => {
    freezeAt('2026-10-20T15:00:00Z');
    mockGates.reviewSequences = true;
    mockGates.reviewAskAfterReport = true;
    const mock = makeMock(customer('ar-4'));
    db.mockImplementation(mock);

    await ReviewService.enrollPostService({
      customerId: 'ar-4', serviceType: 'Quarterly Pest Control', completedAt: new Date(), delayMinutes: 0,
      customerRequested: { by: 'tech-1', at: new Date().toISOString(), source: 'completion_panel' },
    });

    expect(decisionOf(mock)).toMatchObject({ reason: 'customer_requested' });
    expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime()).toBe(Date.now());
  });

  test('gate on: a packet-style call (old completedAt, sent summary text) is due 10 minutes from the send, not from the old completion', async () => {
    freezeAt('2026-10-20T18:00:00Z');
    mockGates.reviewSequences = true;
    mockGates.reviewAskAfterReport = true;
    const mock = makeMock(customer('ar-5'));
    db.mockImplementation(mock);

    await ReviewService.enrollPostService({
      customerId: 'ar-5', serviceRecordId: 'sr-ar5', scheduledServiceId: 'ss-ar5', serviceType: 'Quarterly Pest Control',
      technicianId: 'tech-1', completedAt: new Date('2026-10-20T13:00:00Z'), triggeredBy: 'auto',
      reportTextAnchor: { status: 'sent', at: new Date('2026-10-20T13:02:00Z') },
      delayMinutes: ReviewService.completionReviewDelay({}), legacyDelayMinutes: 120,
    });

    expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime()).toBe(Date.now() + DELAY * MIN);
  });

  test('unpaid invoice, then paid: the ask is due 10 minutes after the payment, not after the visit', async () => {
    freezeAt('2026-10-20T13:00:00Z'); // the visit
    mockGates.reviewSequences = true;
    mockGates.reviewAskAfterReport = true;
    const mock = makeMock(customer('ar-6'));
    mock.__state.rows.service_records = [{ id: 'sr-ar6', customer_id: 'ar-6', service_type: 'Quarterly Pest Control', status: 'completed', structured_notes: { completionSmsStatus: 'sent', sentSmsAt: '2026-10-20T13:00:00.000Z' } }];
    db.mockImplementation(mock);

    jest.setSystemTime(new Date('2026-10-20T22:00:00Z')); // paid 9 hours later
    const out = await ReviewService.enrollForPaidInvoice({ id: 'inv-ar6', invoice_number: 'T-1', customer_id: 'ar-6', service_record_id: 'sr-ar6', visit_completion_packet_id: null });

    expect(out).toMatchObject({ enrolled: true });
    expect(new Date(mock.__state.rows.review_sequences[0].next_run_at).getTime()).toBe(new Date('2026-10-20T22:10:00Z').getTime());
  });

  test('the legacy path (cadences off) ignores the gate: caller default and explicit delays exactly as before, anchor or not', async () => {
    freezeAt('2026-10-20T01:00:00Z');
    mockGates.reviewAskAfterReport = true; // reviewSequences stays off
    const mock = makeMock(customer('ar-7'));
    db.mockImplementation(mock);

    await ReviewService.enrollPostService({ customerId: 'ar-7', serviceType: 'Quarterly Pest Control', legacyDelayMinutes: 120, reportTextAnchor: { status: 'sent', at: new Date().toISOString() } });
    expect(new Date(mock.__state.rows.review_requests[0].scheduled_for).getTime()).toBe(Date.now() + 120 * MIN);

    mock.__state.rows.review_requests.length = 0;
    await ReviewService.enrollPostService({ customerId: 'ar-7', serviceType: 'Quarterly Pest Control', legacyDelayMinutes: 120, reportTextAnchor: { status: 'deferred', at: '2026-10-20T12:00:00.000Z' } });
    expect(new Date(mock.__state.rows.review_requests[0].scheduled_for).getTime()).toBe(Date.now() + 120 * MIN);

    mock.__state.rows.review_requests.length = 0;
    await ReviewService.enrollPostService({ customerId: 'ar-7', serviceType: 'Quarterly Pest Control', delayMinutes: 45, legacyDelayMinutes: 120, reportTextAnchor: { status: 'sent', at: new Date().toISOString() } });
    expect(new Date(mock.__state.rows.review_requests[0].scheduled_for).getTime()).toBe(Date.now() + 45 * MIN);

    // No default and no anchor (the invoice-delivery caller): the smart window, as before.
    mock.__state.rows.review_requests.length = 0;
    freezeAt('2026-10-20T14:00:00Z');
    await ReviewService.enrollPostService({ customerId: 'ar-7', serviceType: 'Lawn Care' });
    expect(new Date(mock.__state.rows.review_requests[0].scheduled_for).getTime()).toBeGreaterThanOrEqual(new Date('2026-10-20T20:00:00Z').getTime());
  });

});

// Owner 2026-10-27 ("FIX"): a real completion stamps the record with the CLOSE day, so a
// visit worked days earlier and closed late got "Thanks for having us out today." The
// drafter now gets the day the visit was worked (services/review-visit-day.js); the
// request row keeps the record's date.
describe('the drafter\'s date is the day the visit was worked (review-visit-day.js)', () => {
  const { etCalendarDayOf } = require('../utils/datetime-et');
  const daysAgo = (n) => new Date(Date.now() - n * 86400000);

  function lateCloseFixture({ id, arrivedAt, scheduledDate, recordDate = new Date(), email = false }) {
    return makeMock({
      ...(email ? {
        email_templates: [{ id: `tpl-${id}`, template_key: 'review_request_email', active_version_id: `ver-${id}` }],
        email_template_versions: [{ id: `ver-${id}`, blocks: '[{"type":"paragraph","content":"{{intro_paragraph}}"}]' }],
        notification_prefs: [{ customer_id: id, review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'sms' }],
      } : {}),
      customers: [{ id, first_name: 'Lena', last_name: 'K', phone: '+19410000301', email: 'x@y.com', nearest_location_id: 'bradenton' }],
      scheduled_services: [{ id: `ss-${id}`, customer_id: id, service_type: 'Quarterly Pest Control', scheduled_date: scheduledDate, arrived_at: arrivedAt, completed_at: recordDate, technician_id: 'tech-c' }],
      service_records: [{ id: `sr-${id}`, customer_id: id, scheduled_service_id: `ss-${id}`, technician_id: 'tech-c', service_type: 'Quarterly Pest Control', status: 'completed', service_date: recordDate, created_at: recordDate }],
      technicians: [{ id: 'tech-c', name: 'Christopher Adams' }],
    });
  }
  const touch = (mock, id, extra = {}) => ReviewService.sendOutreachTouch({
    customer: mock.__state.rows.customers[0], channel: 'sms', templateId: 'friendly_ask', triggeredBy: 'sequence',
    sequenceId: `seq-${id}`, sequenceStep: 0, serviceRecordId: `sr-${id}`, scheduledServiceId: `ss-${id}`, manageRetryVia: 'sequence', ...extra,
  });

  test('tech voice Day-0, a visit worked 22 days before its close: the drafter gets the arrival; the row keeps the record date', async () => {
    mockGates.reviewAskTechVoice = true;
    const arrived = daysAgo(22);
    const mock = lateCloseFixture({ id: 'wd-1', arrivedAt: arrived, scheduledDate: etCalendarDayOf(arrived) });
    db.mockImplementation(mock);

    await touch(mock, 'wd-1');

    expect(mockDraftTechVoice).toHaveBeenCalledTimes(1);
    expect(etCalendarDayOf(mockDraftTechVoice.mock.calls[0][0].serviceDate)).toBe(etCalendarDayOf(arrived));
    expect(etCalendarDayOf(mock.__state.rows.review_requests[0].service_date)).toBe(etCalendarDayOf(new Date()));
  });

  test('tech voice Day-0, a same-day close: the record\'s date, unchanged', async () => {
    mockGates.reviewAskTechVoice = true;
    const closed = new Date();
    const mock = lateCloseFixture({ id: 'wd-2', arrivedAt: closed, scheduledDate: etCalendarDayOf(closed), recordDate: closed });
    db.mockImplementation(mock);

    await touch(mock, 'wd-2');

    expect(mockDraftTechVoice.mock.calls[0][0].serviceDate).toBe(closed);
  });

  test('no arrival stamp: the scheduled day, when it is earlier than the close', async () => {
    mockGates.reviewAskTechVoice = true;
    const scheduled = etCalendarDayOf(daysAgo(3));
    const mock = lateCloseFixture({ id: 'wd-3', arrivedAt: null, scheduledDate: scheduled });
    db.mockImplementation(mock);

    await touch(mock, 'wd-3');

    expect(mockDraftTechVoice.mock.calls[0][0].serviceDate).toBe(scheduled);
  });

  test('an arrival stamp from an aborted earlier attempt (before the scheduled day) does not count', async () => {
    mockGates.reviewAskTechVoice = true;
    const closed = new Date();
    const mock = lateCloseFixture({ id: 'wd-4', arrivedAt: daysAgo(4), scheduledDate: etCalendarDayOf(closed), recordDate: closed });
    db.mockImplementation(mock);

    await touch(mock, 'wd-4');

    expect(mockDraftTechVoice.mock.calls[0][0].serviceDate).toBe(closed);
  });

  test('tech voice off: a drafted follow-up text gets the same date', async () => {
    const arrived = daysAgo(9);
    const mock = lateCloseFixture({ id: 'wd-5', arrivedAt: arrived, scheduledDate: etCalendarDayOf(arrived) });
    db.mockImplementation(mock);

    await touch(mock, 'wd-5', { sequenceStep: 1 });

    expect(mockDraftAskBody).toHaveBeenCalledTimes(1);
    expect(etCalendarDayOf(mockDraftAskBody.mock.calls[0][0].serviceDate)).toBe(etCalendarDayOf(arrived));
  });

  test('tech voice off: a drafted email intro gets the same date', async () => {
    const arrived = daysAgo(6);
    const mock = lateCloseFixture({ id: 'wd-6', arrivedAt: arrived, scheduledDate: etCalendarDayOf(arrived), email: true });
    db.mockImplementation(mock);

    await touch(mock, 'wd-6', { channel: 'email', templateId: 'final_nudge', sequenceStep: 2 });

    expect(mockDraftEmailIntro).toHaveBeenCalledTimes(1);
    expect(etCalendarDayOf(mockDraftEmailIntro.mock.calls[0][0].serviceDate)).toBe(etCalendarDayOf(arrived));
  });
});

// Yearly review ask (started_by 'yearly', services/review-yearly-ask.js): dispatch-time rules.
describe('Yearly review ask at dispatch', () => {
  const DAY = 86400000;
  const yearly = (customerId, startedBy = 'yearly', notAfter = new Date(Date.now() + 5 * DAY).toISOString()) => ({ id: `seq-y-${customerId}`, customer_id: customerId, status: 'active', current_step: 0, touches_sent: 0,
    started_by: startedBy, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask', notAfter }]),
    started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000) });
  const cust = (id, extra = {}) => ({ id, first_name: 'Yo', last_name: 'T', phone: '+19410000199', email: 'yo@x.com', nearest_location_id: 'bradenton', ...extra });
  const tap = (customerId) => ({ id: `rr-y-${customerId}`, customer_id: customerId, channel: 'sms', status: 'opened',
    sms_sent_at: new Date(Date.now() - 41 * DAY), redirected_at: new Date(Date.now() - 40 * DAY), redirected_to_google: true });

  test('gate on: a queued yearly row sends by text', async () => {
    mockGates.reviewYearlyAsk = true;
    const mock = makeMock({ customers: [cust('y-1')], review_sequences: [yearly('y-1')] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('gate off: the queued yearly row is retired with no send', async () => {
    const mock = makeMock({ customers: [cust('y-2')], review_sequences: [yearly('y-2')] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0]).toMatchObject({ status: 'stopped', stop_reason: 'yearly_gate_off' });
  });

  test('a post_service row does not read the yearly gate', async () => {
    const mock = makeMock({ customers: [cust('y-3')], review_sequences: [yearly('y-3', 'post_service')] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('a row past its anniversary deadline is retired with no send', async () => {
    mockGates.reviewYearlyAsk = true;
    const mock = makeMock({ customers: [cust('y-7')], review_sequences: [yearly('y-7', 'yearly', new Date(Date.now() - DAY).toISOString())] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('anniversary_window_over');
  });

  test('a linked review with missing_since set stops the row (the one predicate)', async () => {
    mockGates.reviewYearlyAsk = true;
    const mock = makeMock({ customers: [cust('y-8')], review_sequences: [yearly('y-8')], google_reviews: [{ id: 'g1', customer_id: 'y-8', missing_since: new Date() }] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('reviewed');
    expect(await ReviewService.customerHasLinkedGoogleReview('y-8')).toBe(true);
  });

  test('smsRecipientReachable: no phone and a suppressed phone are unreachable', async () => {
    db.mockImplementation(makeMock({ customers: [], messaging_suppression: [{ phone: '+19410000199', active: true }] }));
    expect(await ReviewService.smsRecipientReachable(cust('y-9', { phone: null }))).toEqual({ reachable: false, reason: 'no_phone' });
    // A seven-digit local number, an impossible area code or a non-NANP number gets no yearly ask
    // (dispatch would read any ten digits as +1, a different destination).
    expect(await ReviewService.smsRecipientReachable(cust('y-9', { phone: '555-0199' }))).toEqual({ reachable: false, reason: 'invalid_phone' });
    expect(await ReviewService.smsRecipientReachable(cust('y-9', { phone: '(120) 555-0199' }))).toEqual({ reachable: false, reason: 'invalid_phone' });
    expect(await ReviewService.smsRecipientReachable(cust('y-9', { phone: '+6581234567' }))).toEqual({ reachable: false, reason: 'invalid_phone' });
    expect(await ReviewService.smsRecipientReachable(cust('y-9'))).toEqual({ reachable: false, reason: 'phone_suppressed' });
    db.mockImplementation(makeMock({ customers: [], messaging_suppression: [] }));
    expect(await ReviewService.smsRecipientReachable(cust('y-9'))).toEqual({ reachable: true, reason: null });
  });

  test('smsRecipientReachable: a cached non-SMS line type is unreachable while the proactive check is on; a failed suppression read never carries the phone', async () => {
    const voip = { customers: [], messaging_suppression: [], phone_line_types: [{ phone: '+19410000199', line_type: 'fixedVoip' }] };
    try {
      db.mockImplementation(makeMock(voip));
      expect(await ReviewService.smsRecipientReachable(cust('y-9'))).toEqual({ reachable: true, reason: null });
      mockGates.proactiveLineTypeLookup = true;
      db.mockImplementation(makeMock(voip));
      expect(await ReviewService.smsRecipientReachable(cust('y-9'))).toEqual({ reachable: false, reason: 'non_sms_line_type' });
      // A mobile number, or no cache row (no paid lookup here), stays reachable.
      db.mockImplementation(makeMock({ ...voip, phone_line_types: [{ phone: '+19410000199', line_type: 'mobile' }] }));
      expect(await ReviewService.smsRecipientReachable(cust('y-9'))).toEqual({ reachable: true, reason: null });
      db.mockImplementation(makeMock({ ...voip, phone_line_types: [] }));
      expect(await ReviewService.smsRecipientReachable(cust('y-9'))).toEqual({ reachable: true, reason: null });
      // A failed cache read is not a miss: it throws (no phone in the message) so the picker skips.
      const okDb = makeMock(voip);
      db.mockImplementation((t, ...rest) => (t === 'phone_line_types'
        ? { where: () => ({ first: async () => { throw new Error('pg blip on phone_line_types'); } }) }
        : okDb(t, ...rest)));
      const cacheErr = await ReviewService.smsRecipientReachable(cust('y-9')).then(() => null, (e) => e);
      expect(cacheErr && cacheErr.message).toBe('line-type cache read failed');
    } finally {
      mockGates.proactiveLineTypeLookup = false;
    }
    // Knex puts bound values in its error text: the rethrown error drops them.
    const base = makeMock({ customers: [] });
    db.mockImplementation((t, ...rest) => (t === 'messaging_suppression'
      ? { where: () => ({ first: async () => { throw Object.assign(new Error('select * from "messaging_suppression" where "phone" = $1 - +19410000199'), { code: '57P01' }); } }) }
      : base(t, ...rest)));
    const err = await ReviewService.smsRecipientReachable(cust('y-9')).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toMatch(/0000199/);
    expect(err.code).toBe('57P01');
  });

  test('a tap 40 days ago retires the yearly row with no send', async () => {
    mockGates.reviewYearlyAsk = true;
    const mock = makeMock({ customers: [cust('y-4')], review_sequences: [yearly('y-4')], review_requests: [tap('y-4')] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('tap_pause');
  });

  test('a non-NANP number at dispatch is not texted (no +1 rewrite), and no email fallback', async () => {
    mockGates.reviewYearlyAsk = true;
    const mock = makeMock({ customers: [cust('y-7n', { phone: '+6581234567' })], review_sequences: [yearly('y-7n')] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0].status).toBe('stopped');
  });

  test('a failed recipient read at yearly dispatch retries the step: no text to the holder, no email', async () => {
    mockGates.reviewYearlyAsk = true;
    const optin = require('../services/recipient-optin');
    const spy = jest.spyOn(optin, 'resolveServiceContactSmsRecipient').mockRejectedValue(new Error('optin read failed'));
    try {
      const mock = makeMock({ customers: [cust('y-7r')], review_sequences: [yearly('y-7r')] });
      db.mockImplementation(mock);
      await ReviewService.processReviewSequences();
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ id: 'y-7r' }), { failClosed: true });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mockEmailSendTemplate).not.toHaveBeenCalled();
      expect(mock.__state.rows.review_sequences[0].status).toBe('active');
    } finally {
      spy.mockRestore();
    }
  });

  test('texts off: no email fallback, the row is retired', async () => {
    mockGates.reviewYearlyAsk = true;
    const mock = makeMock({ customers: [cust('y-5')], review_sequences: [yearly('y-5')],
      notification_prefs: [{ customer_id: 'y-5', sms_enabled: false, email_enabled: true, review_request: true }] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0].status).toBe('stopped');
  });

  test('no phone: no email fallback, the row is retired', async () => {
    mockGates.reviewYearlyAsk = true;
    const mock = makeMock({ customers: [cust('y-6', { phone: null })], review_sequences: [yearly('y-6')],
      notification_prefs: [{ customer_id: 'y-6', sms_enabled: true, email_enabled: true, review_request: true }] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mockEmailSendTemplate).not.toHaveBeenCalled();
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('no_contact');
  });
});

// Tap pause (owner 2026-11-02, reviews audit D3): a tracked review-link tap in the last 180 days pauses
// automatic review asks, whatever visit it answered; staff-started cadences keep going.
describe('Tap pause: no automatic review ask for 180 days after a tap', () => {
  const DAY = 86400000;
  // A tap on an earlier visit's ask: delivered 40 days ago (outside the 30-day supersede window), tapped the next day.
  const tapRow = (customerId, tappedDaysAgo) => ({ id: `rr-tap-${customerId}`, customer_id: customerId, channel: 'sms', status: 'opened',
    sms_sent_at: new Date(Date.now() - (tappedDaysAgo + 1) * DAY), redirected_at: new Date(Date.now() - tappedDaysAgo * DAY), redirected_to_google: true });
  const cadence = (customerId, startedBy) => ({ id: `seq-tp-${customerId}`, customer_id: customerId, status: 'active', current_step: 0, touches_sent: 0,
    started_by: startedBy, plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'friendly_ask' }]),
    started_at: new Date(Date.now() - 3600000), next_run_at: new Date(Date.now() - 60000) });

  test('a visit enrolls no cadence when the customer tapped 39 days ago', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({ customers: [{ id: 'tp-1', first_name: 'Ana', last_name: 'T', phone: '+19410000091', nearest_location_id: 'bradenton' }], review_requests: [tapRow('tp-1', 39)] });
    db.mockImplementation(mock);
    const result = await ReviewService.enrollPostService({ customerId: 'tp-1', completedAt: new Date() });
    expect(result).toEqual({ started: false, reason: 'tap_pause' });
    expect(mock.__state.rows.review_sequences || []).toHaveLength(0);
  });

  test('a tap older than 180 days pauses nothing', async () => {
    mockGates.reviewSequences = true;
    const mock = makeMock({ customers: [{ id: 'tp-2', first_name: 'Bea', last_name: 'T', phone: '+19410000092', nearest_location_id: 'bradenton' }], review_requests: [tapRow('tp-2', 200)] });
    db.mockImplementation(mock);
    const result = await ReviewService.enrollPostService({ customerId: 'tp-2', completedAt: new Date() });
    expect(result.started).toBe(true);
  });

  test('an automatic cadence already running stops at its next step, with no send', async () => {
    const mock = makeMock({ customers: [{ id: 'tp-4', first_name: 'Di', last_name: 'T', phone: '+19410000094', nearest_location_id: 'bradenton' }],
      review_sequences: [cadence('tp-4', 'post_service')], review_requests: [tapRow('tp-4', 39)] });
    db.mockImplementation(mock);
    const out = await ReviewService.processReviewSequences();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(out.stopped).toBe(1);
    expect(mock.__state.rows.review_sequences[0].stop_reason).toBe('tap_pause');
  });

  test('a cadence a person started keeps going', async () => {
    const mock = makeMock({ customers: [{ id: 'tp-5', first_name: 'Ed', last_name: 'T', phone: '+19410000095', nearest_location_id: 'bradenton' }],
      review_sequences: [cadence('tp-5', 'tech-1')], review_requests: [tapRow('tp-5', 39)] });
    db.mockImplementation(mock);
    await ReviewService.processReviewSequences();
    expect(mock.__state.rows.review_sequences[0].stop_reason || null).not.toBe('tap_pause');
  });

  test('a link the customer asked for still enrolls and its cadence keeps going', async () => {
    mockGates.reviewSequences = true;
    const asked = { by: 'tech-1', at: new Date().toISOString(), source: 'completion' };
    const mock = makeMock({ customers: [{ id: 'tp-6', first_name: 'Flo', last_name: 'T', phone: '+19410000096', nearest_location_id: 'bradenton' }], review_requests: [tapRow('tp-6', 39)] });
    db.mockImplementation(mock);
    expect((await ReviewService.enrollPostService({ customerId: 'tp-6', completedAt: new Date(), customerRequested: asked })).started).toBe(true);
    const running = makeMock({ customers: [{ id: 'tp-7', first_name: 'Gus', last_name: 'T', phone: '+19410000097', nearest_location_id: 'bradenton' }],
      review_sequences: [{ ...cadence('tp-7', 'post_service'), customer_requested: JSON.stringify(asked) }], review_requests: [tapRow('tp-7', 39)] });
    db.mockImplementation(running);
    await ReviewService.processReviewSequences();
    expect(running.__state.rows.review_sequences[0].stop_reason || null).not.toBe('tap_pause');
  });

  test('a combined visit: the visit record says the customer asked, so enrollment and its cadence go on', async () => {
    mockGates.reviewSequences = true;
    const asked = { by: 'tech-1', at: new Date().toISOString(), source: 'completion_panel' };
    const record = (id, customerId) => ({ id, customer_id: customerId, service_date: new Date().toISOString().slice(0, 10),
      structured_notes: JSON.stringify({ requestReview: true, visitOutcome: 'completed', customerRequestedReview: asked }) });
    const mock = makeMock({ customers: [{ id: 'tp-11', first_name: 'Hal', last_name: 'T', phone: '+19410000101', nearest_location_id: 'bradenton' }],
      service_records: [record('rec-tp11', 'tp-11')], review_requests: [tapRow('tp-11', 39)] });
    db.mockImplementation(mock);
    // The packet enrollment passes no customerRequested (visit-completion-packets.js); the record carries it.
    expect((await ReviewService.enrollPostService({ customerId: 'tp-11', serviceRecordId: 'rec-tp11', completedAt: new Date() })).started).toBe(true);
    mockSendCustomerMessage.mockClear();
    const running = makeMock({ customers: [{ id: 'tp-12', first_name: 'Ida', last_name: 'T', phone: '+19410000102', nearest_location_id: 'bradenton' }],
      service_records: [record('rec-tp12', 'tp-12')],
      review_sequences: [{ ...cadence('tp-12', 'post_service'), service_record_id: 'rec-tp12' }], review_requests: [tapRow('tp-12', 39)] });
    db.mockImplementation(running);
    await ReviewService.processReviewSequences();
    expect(running.__state.rows.review_sequences[0].stop_reason || null).not.toBe('tap_pause');
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['an automatic queued ask stands down', 'auto', 0, 'suppressed'],
    ['a staff ask still goes', 'admin', 1, undefined],
  ])('a queued ask after a tap 39 days ago: %s', async (_label, triggeredBy, sends, status) => {
    const customer = { id: 'tp-8', first_name: 'Synthetic', phone: '+12025550108', nearest_location_id: 'venice' };
    const mock = makeMock({ customers: [customer], review_requests: [tapRow('tp-8', 39), { id: 'rr-queued-tp', customer_id: customer.id,
      status: 'pending', channel: 'sms', template_key: 'friendly_ask', location_id: 'venice', token: 'tp-token', triggered_by: triggeredBy,
      expires_at: new Date(Date.now() + 10 * DAY), scheduled_for: new Date(Date.now() - 60000), created_at: new Date(Date.now() - DAY) }] });
    db.mockImplementation(mock);
    await ReviewService.sendSMS('rr-queued-tp');
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(sends);
    if (status) expect(mock.__state.rows.review_requests.find((r) => r.id === 'rr-queued-tp').status).toBe(status);
  });

  test('legacy mode: a link the customer asked for is queued as auto and still delivered', async () => {
    // The legacy queued row has no template_key: sendSMS renders the stored review_request SMS template.
    jest.doMock('../routes/admin-sms-templates', () => ({ getTemplate: jest.fn(async (_key, vars) => `Hi ${vars.first_name}, ${vars.review_url}`) }));
    const asked = { by: 'tech-1', at: new Date().toISOString(), source: 'completion' };
    const customer = { id: 'tp-10', first_name: 'Synthetic', phone: '+12025550110', nearest_location_id: 'venice' };
    const mock = makeMock({ customers: [customer], review_requests: [tapRow('tp-10', 39)],
      service_records: [{ id: 'rec-tp10', customer_id: customer.id, service_date: new Date().toISOString().slice(0, 10),
        structured_notes: JSON.stringify({ requestReview: true, visitOutcome: 'completed', customerRequestedReview: asked }) }] });
    db.mockImplementation(mock);
    await ReviewService.enrollPostService({ customerId: customer.id, serviceRecordId: 'rec-tp10', completedAt: new Date(), delayMinutes: 0, customerRequested: asked });
    const queued = mock.__state.rows.review_requests.find((r) => r.service_record_id === 'rec-tp10');
    expect(queued).toMatchObject({ triggered_by: 'auto' });
    if (queued.status === 'pending') {
      queued.channel = queued.channel || 'sms'; // the column default the fake does not apply
      queued.scheduled_for = new Date(Date.now() - 1000);
      try {
        await ReviewService.processScheduled();
      } finally {
        jest.dontMock('../routes/admin-sms-templates');
      }
    }
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(mock.__state.rows.review_requests.find((r) => r.id === queued.id).status).not.toBe('suppressed');
  });

  test('a completion text\'s bundled ask: a tap before this visit drops the review line, and a requested link still rides', async () => {
    const { withBundledAskGate } = require('../services/review-ask-dispatch');
    const today = new Date().toISOString().slice(0, 10);
    const asked = { by: 'tech-1', at: new Date().toISOString(), source: 'completion_panel' };
    const rows = (notes) => ({ customers: [{ id: 'tp-13', first_name: 'Jo', phone: '+12025550113', nearest_location_id: 'venice' }],
      service_records: [{ id: 'rec-tp13', customer_id: 'tp-13', service_date: today, structured_notes: JSON.stringify(notes) }],
      review_requests: [tapRow('tp-13', 39), { id: 'rr-inline-tp13', customer_id: 'tp-13', service_record_id: 'rec-tp13', triggered_by: 'auto_inline',
        status: 'pending', token: 'tp13', created_at: new Date(), scheduled_for: new Date(Date.now() + 7200000) }] });
    const drops = [];
    const send = async (drop) => { drops.push(drop); return { sent: true }; };
    db.mockImplementation(makeMock(rows({ requestReview: true })));
    await withBundledAskGate('tp-13', 'rr-inline-tp13', send);
    db.mockImplementation(makeMock(rows({ requestReview: true, customerRequestedReview: asked })));
    await withBundledAskGate('tp-13', 'rr-inline-tp13', send);
    expect(drops).toEqual(['clicked', null]);
  });

  test('the Day-3 follow-up of an older ask stands down after a tap 39 days ago', async () => {
    const customer = { id: 'tp-9', first_name: 'Synthetic', phone: '+12025550109' };
    const mock = makeMock({ customers: [customer], review_requests: [{ ...tapRow('tp-9', 39), followup_sent: true },
      { id: 'legacy-tp', customer_id: customer.id, status: 'sent', followup_sent: false, sms_sent_at: new Date(Date.now() - 80 * 3600000), score: null, rated_at: null }] });
    db.mockImplementation(mock);
    mockRenderSmsTemplate.mockResolvedValue('Please leave a Google review: https://g.page/r/example/review');
    mockSendCustomerMessage.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-tp' });
    expect(await ReviewService.processFollowups()).toMatchObject({ sent: 0 });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(0);
  });
});

// GATE_REVIEW_ASK_RESULTS_VISIT (owner 2026-11-20, Tech Rewards Plan D6 R2): a recurring lawn
// customer is first asked on the 3rd completed lawn visit, tree & shrub on the 2nd.
describe('resultsVisitSkip (pure rule)', () => {
  const { resultsVisitSkip } = ReviewService;
  test('lawn: visits 1 and 2 skip, 3 and later ask', () => {
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: 1, gateOn: true })).toBe('results_not_yet');
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: 2, gateOn: true })).toBe('results_not_yet');
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: 3, gateOn: true })).toBeNull();
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: 9, gateOn: true })).toBeNull();
  });
  test('tree & shrub: visit 1 skips, 2 asks', () => {
    expect(resultsVisitSkip({ serviceLine: 'tree_shrub', completedCount: 1, gateOn: true })).toBe('results_not_yet');
    expect(resultsVisitSkip({ serviceLine: 'tree_shrub', completedCount: 2, gateOn: true })).toBeNull();
  });
  test('pest and other lines always ask', () => {
    expect(resultsVisitSkip({ serviceLine: 'pest_control', completedCount: 1, gateOn: true })).toBeNull();
    expect(resultsVisitSkip({ serviceLine: null, completedCount: 1, gateOn: true })).toBeNull();
  });
  test('gate off never skips, and an unknown count asks', () => {
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: 1, gateOn: false })).toBeNull();
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: NaN, gateOn: true })).toBeNull();
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: undefined, gateOn: true })).toBeNull();
  });
  test('with no gateOn given it reads the gate at call time', () => {
    mockGates.reviewAskResultsVisit = false;
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: 1 })).toBeNull();
    mockGates.reviewAskResultsVisit = true;
    expect(resultsVisitSkip({ serviceLine: 'lawn_care', completedCount: 1 })).toBe('results_not_yet');
  });
});

describe('resolveSequencePlanForEnrollment results-visit rule (GATE_REVIEW_ASK_RESULTS_VISIT)', () => {
  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const visit = (id, customer, type, ago, extra = {}) => ({
    id, customer_id: customer, service_id: `svc-${id}`, service_type: type, status: 'completed',
    scheduled_date: daysAgo(ago), is_recurring: true, service_key: 'recurring_visit', ...extra,
  });
  const resolve = (customerId, scheduledServiceId) => ReviewService.resolveSequencePlanForEnrollment({ customerId, scheduledServiceId });

  test('gate on: lawn visits 1 and 2 skip with results_not_yet, visit 3 asks the recurring plan', async () => {
    mockGates.reviewAskResultsVisit = true;
    const rows = [
      visit('lw-1', 'lw', 'Lawn Care Program', 60),
      visit('lw-2', 'lw', 'Lawn Care Program', 30),
      visit('lw-3', 'lw', 'Lawn Care Program', 0),
    ];
    db.mockImplementation(makeMock({ scheduled_services: rows }));
    expect((await resolve('lw', 'lw-1')).skip).toBe('results_not_yet');
    // Visit 2 counts only visits up to its own day, even with visit 3 already completed.
    expect((await resolve('lw', 'lw-2')).skip).toBe('results_not_yet');
    const third = await resolve('lw', 'lw-3');
    expect(third.skip).toBeUndefined();
    expect(third.plan).toHaveLength(1);
  });

  test('gate on: tree & shrub visit 1 skips, visit 2 asks; pest asks at visit 1', async () => {
    mockGates.reviewAskResultsVisit = true;
    db.mockImplementation(makeMock({ scheduled_services: [visit('ts-1', 'ts', 'Tree & Shrub Program', 0)] }));
    expect((await resolve('ts', 'ts-1')).skip).toBe('results_not_yet');
    db.mockImplementation(makeMock({ scheduled_services: [visit('ts-1', 'ts', 'Tree & Shrub Program', 60), visit('ts-2', 'ts', 'Tree & Shrub Program', 0)] }));
    expect((await resolve('ts', 'ts-2')).plan).toHaveLength(1);
    db.mockImplementation(makeMock({ scheduled_services: [visit('pc-1', 'pc', 'Quarterly Pest Control', 0)] }));
    const pest = await resolve('pc', 'pc-1');
    expect(pest.skip).toBeUndefined();
    expect(pest.plan).toHaveLength(1);
  });

  test('gate on: one-time lawn, other lines\' visits and callbacks do not count toward the lawn total', async () => {
    mockGates.reviewAskResultsVisit = true;
    db.mockImplementation(makeMock({ scheduled_services: [
      visit('mx-1', 'mx', 'Lawn Care Program', 90, { is_callback: true }),
      visit('mx-2', 'mx', 'Quarterly Pest Control', 60),
      visit('mx-3', 'mx', 'Lawn Care Program', 30),
      visit('mx-4', 'mx', 'Lawn Care Program', 0),
    ] }));
    expect((await resolve('mx', 'mx-4')).skip).toBe('results_not_yet');
    // A one-time lawn visit is not a recurring visit: unchanged (default plan, no skip).
    db.mockImplementation(makeMock({ scheduled_services: [visit('ot-1', 'ot', 'One-Time Lawn Treatment', 0, { is_recurring: false })] }));
    const oneTime = await resolve('ot', 'ot-1');
    expect(oneTime.skip).toBeUndefined();
    expect(oneTime.plan).toHaveLength(3);
  });

  test('gate off: byte-identical, recurring lawn visit 1 keeps the recurring plan', async () => {
    mockGates.reviewAskResultsVisit = false;
    db.mockImplementation(makeMock({ scheduled_services: [visit('go-1', 'go', 'Lawn Care Program', 0)] }));
    const plan = await resolve('go', 'go-1');
    expect(plan.skip).toBeUndefined();
    expect(plan.plan).toHaveLength(1);
  });

  test('a failed count read asks as today and logs', async () => {
    mockGates.reviewAskResultsVisit = true;
    const logger = require('../services/logger');
    logger.warn.mockClear();
    const mock = makeMock(
      { scheduled_services: [visit('fl-1', 'fl', 'Lawn Care Program', 0)] },
      { throwSelectWhen: (q) => q.table === 'scheduled_services' && q.raws.some((r) => r.includes('is_callback')) && q.selected?.some((c) => String(c).endsWith('service_type')) },
    );
    db.mockImplementation(mock);
    const plan = await resolve('fl', 'fl-1');
    expect(plan.error).toBeUndefined();
    expect(plan.skip).toBeUndefined();
    expect(plan.plan).toHaveLength(1);
    expect(logger.warn.mock.calls.some((c) => String(c[0]).includes('results-visit check failed'))).toBe(true);
  });

  test('one-time history rows never advance the count', async () => {
    mockGates.reviewAskResultsVisit = true;
    db.mockImplementation(makeMock({ scheduled_services: [
      visit('oh-1', 'oh', 'Lawn Care Program', 90, { is_recurring: false }),
      visit('oh-2', 'oh', 'Lawn Care Program', 60, { is_recurring: false }),
      visit('oh-3', 'oh', 'Lawn Care Program', 0),
    ] }));
    expect((await resolve('oh', 'oh-3')).skip).toBe('results_not_yet');
  });

  test('a callback is not a visit: a lawn callback after two visits adds nothing, after three it asks', async () => {
    mockGates.reviewAskResultsVisit = true;
    const two = [visit('cb-1', 'cb', 'Lawn Care Program', 60), visit('cb-2', 'cb', 'Lawn Care Program', 30)];
    db.mockImplementation(makeMock({ scheduled_services: [...two, visit('cb-3', 'cb', 'Lawn Care Program', 0, { is_callback: true })] }));
    expect((await resolve('cb', 'cb-3')).skip).toBe('results_not_yet');
    db.mockImplementation(makeMock({ scheduled_services: [...two, visit('cb-0', 'cb', 'Lawn Care Program', 90), visit('cb-3', 'cb', 'Lawn Care Program', 0, { is_callback: true })] }));
    expect((await resolve('cb', 'cb-3')).skip).toBeUndefined();
  });

  test('a combined lawn and tree & shrub visit counts toward both lines and asks when either is at its threshold', async () => {
    mockGates.reviewAskResultsVisit = true;
    const combo = 'Lawn + Tree & Shrub Program';
    // Tree & shrub visit 2 (the earlier visit was a combined one) asks.
    db.mockImplementation(makeMock({ scheduled_services: [visit('cm-1', 'cm', combo, 60), visit('cm-2', 'cm', 'Tree & Shrub Program', 0)] }));
    expect((await resolve('cm', 'cm-2')).skip).toBeUndefined();
    // A combined current visit: lawn count 2 (below 3), tree & shrub count 2 (at 2) -> asks.
    db.mockImplementation(makeMock({ scheduled_services: [visit('cn-1', 'cn', 'Lawn Care Program', 60), visit('cn-2', 'cn', 'Tree & Shrub Program', 30), visit('cn-3', 'cn', combo, 0)] }));
    expect((await resolve('cn', 'cn-3')).skip).toBeUndefined();
    // First visit of both lines: both below, skip.
    db.mockImplementation(makeMock({ scheduled_services: [visit('co-1', 'co', combo, 0)] }));
    expect((await resolve('co', 'co-1')).skip).toBe('results_not_yet');
  });

  test('same-day visits count only when they come first in the same-day order', async () => {
    mockGates.reviewAskResultsVisit = true;
    const base = [visit('sd-1', 'sd', 'Lawn Care Program', 30)];
    // A same-day visit that starts later does not count.
    db.mockImplementation(makeMock({ scheduled_services: [...base,
      visit('sd-3', 'sd', 'Lawn Care Program', 0, { window_start: '09:00:00' }),
      visit('sd-4', 'sd', 'Lawn Care Program', 0, { window_start: '13:00:00' })] }));
    expect((await resolve('sd', 'sd-3')).skip).toBe('results_not_yet');
    // One that starts earlier counts.
    expect((await resolve('sd', 'sd-4')).skip).toBeUndefined();
    // An indeterminate same-day order counts nothing.
    db.mockImplementation(makeMock({ scheduled_services: [...base,
      visit('sd-5', 'sd', 'Lawn Care Program', 0), visit('sd-6', 'sd', 'Lawn Care Program', 0)] }));
    expect((await resolve('sd', 'sd-5')).skip).toBe('results_not_yet');
  });

  test('declined, incomplete and inspection-only closeouts are not performed treatments', async () => {
    mockGates.reviewAskResultsVisit = true;
    const rec = (visitId, outcome) => ({ id: `r-${visitId}`, scheduled_service_id: visitId, structured_notes: { visitOutcome: outcome } });
    db.mockImplementation(makeMock({
      scheduled_services: [visit('up-1', 'up', 'Lawn Care Program', 60), visit('up-2', 'up', 'Lawn Care Program', 30), visit('up-3', 'up', 'Lawn Care Program', 0)],
      service_records: [rec('up-1', 'incomplete'), rec('up-2', 'customer_declined')],
    }));
    expect((await resolve('up', 'up-3')).skip).toBe('results_not_yet');
    db.mockImplementation(makeMock({
      scheduled_services: [visit('uq-1', 'uq', 'Lawn Care Program', 60), visit('uq-2', 'uq', 'Lawn Care Program', 30), visit('uq-3', 'uq', 'Lawn Care Program', 0)],
      service_records: [rec('uq-1', 'completed'), rec('uq-2', 'completed')],
    }));
    expect((await resolve('uq', 'uq-3')).skip).toBeUndefined();
  });

  test('a commercial turf row neither skips nor counts, by catalog identity', async () => {
    mockGates.reviewAskResultsVisit = true;
    const commercial = { service_key: 'commercial_turf_program', service_name: 'Commercial Turf Treatment Program' };
    // The current visit is commercial: it never skips.
    db.mockImplementation(makeMock({ scheduled_services: [visit('cc-1', 'cc', 'Lawn Care', 0, commercial)] }));
    expect((await resolve('cc', 'cc-1')).skip).toBeUndefined();
    // Commercial history does not advance the residential lawn count.
    db.mockImplementation(makeMock({ scheduled_services: [
      visit('cd-1', 'cd', 'Lawn Care', 60, commercial), visit('cd-2', 'cd', 'Lawn Care', 30, commercial), visit('cd-3', 'cd', 'Lawn Care', 0)] }));
    expect((await resolve('cd', 'cd-3')).skip).toBe('results_not_yet');
  });

  test('a combined completion keeps its ask when ANY member qualifies, whatever the member order', async () => {
    mockGates.reviewAskResultsVisit = true;
    const rows = [
      visit('pk-t0', 'pk', 'Tree & Shrub Program', 60),
      visit('pk-lawn', 'pk', 'Lawn Care Program', 0, { window_start: '08:00:00' }),
      visit('pk-tree', 'pk', 'Tree & Shrub Program', 0, { window_start: '09:00:00' }),
    ];
    const items = [{ packet_id: 'p1', scheduled_service_id: 'pk-lawn' }, { packet_id: 'p1', scheduled_service_id: 'pk-tree' }];
    // Lawn is a first visit (skip); the tree member is its 2nd (asks). Either member id gives the same answer.
    db.mockImplementation(makeMock({ scheduled_services: rows, visit_completion_packet_items: items }));
    expect((await resolve('pk', 'pk-lawn')).skip).toBeUndefined();
    expect((await resolve('pk', 'pk-tree')).skip).toBeUndefined();
    // Every member early: skip.
    db.mockImplementation(makeMock({ scheduled_services: rows.slice(1), visit_completion_packet_items: items }));
    expect((await resolve('pk', 'pk-lawn')).skip).toBe('results_not_yet');
  });

  test('a packet member missing from the visit read is never judged: log and ask', async () => {
    mockGates.reviewAskResultsVisit = true;
    const logger = require('../services/logger');
    logger.warn.mockClear();
    // Two packet members, but only the early lawn row comes back (the tree member vanished between reads).
    const rows = [visit('pm-lawn', 'pm', 'Lawn Care Program', 0)];
    const items = [{ packet_id: 'p2', scheduled_service_id: 'pm-lawn' }, { packet_id: 'p2', scheduled_service_id: 'pm-tree' }];
    db.mockImplementation(makeMock({ scheduled_services: rows, visit_completion_packet_items: items }));
    expect((await resolve('pm', 'pm-lawn')).skip).toBeUndefined();
    expect(logger.warn.mock.calls.some((c) => String(c[0]).includes('results-visit check failed'))).toBe(true);
  });

  test('a recorded "customer asked for the link" bypasses the skip on every path', async () => {
    mockGates.reviewAskResultsVisit = true;
    mockGates.reviewSequences = true;
    const asked = { by: 'staff', at: '2026-11-20T15:00:00.000Z', source: 'completion_panel' };
    db.mockImplementation(makeMock({ scheduled_services: [visit('cr-1', 'cr', 'Lawn Care Program', 0)] }));
    expect((await resolve('cr', 'cr-1')).skip).toBe('results_not_yet');
    // Passed explicitly (enrollment, retry).
    expect((await ReviewService.resolveSequencePlanForEnrollment({ customerId: 'cr', scheduledServiceId: 'cr-1', customerRequested: asked })).skip).toBeUndefined();
    // Recorded on the visit's record (first-send re-resolve, inline link).
    db.mockImplementation(makeMock({
      scheduled_services: [visit('cs-1', 'cs', 'Lawn Care Program', 0)],
      service_records: [{ id: 'r-cs', scheduled_service_id: 'cs-1', structured_notes: { customerRequestedReview: asked } }],
    }));
    expect((await resolve('cs', 'cs-1')).skip).toBeUndefined();
    // Legacy path, cadence gate off.
    mockGates.reviewSequences = false;
    const mock = makeMock({
      customers: [{ id: 'cu', first_name: 'Lee', last_name: 'K', phone: '+19410000031', nearest_location_id: 'parrish' }],
      scheduled_services: [visit('cu-1', 'cu', 'Lawn Care Program', 0)],
    });
    db.mockImplementation(mock);
    await ReviewService.enrollPostService({ customerId: 'cu', scheduledServiceId: 'cu-1', delayMinutes: 120, customerRequested: asked });
    expect(mock.__state.rows.review_requests).toHaveLength(1);
  });

  test('a sendable multi-treatment first plan passes the same verdict (booked follow-up, first lawn visit)', async () => {
    mockGates.reviewAskResultsVisit = true;
    const rows = [
      visit('mt-1', 'mt', 'Lawn Care Program', 0),
      { id: 'mt-2', customer_id: 'mt', service_id: 'svc-mt-2', service_type: 'Lawn Care Program', status: 'scheduled', scheduled_date: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10), followup_source_service_id: 'mt-1', is_recurring: true, service_key: 'recurring_visit' },
    ];
    db.mockImplementation(makeMock({ scheduled_services: rows }));
    expect((await resolve('mt', 'mt-1')).skip).toBe('results_not_yet');
    // Gate off: the existing first-treatment plan is untouched.
    mockGates.reviewAskResultsVisit = false;
    expect((await resolve('mt', 'mt-1')).plan[0].templateKey).toBe('first_treatment_ask');
  });

  test('the current visit counts only when its own treatment was performed', async () => {
    mockGates.reviewAskResultsVisit = true;
    const prior = [visit('ci-1', 'ci', 'Lawn Care Program', 60), visit('ci-2', 'ci', 'Lawn Care Program', 30)];
    const rec = (outcome) => ({ id: 'r-ci-3', scheduled_service_id: 'ci-3', structured_notes: { visitOutcome: outcome } });
    db.mockImplementation(makeMock({ scheduled_services: [...prior, visit('ci-3', 'ci', 'Lawn Care Program', 0)], service_records: [rec('inspection_only')] }));
    expect((await resolve('ci', 'ci-3')).skip).toBe('results_not_yet');
    db.mockImplementation(makeMock({ scheduled_services: [...prior, visit('ci-3', 'ci', 'Lawn Care Program', 0)], service_records: [rec('completed')] }));
    expect((await resolve('ci', 'ci-3')).skip).toBeUndefined();
  });

  test('a single mixed lawn and pest row keeps pest eligibility and asks on its first visit', async () => {
    mockGates.reviewAskResultsVisit = true;
    db.mockImplementation(makeMock({ scheduled_services: [visit('lp-1', 'lp', 'Lawn and Pest Control', 0)] }));
    expect((await resolve('lp', 'lp-1')).skip).toBeUndefined();
  });

  test('"Tree & Shrub Pest Control" is one plant treatment (skips on visit 1); a genuine combo asks, even with a lawn-keyed catalog', async () => {
    mockGates.reviewAskResultsVisit = true;
    const lawnCatalog = { service_key: 'lawn_care_monthly', service_name: 'Lawn Care Program' };
    db.mockImplementation(makeMock({ scheduled_services: [visit('tp-1', 'tp', 'Tree & Shrub Pest Control', 0)] }));
    expect((await resolve('tp', 'tp-1')).skip).toBe('results_not_yet');
    db.mockImplementation(makeMock({ scheduled_services: [visit('tq-1', 'tq', 'Tree & Shrub Pest Control', 0, { service_key: 'tree_shrub_program', service_name: 'Tree & Shrub Program' })] }));
    expect((await resolve('tq', 'tq-1')).skip).toBe('results_not_yet');
    db.mockImplementation(makeMock({ scheduled_services: [visit('tr-1', 'tr', 'Lawn + Pest Control', 0)] }));
    expect((await resolve('tr', 'tr-1')).skip).toBeUndefined();
    // An explicit combined label keeps its pest line when the joined catalog names only lawn.
    db.mockImplementation(makeMock({ scheduled_services: [visit('ts-9', 'ts9', 'Lawn Care + Pest Control', 0, lawnCatalog)] }));
    expect((await resolve('ts9', 'ts-9')).skip).toBeUndefined();
    // The same lawn-keyed catalog with a plain lawn label still skips.
    db.mockImplementation(makeMock({ scheduled_services: [visit('tt-1', 'tt', 'Lawn Care Program', 0, lawnCatalog)] }));
    expect((await resolve('tt', 'tt-1')).skip).toBe('results_not_yet');
    // A generic service_type with an explicit combo in the catalog name keeps pest: asks.
    db.mockImplementation(makeMock({ scheduled_services: [visit('tu-1', 'tu', 'Recurring Service', 0, { service_key: 'lawn_care_monthly', service_name: 'Lawn Care + Pest Control' })] }));
    expect((await resolve('tu', 'tu-1')).skip).toBeUndefined();
    // A three-service label with its own pest segment keeps pest, even beside rodent: asks.
    db.mockImplementation(makeMock({ scheduled_services: [visit('tv-1', 'tv', 'Pest Control + Lawn Care + Rodent Control', 0)] }));
    expect((await resolve('tv', 'tv-1')).skip).toBeUndefined();
    // The same label on a lawn-keyed catalog row still asks (the catalog names only lawn).
    db.mockImplementation(makeMock({ scheduled_services: [visit('tw-1', 'tw', 'Pest Control + Lawn Care + Rodent Control', 0, lawnCatalog)] }));
    expect((await resolve('tw', 'tw-1')).skip).toBeUndefined();
  });

  test('a failed packet, history or catalog read logs and asks; nothing is substituted', async () => {
    mockGates.reviewAskResultsVisit = true;
    const logger = require('../services/logger');
    const rows = [visit('fr-1', 'fr', 'Lawn Care Program', 0)];
    const items = [{ packet_id: 'pf', scheduled_service_id: 'fr-1' }, { packet_id: 'pf', scheduled_service_id: 'fr-2' }];
    for (const table of ['visit_completion_packet_items', 'service_records']) {
      logger.warn.mockClear();
      db.mockImplementation(makeMock({ scheduled_services: rows, visit_completion_packet_items: items }, { throwSelectWhen: (q) => q.table === table }));
      const plan = await resolve('fr', 'fr-1');
      expect(plan.skip).toBeUndefined();
      expect(plan.plan).toHaveLength(1);
      expect(logger.warn.mock.calls.some((c) => String(c[0]).includes('results-visit check failed'))).toBe(true);
    }
    // The member read (catalog join) fails too.
    logger.warn.mockClear();
    db.mockImplementation(makeMock({ scheduled_services: rows }, { throwSelectWhen: (q) => q.table === 'scheduled_services' && q.selected?.some((c) => String(c) === 'sv.name as service_name') && q.ins.length > 0 }));
    expect((await resolve('fr', 'fr-1')).skip).toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  describe('the legacy single ask and the completion-text link follow the same rule', () => {
    const fixtures = (gateRows) => makeMock({
      customers: [{ id: 'lg', first_name: 'Lee', last_name: 'K', phone: '+19410000031', nearest_location_id: 'parrish' }],
      service_records: [{ id: 'sr-lg', customer_id: 'lg', scheduled_service_id: 'lg-1', service_type: 'Lawn Care Program' }],
      scheduled_services: gateRows,
    });
    const first = () => [visit('lg-1', 'lg', 'Lawn Care Program', 0)];
    const third = () => [visit('lg-a', 'lg', 'Lawn Care Program', 60), visit('lg-b', 'lg', 'Lawn Care Program', 30), visit('lg-1', 'lg', 'Lawn Care Program', 0)];

    test('legacy enrollPostService (cadence gate off): first lawn visit queues nothing, third queues the ask', async () => {
      mockGates.reviewAskResultsVisit = true;
      let mock = fixtures(first());
      db.mockImplementation(mock);
      const result = await ReviewService.enrollPostService({ customerId: 'lg', serviceRecordId: 'sr-lg', delayMinutes: 120 });
      expect(result).toMatchObject({ started: false, reason: 'results_not_yet' });
      expect(mock.__state.rows.review_requests).toHaveLength(0);
      mock = fixtures(third());
      db.mockImplementation(mock);
      await ReviewService.enrollPostService({ customerId: 'lg', serviceRecordId: 'sr-lg', delayMinutes: 120 });
      expect(mock.__state.rows.review_requests).toHaveLength(1);
    });

    test('legacy enrollPostService with the gate off is unchanged', async () => {
      mockGates.reviewAskResultsVisit = false;
      const mock = fixtures(first());
      db.mockImplementation(mock);
      await ReviewService.enrollPostService({ customerId: 'lg', serviceRecordId: 'sr-lg', delayMinutes: 120 });
      expect(mock.__state.rows.review_requests).toHaveLength(1);
    });

    test('createInline mints no link on the first lawn visit and mints one on the third', async () => {
      mockGates.reviewAskResultsVisit = true;
      let mock = fixtures(first());
      db.mockImplementation(mock);
      expect(await ReviewService.createInline({ customerId: 'lg', serviceRecordId: 'sr-lg' })).toBeNull();
      expect(mock.__state.rows.review_requests).toHaveLength(0);
      mock = fixtures(third());
      db.mockImplementation(mock);
      const inline = await ReviewService.createInline({ customerId: 'lg', serviceRecordId: 'sr-lg' });
      expect(inline).toMatchObject({ requestId: expect.anything() });
    });
  });
});
