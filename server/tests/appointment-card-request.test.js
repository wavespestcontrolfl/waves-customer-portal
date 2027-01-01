// Appointment card-request funnel (card-on-file spec §3 Phase 5.1).
// Pins the ordered checks — exemption → saved-method auto-secure →
// existing-request dedup → one-text-ever claim — and the release-on-failed-
// send discipline. db + every collaborator mocked; the decision logic runs
// for real.

let mockTableHandlers = {};
let mockDbTouches = [];
// Standalone trx.raw(...) calls (the scheduled-invoice mint advisory lock,
// pg_advisory_xact_lock) never touch a table and so never appear in
// mockDbTouches — tracked separately so lock-order tests can assert the
// exact key finishVerifiedSecureCapture takes.
let mockRawCalls = [];
// Open db.transaction depth right now — sampled by the Stripe mock so a test
// can prove no network call ever runs inside a transaction (the mint lock is
// transaction-scoped, so a Stripe call inside one would hold it across the
// network).
let mockTrxDepth = 0;
let mockStripeCallTrxDepths = [];
jest.mock('../models/db', () => {
  const makeChain = (handlers, touch) => {
    const chain = { calls: [] };
    const record = (op) => (...args) => { chain.calls.push([op, ...args]); return chain; };
    chain.where = record('where');
    chain.whereNull = record('whereNull');
    chain.whereIn = record('whereIn');
    chain.whereNotIn = record('whereNotIn');
    chain.whereNot = record('whereNot');
    if (touch.table !== 'triage_items') {
      chain.whereRaw = record('whereRaw');
      chain.join = record('join');
      chain.leftJoin = record('leftJoin');
    }
    chain.forUpdate = record('forUpdate');
    chain.whereNotNull = record('whereNotNull');
    chain.orderBy = record('orderBy');
    chain.insert = record('insert');
    chain.onConflict = record('onConflict');
    chain.ignore = record('ignore');
    chain.select = (...args) => Promise.resolve(handlers.select ? handlers.select(chain, ...args) : []);
    chain.first = (...args) => {
      // The prior-completed-service probe (owner rule 2026-07-30) is the only
      // scheduled_services .first() with a whereNot clause — default it to
      // "no prior history" so every fixture stays a first-time customer;
      // tests opt into history via handlers.priorCompletedFirst.
      if (touch.table === 'scheduled_services' && chain.calls.some((c) => c[0] === 'whereNot')) {
        return Promise.resolve(handlers.priorCompletedFirst ? handlers.priorCompletedFirst(chain) : null);
      }
      return Promise.resolve(handlers.first ? handlers.first(chain, ...args) : null);
    };
    chain.update = (patch) => {
      chain.calls.push(['update', patch]);
      return Promise.resolve(handlers.update ? handlers.update(chain, patch) : 1);
    };
    chain.returning = (...args) => Promise.resolve(handlers.returning ? handlers.returning(chain, ...args) : [{ id: 'new-row' }]);
    chain.del = () => { chain.calls.push(['del']); return Promise.resolve(handlers.del ? handlers.del(chain) : 1); };
    touch.chain = chain;
    return chain;
  };
  const db = jest.fn((table) => {
    const touch = { table };
    mockDbTouches.push(touch);
    return makeChain(mockTableHandlers[table] || {}, touch);
  });
  // Raw SQL fragments (the monotonic disclosure stamp, and standalone
  // pg_advisory_xact_lock calls) — returned as an inspectable token so
  // tests can pin the SQL contract and its bindings; also recorded in
  // mockRawCalls for the standalone (non-update-patch) call shape, since
  // those calls are awaited directly and never land in mockDbTouches.
  db.raw = (sql, bindings = []) => {
    mockRawCalls.push({ sql, bindings });
    return { __raw: sql, bindings };
  };
  // The auto-secure path runs live-check + enrollment + satisfied row in one
  // transaction (Codex #3361 r26 P1) — the mock trx is the db itself, so
  // every table touch stays visible to the touches() helper.
  db.transaction = async (cb) => {
    mockTrxDepth += 1;
    try { return await cb(db); } finally { mockTrxDepth -= 1; }
  };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// GATE_DAY_ONLY_PROMISE part C1: the page asks loadTimeDisplay (part B1) whether to show the hour. The real one runs
// unless a test overrides it (gate off in these suites, so the real answer is "show the hour").
const mockLoadTimeDisplayOverride = jest.fn();
jest.mock('../services/time-promise', () => {
  const actual = jest.requireActual('../services/time-promise');
  return { ...actual, loadTimeDisplay: (...args) => (mockLoadTimeDisplayOverride.getMockImplementation() ? mockLoadTimeDisplayOverride(...args) : actual.loadTimeDisplay(...args)) };
});

const mockResolveForInvoice = jest.fn(async () => null);
jest.mock('../services/payer', () => ({
  resolveForInvoice: (...a) => mockResolveForInvoice(...a),
}));
const mockCustomerOnAutopay = jest.fn(async () => false);
jest.mock('../services/autopay-eligibility', () => ({
  customerOnAutopay: (...a) => mockCustomerOnAutopay(...a),
}));
const mockFindConsentedChargeableCard = jest.fn(async () => null);
const mockHasEnrollmentScopedConsent = jest.fn(async () => false);
const mockRecordConsent = jest.fn(async () => ({ id: 'consent-1' }));
const mockLinkPaymentMethodId = jest.fn(async () => {});
// The rendered consent-version rule (codex #5434 r1 P1) runs REAL against
// the live intent's stamp: the completion tail records a consent only when
// the intent was minted for a page rendering the current text.
const mockDeferredCaptureConsentVersionCurrent = jest.fn(async (intent) => (
  intent?.metadata?.consent_text_version === jest.requireActual('../services/payment-method-consent-text').CONSENT_VERSION
));
jest.mock('../services/payment-method-consents', () => ({
  findConsentedChargeableCard: (...a) => mockFindConsentedChargeableCard(...a),
  hasEnrollmentScopedConsent: (...a) => mockHasEnrollmentScopedConsent(...a),
  recordConsent: (...a) => mockRecordConsent(...a),
  linkPaymentMethodId: (...a) => mockLinkPaymentMethodId(...a),
  deferredCaptureConsentVersionCurrent: (...a) => mockDeferredCaptureConsentVersionCurrent(...a),
}));
const { CONSENT_VERSION: CURRENT_CONSENT_VERSION } = jest.requireActual('../services/payment-method-consent-text');
const mockRetrieveSetupIntent = jest.fn();
const mockCreateAppointmentCardSetupIntent = jest.fn();
const mockSavePaymentMethod = jest.fn(async () => ({ id: 'pm-row-9', method_type: 'card' }));
const mockRetireSetupIntent = jest.fn(async () => ({}));
const mockRetrievePaymentMethod = jest.fn(async () => ({ id: 'pm_stripe_9', type: 'card' }));
jest.mock('../services/stripe', () => ({
  retrieveSetupIntent: (...a) => {
    mockStripeCallTrxDepths.push(mockTrxDepth);
    return mockRetrieveSetupIntent(...a);
  },
  createAppointmentCardSetupIntent: (...a) => mockCreateAppointmentCardSetupIntent(...a),
  savePaymentMethod: (...a) => mockSavePaymentMethod(...a),
  retireSetupIntent: (...a) => mockRetireSetupIntent(...a),
  retrievePaymentMethod: (...a) => mockRetrievePaymentMethod(...a),
}));
// The mint re-reads every minted/replayed intent LIVE before judging it (an
// idempotent replay returns the ORIGINAL create body — see
// createSecureCardSetupIntent) — echo the minted fixture by id so page-state
// tests see the intent they minted. Last mint wins for a re-minted id.
async function echoMintedIntent(id) {
  let found = null;
  for (const r of mockCreateAppointmentCardSetupIntent.mock.results) {
    const v = await r.value;
    if (v?.id === id) found = v;
  }
  return found;
}
const mockNotifyAdmin = jest.fn(async () => {});
jest.mock('../services/notification-service', () => ({
  notifyAdmin: (...a) => mockNotifyAdmin(...a),
}));
const mockEnrollConsentedMethod = jest.fn(async () => ({ enrolled: true }));
jest.mock('../services/autopay-enrollment', () => ({
  enrollConsentedMethod: (...a) => mockEnrollConsentedMethod(...a),
}));
const mockSendCustomerMessage = jest.fn(async () => ({ sent: true }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...a) => mockSendCustomerMessage(...a),
}));
const mockShorten = jest.fn(async () => 'https://wvs.link/sec1');
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: (...a) => mockShorten(...a),
}));
const mockSendSetupInvitation = jest.fn(async () => ({ sent: true }));
jest.mock('../services/card-enrollment-email', () => ({
  sendAutopaySetupInvitation: (...a) => mockSendSetupInvitation(...a),
}));
const mockGetTemplate = jest.fn(async () => 'Hi Pat! Secure your visit: https://wvs.link/sec1');
jest.mock('../routes/admin-sms-templates', () => ({
  getTemplate: (...a) => mockGetTemplate(...a),
}));
jest.mock('../config/twilio-numbers', () => ({
  getOutboundNumber: () => '+19410000000',
}));
// callback_number_needed (PR #4807, round 6): the visit-level hold read
// lives in disclaimed-number-holds.js (number-keyed: is the visit's
// customer phone an actively held number?). Default: not held.
const mockDisclaimedNumberHeldForVisit = jest.fn(async () => false);
// Round 8 P1: the email-only path also needs THIS visit's own evidence
// (its uncleared callback_number_hold_at stamp + an active hold row from
// its own source call on the phone on file). Default: no evidence.
const mockDisclaimedNumberHoldEvidenceForVisit = jest.fn(async () => false);
jest.mock('../services/disclaimed-number-holds', () => ({
  disclaimedNumberHeldForVisit: (...a) => mockDisclaimedNumberHeldForVisit(...a),
  disclaimedNumberHoldEvidenceForVisit: (...a) => mockDisclaimedNumberHoldEvidenceForVisit(...a),
}));

// Book at the Table: the estimate-terms gate (services/in-person-handoff.js). Unmarked
// requests get null; its own rules are pinned in in-person-handoff.test.js.
const mockAssertTerms = jest.fn(async () => null);
jest.mock('../services/in-person-handoff', () => ({ assertTermsRecorded: (...a) => mockAssertTerms(...a) }));

const {
  requestCardForAppointment,
  visitCardLinkClosedReason,
  completeSecureCardCapture,
  loadSecureCardPageData,
  _test,
} = require('../services/appointment-card-request');

const VISIT = {
  id: 'svc-1',
  customer_id: 'cust-1',
  status: 'confirmed',
  scheduled_date: '2099-07-20',
  window_display: '9:00 AM',
  service_type: 'Pest Control',
  card_link_sent_at: null,
  estimated_price: '135.00',
};
const CUSTOMER = { id: 'cust-1', first_name: 'Pat', phone: '+19415551234' };

function baseHandlers(overrides = {}) {
  return {
    scheduled_services: { first: () => ({ ...VISIT }) },
    customers: { first: () => ({ ...CUSTOMER }) },
    appointment_card_requests: { first: () => null },
    ...overrides,
  };
}

function touches(table) {
  return mockDbTouches.filter((t) => t.table === table);
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.APPOINTMENT_CARD_REQUEST = 'true';
  mockTableHandlers = baseHandlers();
  mockDbTouches = [];
  mockRawCalls = [];
  mockTrxDepth = 0;
  mockStripeCallTrxDepths = [];
});

// The exact advisory-lock key every scheduled-service invoice writer shares
// (scheduled-invoice-mint.js's SCHEDULED_SERVICE_INVOICE_MINT_LOCK) — pinned
// here too so a drift in either file's literal breaks a test instead of
// silently stopping the two sides from contending.
function mintLockCalls(scheduledServiceId) {
  return mockRawCalls.filter((c) => /pg_advisory_xact_lock/.test(c.sql)
    && c.bindings[0] === 'schedule.invoice.mint'
    && c.bindings[1] === String(scheduledServiceId));
}
afterAll(() => { delete process.env.APPOINTMENT_CARD_REQUEST; });

describe('requestCardForAppointment — gate and visit eligibility', () => {
  test('gate off → inert, no queries', async () => {
    delete process.env.APPOINTMENT_CARD_REQUEST;
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res).toEqual({ requested: false, action: 'skipped', reason: 'gate_off' });
    expect(mockDbTouches).toHaveLength(0);
  });

  test('non-live visit (completed/cancelled) never texts', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, status: 'completed' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('visit_not_live:completed');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('past visit never texts', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, scheduled_date: '2020-01-01' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('visit_in_past');
  });

  // The schedule panel's GET reads visitCardLinkClosedReason to hide the
  // send button (owner 2026-11-19: three taps on an on-site visit were each
  // refused). The panel and the funnel must give the same answer.
  test('visitCardLinkClosedReason gives the reason the funnel skips with', async () => {
    const onSite = { ...VISIT, status: 'on_site' };
    mockTableHandlers.scheduled_services.first = () => onSite;
    expect(visitCardLinkClosedReason(onSite)).toBe('visit_not_live:on_site');
    expect((await requestCardForAppointment({ scheduledServiceId: 'svc-1' })).reason).toBe('visit_not_live:on_site');
    expect(visitCardLinkClosedReason({ ...VISIT, scheduled_date: '2020-01-01' })).toBe('visit_in_past');
    expect(visitCardLinkClosedReason(VISIT)).toBeNull();
    expect(visitCardLinkClosedReason({ ...VISIT, status: 'pending' })).toBeNull();
  });

  test('unpriced visit (NULL price = quote pending) never texts — owner directive 2026-07-30', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, estimated_price: null });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('unpriced_visit');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('zero-price visit ($0 = charge nothing) never texts', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, estimated_price: '0.00' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('zero_price_visit');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('existing customer (completed service history) never gets the card ask — owner rule 2026-07-30', async () => {
    mockTableHandlers.scheduled_services.priorCompletedFirst = () => ({ id: 'svc-older' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('existing_customer');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test("a 'rescheduled' visit (pending-rebook placeholder, stale date on the row) never texts — closed until re-slotted", async () => {
    // routes/schedule.js flips the status but leaves the ORIGINAL date/
    // window in place; the dispatch board excludes these rows as phantoms.
    // Texting here would send the obsolete date. The rebooker restores
    // 'confirmed' when the office re-slots, and the funnel reopens then.
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, status: 'rescheduled' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('visit_not_live:rescheduled');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
  });
});

describe('check 1 — policy exemption (before any capture machinery)', () => {
  test('payer-billed visit is exempt; saved-method check never runs', async () => {
    mockResolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-9' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('payer_billed');
    expect(mockFindConsentedChargeableCard).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('payer lookup failure fails toward EXEMPT (never the wrong party)', async () => {
    mockResolveForInvoice.mockRejectedValueOnce(new Error('payer db down'));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('payer_check_uncertain');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('already on Auto Pay → exempt', async () => {
    mockCustomerOnAutopay.mockResolvedValueOnce(true);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('autopay_already_active');
  });

  test('open unresolved_billing_party triage hold blocks messaging AND saved-card auto-secure across all triggers', async () => {
    mockTableHandlers.triage_items = {
      select: () => [{ id: 'tri-1', call_log_id: 'call-1', payload: JSON.stringify({ scheduled_service_id: 'svc-1' }) }],
    };
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'outbound_review_confirm' });
    expect(res.reason).toBe('unresolved_billing_party_hold');
    expect(mockFindConsentedChargeableCard).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('check 2 — saved method auto-secures instead of texting', () => {
  const SAVED = { id: 'pm-row-1', stripe_payment_method_id: 'pm_stripe_1' };

  test('consented chargeable card → enrollment FIRST, then the satisfied row; no SMS', async () => {
    mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
    expect(res).toEqual({ requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' });
    const reqTouches = touches('appointment_card_requests');
    expect(reqTouches).toHaveLength(1);
    const insert = reqTouches[0].chain.calls.find(([op]) => op === 'insert');
    expect(insert[1]).toMatchObject({
      scheduled_service_id: 'svc-1',
      status: 'satisfied',
      payment_method_id: 'pm-row-1',
      trigger: 'book_flow',
    });
    expect(mockEnrollConsentedMethod).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      paymentMethodId: 'pm-row-1',
      source: 'save_card_consent',
    }));
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('direct rodent series owing the $99 setup is NEVER auto-secured from a saved card — it takes the ask rail so the plan page discloses the fee (pre-push codex P0 on #3591 r30)', async () => {
    const plans = require('../services/secure-appointment-plans');
    const spy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockResolvedValueOnce(99);
    try {
      mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'svc-1' }));
      // No enrollment, no satisfied row, no undisclosed pending_setup_fee.
      expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
      const satisfied = touches('appointment_card_requests')
        .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'insert' && patch && patch.status === 'satisfied'));
      expect(satisfied).toHaveLength(0);
      const stamped = touches('scheduled_services')
        .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && 'pending_setup_fee' in patch));
      expect(stamped).toHaveLength(0);
      // The ask went out instead: a PENDING request row + the /secure link,
      // whose plan page discloses and freezes the setup before any stamp.
      expect(res.requested).toBe(true);
      const pending = touches('appointment_card_requests')
        .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'insert' && patch && patch.status === 'pending'));
      expect(pending).toHaveLength(1);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('EXISTING customer + saved card + owed setup → the July gate is BYPASSED and the ask proceeds — the /secure page discloses the $99, nothing is forgone (owner ruling 2026-08-30)', async () => {
    const plans = require('../services/secure-appointment-plans');
    const logger = require('../services/logger');
    const spy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockResolvedValue(99);
    try {
      mockTableHandlers.scheduled_services.priorCompletedFirst = () => ({ id: 'svc-older' });
      mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      // NOT auto-secured without the fee, NOT skipped as existing_customer —
      // the funnel falls through to the ask rail like a first-time customer.
      expect(res.action).not.toBe('auto_secured');
      expect(res.reason).not.toBe('existing_customer');
      expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
      // Nothing stamped undisclosed; no fee forgone.
      const stamped = touches('scheduled_services')
        .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && 'pending_setup_fee' in patch));
      expect(stamped).toHaveLength(0);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('FORGONE'));
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('existing-customer gate bypassed'));
    } finally {
      spy.mockRestore();
    }
  });

  test('EXISTING customer + NO saved card + owed setup → the gate is bypassed too (the page also collects the card); a failed probe keeps the gate (owner ruling 2026-08-30)', async () => {
    const plans = require('../services/secure-appointment-plans');
    const spy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockResolvedValue(99);
    try {
      mockTableHandlers.scheduled_services.priorCompletedFirst = () => ({ id: 'svc-older' });
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      expect(res.reason).not.toBe('existing_customer');
      // Probe failure → fail closed to the July gate (no ask the rule may forbid).
      spy.mockRejectedValueOnce(new Error('db down'));
      const gated = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      expect(gated.reason).toBe('existing_customer');
      // Non-rodent existing customer stays gated.
      spy.mockResolvedValueOnce(0);
      const pest = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      expect(pest.reason).toBe('existing_customer');
    } finally {
      spy.mockRestore();
    }
  });

  test("delivery 'none' (TCPA-blocked call booking) + owed rodent setup → staff review page, never a silent loss (codex #3591 r46 P1)", async () => {
    const plans = require('../services/secure-appointment-plans');
    const spy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockResolvedValue(99);
    try {
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'none' });
      expect(res.reason).toBe('rodent_setup_staff_review');
      expect(mockNotifyAdmin).toHaveBeenCalledWith('billing', expect.stringContaining('Rodent setup'), expect.stringContaining('svc-1'), expect.anything());
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      // Non-rodent (no obligation) keeps the plain suppression.
      spy.mockResolvedValueOnce(0);
      const plain = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'none' });
      expect(plain.reason).toBe('delivery_suppressed');
    } finally {
      spy.mockRestore();
    }
  });

  test('FIRST-TIME commercial bait booking with no saved card routes to staff review, never the dead-end /secure link (codex #3591 r51 local P0)', async () => {
    const plans = require('../services/secure-appointment-plans');
    const keySpy = jest.spyOn(plans, 'authoritativeServiceKey').mockResolvedValue('commercial_rodent_bait');
    const feeSpy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockResolvedValue(99);
    try {
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      expect(res.reason).toBe('commercial_rodent_setup_staff_review');
      expect(mockNotifyAdmin).toHaveBeenCalled();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    } finally {
      keySpy.mockRestore();
      feeSpy.mockRestore();
    }
  });

  test('a STAMPED commercial bait series pages disclosure-only — the completion rail bills the stamp, so staff must not invoice it too (codex #3591 r65 P1)', async () => {
    const plans = require('../services/secure-appointment-plans');
    const keySpy = jest.spyOn(plans, 'authoritativeServiceKey').mockResolvedValue('commercial_rodent_bait');
    const feeSpy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockResolvedValue(99);
    const stampSpy = jest.spyOn(plans, 'stampedSetupForVisit').mockResolvedValue(99);
    try {
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      expect(res.reason).toBe('commercial_rodent_setup_staff_review');
      expect(mockNotifyAdmin).toHaveBeenCalledWith('billing', expect.stringContaining('disclose to customer'), expect.stringContaining('do NOT create a separate setup invoice'), expect.anything());
      // Unstamped: manual billing is still the ask.
      mockNotifyAdmin.mockClear();
      stampSpy.mockResolvedValueOnce(null);
      await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
      expect(mockNotifyAdmin).toHaveBeenCalledWith('billing', expect.stringContaining('needs manual billing'), expect.anything(), expect.anything());
    } finally {
      keySpy.mockRestore();
      feeSpy.mockRestore();
      stampSpy.mockRestore();
    }
  });

  test('no obligation (0) → saved-card auto-secure proceeds, no scheduled_services stamp', async () => {
    const plans = require('../services/secure-appointment-plans');
    const spy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockResolvedValueOnce(0);
    try {
      mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
      expect(res.action).toBe('auto_secured');
      const stamped = touches('scheduled_services')
        .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && 'pending_setup_fee' in patch));
      expect(stamped).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('resolver failure inside auto-secure fails closed: skipped, nothing written', async () => {
    const plans = require('../services/secure-appointment-plans');
    const spy = jest.spyOn(plans, 'resolveDirectRodentSetupObligation').mockRejectedValueOnce(new Error('db down'));
    try {
      mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
      const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
      expect(res.action).toBe('skipped');
      expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('already_enrolled counts as secured', async () => {
    mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
    mockEnrollConsentedMethod.mockResolvedValueOnce({ enrolled: false, reason: 'already_enrolled' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.action).toBe('auto_secured');
  });

  test('enrollment refusal writes NO satisfied row — the visit stays retryable', async () => {
    mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
    mockEnrollConsentedMethod.mockResolvedValueOnce({ enrolled: false, reason: 'ach_blocked' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('enrollment_refused:ach_blocked');
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('enrollment throw writes NO satisfied row — the visit stays retryable', async () => {
    mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
    mockEnrollConsentedMethod.mockRejectedValueOnce(new Error('stripe down'));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('enrollment_failed');
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('auto-secure heals a stranded pending row to satisfied (page shows secured)', async () => {
    mockFindConsentedChargeableCard.mockResolvedValueOnce(SAVED);
    mockTableHandlers.appointment_card_requests.returning = () => [];
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.action).toBe('auto_secured');
    const update = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.status === 'satisfied');
    expect(update).toMatchObject({ payment_method_id: 'pm-row-1' });
  });
});

describe('checks 3+4 — dedup and the one-text-ever claim', () => {
  test('existing request row (any status) skips', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ id: 'req-1', status: 'pending' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('request_exists');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('inactive template skips WITHOUT consuming the claim', async () => {
    mockGetTemplate.mockResolvedValueOnce(null);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('template_inactive');
    const updates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'));
    expect(updates).toHaveLength(0);
  });

  test('lost claim race (0 rows) → skip, no row insert, no SMS', async () => {
    mockTableHandlers.scheduled_services.update = () => 0;
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('link_already_sent');
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('backstop trigger — existing-recurring-customer prohibition (owner ruling 2026-08-15)', () => {
  // The recheck is the only scheduled_services .first() with a whereNotIn
  // clause (shared TERMINAL_STATUSES vocabulary) — route on it so the visit
  // lookup keeps its fixture.
  function visitFirstWithRecurring(recurringRow) {
    return (chain) => (chain.calls.some(([op]) => op === 'whereNotIn') ? recurringRow : { ...VISIT });
  }

  test('live recurring evidence AFTER the claim → skip, claim released, no SMS', async () => {
    mockTableHandlers.scheduled_services.first = visitFirstWithRecurring({ id: 'rec-1' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'previsit_backstop' });
    expect(res.reason).toBe('existing_recurring_customer');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const releases = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && patch.card_link_sent_at === null));
    expect(releases).toHaveLength(1);
  });

  test('no recurring evidence → the backstop still sends', async () => {
    mockTableHandlers.scheduled_services.first = visitFirstWithRecurring(null);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'previsit_backstop' });
    expect(res.action).toBe('sent');
  });

  test("booking-time triggers are unaffected — a new plan's own recurring rows must not block its invite", async () => {
    mockTableHandlers.scheduled_services.first = visitFirstWithRecurring({ id: 'rec-1' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow' });
    expect(res.action).toBe('sent');
  });

  test('the in-funnel recheck reads the canonical recurring marker TRIO (codex #3426 r4 P1)', () => {
    const src = require('fs').readFileSync(
      require.resolve('../services/appointment-card-request'), 'utf8',
    );
    expect(src).toContain("qb.where('is_recurring', true).orWhereNotNull('recurring_parent_id').orWhereNotNull('recurring_pattern')");
  });

  test('customer-LEVEL plan evidence (tier, no recurring row) → skip, claim released, no SMS (codex #3426 r3 P1)', async () => {
    mockTableHandlers.scheduled_services.first = visitFirstWithRecurring(null);
    mockTableHandlers.customers.first = () => ({ ...CUSTOMER, waveguard_tier: 'Silver' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'previsit_backstop' });
    expect(res.reason).toBe('existing_plan_member');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const releases = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && patch.card_link_sent_at === null));
    expect(releases).toHaveLength(1);
  });

  test('legacy member — positive monthly_rate, tier never populated → skip', async () => {
    mockTableHandlers.scheduled_services.first = visitFirstWithRecurring(null);
    mockTableHandlers.customers.first = () => ({ ...CUSTOMER, waveguard_tier: null, monthly_rate: '49.00' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'previsit_backstop' });
    expect(res.reason).toBe('existing_plan_member');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test("non-membership tier value ('none') is not plan evidence — the backstop still sends", async () => {
    mockTableHandlers.scheduled_services.first = visitFirstWithRecurring(null);
    mockTableHandlers.customers.first = () => ({ ...CUSTOMER, waveguard_tier: 'none', monthly_rate: 0 });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'previsit_backstop' });
    expect(res.action).toBe('sent');
  });

  test('recheck lookup failure fails toward NOT texting — prohibition, not eligibility', async () => {
    mockTableHandlers.scheduled_services.first = (chain) => {
      if (chain.calls.some(([op]) => op === 'whereNotIn')) throw new Error('boom');
      return { ...VISIT };
    };
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'previsit_backstop' });
    expect(res.reason).toBe('recurring_recheck_failed');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('the send', () => {
  test('happy path: one SMS through the canonical path, pending row with 64-hex token', async () => {
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline' });
    expect(res).toEqual({ requested: true, action: 'sent', reason: 'sent' });

    const insert = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'))[0];
    expect(insert[1].status).toBe('pending');
    expect(insert[1].trigger).toBe('ai_call_pipeline');
    expect(insert[1].token).toMatch(/^[A-Za-z0-9_-]{22}$/);

    // The link is the UNSHORTENED 64-hex bearer URL — never a short code.
    expect(mockGetTemplate).toHaveBeenCalledWith('secure_appointment_card', expect.objectContaining({
      first_name: 'Pat',
      service_type: 'Pest Control',
      secure_link: expect.stringMatching(/\/secure\/[A-Za-z0-9_-]{22}$/),
      date_line: expect.stringContaining(' on '),
      // Cancellation-fee disclosure (owner ruling 2026-07-30): rides on every
      // send that reaches the template — the $0/unpriced guard upstream is
      // what keeps it off zero-amount visits. GSM-7-safe (no em-dash).
      // Trailing-space clause (owner spacing pass 2026-08-11): the template
      // places the token directly before the card-security sentence.
      cancel_fee_line: expect.stringMatching(/^\$\d+(\.\d{2})? fee only for last-minute cancels or no-shows\. $/),
    }));
    expect(mockShorten).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: '+19415551234',
      channel: 'sms',
      audience: 'customer',
      purpose: 'card_request',
      customerId: 'cust-1',
      identityTrustLevel: 'phone_matches_customer',
    }));
  });

  test('a recurring-plan visit\'s invite carries NO fee clause (owner ruling 2026-10-29: one-time visits only)', async () => {
    mockTableHandlers = baseHandlers({
      scheduled_services: { first: () => ({ ...VISIT, service_type: 'Quarterly Pest Control', is_recurring: true, recurring_pattern: 'quarterly' }) },
    });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'admin' });
    expect(res.action).toBe('sent');
    expect(mockGetTemplate).toHaveBeenCalledWith('secure_appointment_card', expect.objectContaining({ cancel_fee_line: '' }));
  });

  test("a technician's text asks as it goes whether the visit is still theirs, and frees the visit to be asked again when it is not", async () => {
    mockSendCustomerMessage.mockImplementationOnce(async ({ preSendCheck }) => ({ sent: (await preSendCheck()).ok, blocked: true, deliveryOutcome: 'not_sent', code: 'VISIT_REASSIGNED' }));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'admin', stillTheirs: async () => false });
    expect(res).toMatchObject({ requested: false, reason: 'send_blocked:VISIT_REASSIGNED' });
    await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'admin' });
    expect(mockSendCustomerMessage.mock.calls.at(-1)[0].preSendCheck).toBeUndefined();
  });

  test('customerInitiated rides to the send for an inbound-call booking; absent otherwise (owner ruling 2026-09-30)', async () => {
    // The call pipeline marks the card ask as the caller's own action, so
    // the send-window validator lets it out at night. The marker is an
    // opt-in per call site: an unmarked automation trigger must NOT carry
    // it, or the window would be defeated for every scheduled send.
    await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', customerInitiated: true });
    expect(mockSendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ customerInitiated: true }));
    expect(mockSendCustomerMessage).not.toHaveBeenCalledWith(expect.objectContaining({ operatorInitiated: true }));
    mockSendCustomerMessage.mockClear();
    await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline' });
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage.mock.calls[0][0]).not.toHaveProperty('customerInitiated');
  });

  test('a resolved call recipient overrides customer.phone (consented-recipient routing)', async () => {
    const res = await requestCardForAppointment({
      scheduledServiceId: 'svc-1',
      trigger: 'ai_call_pipeline',
      recipientPhone: '+19419998888',
    });
    expect(res.action).toBe('sent');
    expect(mockSendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ to: '+19419998888' }));
  });

  test('window-held queue: an explicit alternate recipient is FROZEN — no primary-phone refresh at replay (r19 P1)', async () => {
    // blocked:true = validator stop (the pipeline never reached the
    // provider) — the shape the send-window boundary actually returns.
    const windowHold = { sent: false, blocked: true, code: 'QUIET_HOURS_HOLD', deferred: true, retryable: true, nextAllowedAt: '2099-07-20T12:00:00Z' };
    mockSendCustomerMessage.mockResolvedValueOnce(windowHold);

    // Consented alternate (AI call pipeline redirect): the queued row keeps
    // the chosen recipient. refresh_customer_phone here would make
    // resolveScheduledRecipient swap the 64-hex bearer link onto the
    // account holder's number at 8 AM — a different person than the
    // immediate path's explicit recipient decision.
    await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', recipientPhone: '+19419998888' });
    const queued = touches('sms_log')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'))
      .map(([, row]) => row);
    expect(queued).toHaveLength(1);
    expect(queued[0].to_phone).toBe('+19419998888');
    const meta = JSON.parse(queued[0].metadata);
    expect(meta.explicit_recipient).toBe(true);
    expect(meta.refresh_customer_phone).toBeUndefined();

    // The account holder's own number (default path) keeps the send-time
    // refresh — a stale snapshot must not ride customer trust.
    mockDbTouches = [];
    mockTableHandlers = baseHandlers();
    mockSendCustomerMessage.mockResolvedValueOnce(windowHold);
    await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'booking' });
    const queuedDefault = touches('sms_log')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'))
      .map(([, row]) => row);
    expect(queuedDefault).toHaveLength(1);
    const metaDefault = JSON.parse(queuedDefault[0].metadata);
    expect(metaDefault.refresh_customer_phone).toBe(true);
    expect(metaDefault.explicit_recipient).toBeUndefined();

    // A recipientPhone that IS the account number (formatting differences
    // aside) also refreshes — identity, not string equality.
    mockDbTouches = [];
    mockTableHandlers = baseHandlers();
    mockSendCustomerMessage.mockResolvedValueOnce(windowHold);
    await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'booking', recipientPhone: '9415551234' });
    const queuedSame = touches('sms_log')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'))
      .map(([, row]) => row);
    expect(queuedSame).toHaveLength(1);
    const metaSame = JSON.parse(queuedSame[0].metadata);
    expect(metaSame.refresh_customer_phone).toBe(true);
    expect(metaSame.explicit_recipient).toBeUndefined();
  });

  test('an abandoned inline pending row gets its ONE text — same token, no new row', async () => {
    const inlineToken = 'd'.repeat(64);
    mockTableHandlers.appointment_card_requests.first = () => ({ id: 'req-1', status: 'pending', token: inlineToken });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'office' });
    expect(res.action).toBe('sent');
    // The link carries the EXISTING token (the /secure page the inline step
    // already minted), and no second row is inserted.
    expect(mockGetTemplate).toHaveBeenCalledWith('secure_appointment_card', expect.objectContaining({
      secure_link: expect.stringContaining(inlineToken),
    }));
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
    // The one-text claim was still consumed.
    const claims = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch.card_link_sent_at instanceof Date));
    expect(claims).toHaveLength(1);
  });

  test('blocked send on a reused row releases the claim but keeps the row', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ id: 'req-1', status: 'pending', token: 'e'.repeat(64) });
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, blocked: true, code: 'SUPPRESSED' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('send_blocked:SUPPRESSED');
    const dels = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'del'));
    expect(dels).toHaveLength(0);
  });

  test('an insert THROW (pre-provider) releases the claim — certainly unsent', async () => {
    mockTableHandlers.appointment_card_requests.returning = () => { throw new Error('db down'); };
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.action).toBe('skipped');
    expect(res.reason).toMatch(/^error:/);
    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(ssUpdates.some((p) => p.card_link_sent_at instanceof Date)).toBe(true);
    expect(ssUpdates.some((p) => p.card_link_sent_at === null)).toBe(true);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a send THROW is an UNCERTAIN outcome — claim kept, maybe-sent marker stamped', async () => {
    mockSendCustomerMessage.mockRejectedValueOnce(new Error('audit crashed after provider accept'));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('send_outcome_uncertain');
    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    // Claim consumed and NEVER released — two bearer links is the worse failure.
    expect(ssUpdates.some((p) => p.card_link_sent_at === null)).toBe(false);
    // The maybe-sent marker blocks the stale-claim lease from re-texting.
    const reqUpdates = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(reqUpdates.some((p) => p.sent_at instanceof Date)).toBe(true);
  });

  test('a stale send claim with no sent marker is reclaimed by one retrier', async () => {
    const oldStamp = new Date(Date.now() - 60 * 60 * 1000);
    mockTableHandlers.scheduled_services = {
      first: () => ({ ...VISIT, card_link_sent_at: oldStamp }),
      // The whereNull claim loses (stamp already set); the value-guarded
      // reclaim wins.
      update: (chain) => (chain.calls.some(([op]) => op === 'whereNull') ? 0 : 1),
    };
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.action).toBe('sent');
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('a failed sent marker PARKS the claim and escalates to the office', async () => {
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => {
      if (patch.sent_at) throw new Error('db down');
      return 1;
    };
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    // The send itself succeeded — the customer has the link.
    expect(res.action).toBe('sent');
    // The claim is parked far in the future so the stale lease can never
    // adopt it and re-text a second bearer link.
    const parked = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.card_link_sent_at instanceof Date && p.card_link_sent_at.getTime() > Date.now() + 365 * 24 * 3600 * 1000);
    expect(parked).toBeTruthy();
    expect(mockNotifyAdmin).toHaveBeenCalledWith(
      'billing',
      expect.stringContaining('marker failed'),
      expect.stringContaining('parked'),
      expect.anything(),
    );
  });

  test('a sent marker that matches NO pending row parks the claim too — a zero-row update is not success (pre-push Codex P1 on #3844)', async () => {
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.sent_at ? 0 : 1);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.action).toBe('sent');
    const parked = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.card_link_sent_at instanceof Date && p.card_link_sent_at.getTime() > Date.now() + 365 * 24 * 3600 * 1000);
    expect(parked).toBeTruthy();
    expect(mockNotifyAdmin).toHaveBeenCalledWith('billing', expect.stringContaining('marker failed'), expect.stringContaining('parked'), expect.anything());
  });

  test('a park write that matches no row (the claim is no longer ours) is reported NOT parked', async () => {
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => { if (patch.sent_at) throw new Error('db down'); return 1; };
    mockTableHandlers.scheduled_services.update = (chain, patch) => (patch.card_link_sent_at instanceof Date && patch.card_link_sent_at.getTime() > Date.now() + 365 * 24 * 3600 * 1000 ? 0 : 1);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.action).toBe('sent');
    expect(mockNotifyAdmin).toHaveBeenCalledWith('billing', expect.stringContaining('marker failed'), expect.stringContaining('could not be parked'), expect.objectContaining({ metadata: expect.objectContaining({ claim_parked: false }) }));
  });

  test('the template dark lever gates auto-secure enrollment too', async () => {
    mockGetTemplate.mockResolvedValueOnce(null);
    mockFindConsentedChargeableCard.mockResolvedValue({ id: 'pm-row-1', stripe_payment_method_id: 'pm_x' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('template_inactive');
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
    expect(mockFindConsentedChargeableCard).not.toHaveBeenCalled();
    mockFindConsentedChargeableCard.mockResolvedValue(null);
  });

  test('a FRESH claim (not stale) never gets adopted', async () => {
    mockTableHandlers.scheduled_services = {
      first: () => ({ ...VISIT, card_link_sent_at: new Date() }),
      update: (chain) => (chain.calls.some(([op]) => op === 'whereNull') ? 0 : 1),
    };
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('link_already_sent');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an explicit uncertain provider outcome keeps the claim even when non-retryable', async () => {
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, retryable: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_UNCERTAIN' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('send_outcome_uncertain');
    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(ssUpdates.some((p) => p.card_link_sent_at === null)).toBe(false);
    const reqUpdates = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(reqUpdates.some((p) => p.sent_at instanceof Date)).toBe(true);
  });

  test('an explicit not-sent provider outcome releases the claim even when retryable', async () => {
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, retryable: true, deliveryOutcome: 'not_sent', code: 'PROVIDER_RETRYABLE' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('send_blocked:PROVIDER_RETRYABLE');
    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(ssUpdates.some((p) => p.card_link_sent_at === null)).toBe(true);
  });

  test('blocked send releases the claim and the pending row', async () => {
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, blocked: true, code: 'SUPPRESSED' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('send_blocked:SUPPRESSED');

    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    // Claim taken, then released back to NULL.
    expect(ssUpdates.some((p) => p.card_link_sent_at instanceof Date)).toBe(true);
    expect(ssUpdates.some((p) => p.card_link_sent_at === null)).toBe(true);
    const dels = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'del'));
    expect(dels).toHaveLength(1);
  });
});

// Codex r9 on #5244: a cancel that took the visit lock first and committed
// while this writer waited must not get a fresh request row or a text — the
// liveness check runs again on the row the lock returns.
describe('liveness is re-read under the visit lock', () => {
  const cancelledUnderLock = () => {
    mockTableHandlers.scheduled_services = {
      ...(mockTableHandlers.scheduled_services || {}),
      first: (chain) => (chain.calls.some(([op]) => op === 'forUpdate')
        ? { id: VISIT.id, status: 'cancelled' }
        : { ...VISIT }),
    };
  };

  test('inline: a visit cancelled while waiting on the lock gets no request row', async () => {
    cancelledUnderLock();
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow', delivery: 'inline' });
    expect(res.reason).toBe('visit_not_live');
    const inserts = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
  });

  test('SMS re-send of an existing pending token: a visit cancelled after the fast-path read gets no text and the claim is released', async () => {
    cancelledUnderLock();
    mockTableHandlers.appointment_card_requests = {
      ...(mockTableHandlers.appointment_card_requests || {}),
      first: () => ({ id: 'req-existing', status: 'pending', token: 'existingToken12345678ab' }),
    };
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('visit_not_live');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(ssUpdates.some((p) => p.card_link_sent_at === null)).toBe(true);
    const dels = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'del'));
    expect(dels).toHaveLength(0);
  });

  test('SMS: a visit cancelled while waiting on the lock gets no row, no text, and the claim is released', async () => {
    cancelledUnderLock();
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('visit_not_live');
    const inserts = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(ssUpdates.some((p) => p.card_link_sent_at === null)).toBe(true);
  });
});

describe('inline delivery (the /book wizard card step)', () => {
  test('creates the tokenized capture with no SMS and no one-text claim', async () => {
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'book_flow', delivery: 'inline' });
    expect(res.action).toBe('link_created');
    expect(res.requested).toBe(true);
    // Current mint shape: 22-char base64url (randomBytes(16)) — sized so the
    // SMS link fits 2 GSM segments; legacy 64-hex rows stay resolvable.
    expect(res.secureUrl).toMatch(/\/secure\/[A-Za-z0-9_-]{22}$/);

    const insert = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'))[0];
    expect(insert[1]).toMatchObject({ status: 'pending', trigger: 'book_flow' });
    expect(insert[1].sent_at).toBeUndefined();

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    // card_link_sent_at untouched: the visit stays eligible for its one
    // future text if the customer abandons the inline step.
    const ssUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'));
    expect(ssUpdates).toHaveLength(0);
  });

  test('the inactive template dark lever gates inline too — no link while dark', async () => {
    mockGetTemplate.mockResolvedValueOnce(null);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline' });
    expect(res.reason).toBe('template_inactive');
    expect(res.secureUrl).toBeUndefined();
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
  });

  test('re-running returns the SAME pending link, never a second row', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ id: 'req-1', status: 'pending', token: 'c'.repeat(64) });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline' });
    expect(res.action).toBe('link_created');
    expect(res.requested).toBe(false);
    expect(res.secureUrl).toMatch(new RegExp(`/secure/${'c'.repeat(64)}$`));
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
  });

  test('inline still honors exemptions and saved-method auto-secure', async () => {
    mockResolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-9' });
    const exempt = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline' });
    expect(exempt.reason).toBe('payer_billed');

    mockFindConsentedChargeableCard.mockResolvedValueOnce({ id: 'pm-row-1', stripe_payment_method_id: 'pm_x' });
    const secured = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline' });
    expect(secured.action).toBe('auto_secured');
  });

  test('a customer with no phone can still get an inline link (SMS path would skip)', async () => {
    mockTableHandlers.customers.first = () => ({ ...CUSTOMER, phone: null });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline' });
    expect(res.action).toBe('link_created');
  });
});

describe('inPerson option (Book at the Table, owner 2026-11-02)', () => {
  test('existing customer + inPerson → the page is offered (link_created)', async () => {
    mockTableHandlers.scheduled_services.priorCompletedFirst = () => ({ id: 'svc-older' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'admin', delivery: 'inline', inPerson: true });
    expect(res.action).toBe('link_created');
    expect(res.requested).toBe(true);
    expect(res.secureUrl).toMatch(/\/secure\/[A-Za-z0-9_-]{22}$/);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('existing customer WITHOUT inPerson → still skipped existing_customer', async () => {
    mockTableHandlers.scheduled_services.priorCompletedFirst = () => ({ id: 'svc-older' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'admin', delivery: 'inline' });
    expect(res).toMatchObject({ requested: false, action: 'skipped', reason: 'existing_customer' });
    expect(res.secureUrl).toBeUndefined();
  });

  test('existing customer with a consented saved card + inPerson → still auto_secured', async () => {
    mockTableHandlers.scheduled_services.priorCompletedFirst = () => ({ id: 'svc-older' });
    mockFindConsentedChargeableCard.mockResolvedValueOnce({ id: 'pm-row-1', stripe_payment_method_id: 'pm_x' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'admin', delivery: 'inline', inPerson: true });
    expect(res).toEqual({ requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' });
  });

  test('inPerson lifts nothing else: payer exemption, unpriced and past visits still skip', async () => {
    mockTableHandlers.scheduled_services.priorCompletedFirst = () => ({ id: 'svc-older' });
    mockResolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-9' });
    const exempt = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline', inPerson: true });
    expect(exempt.reason).toBe('payer_billed');

    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, estimated_price: null });
    const unpriced = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline', inPerson: true });
    expect(unpriced.reason).toBe('unpriced_visit');

    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, scheduled_date: '2020-01-01' });
    const past = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline', inPerson: true });
    expect(past.reason).toBe('visit_in_past');
  });

  test('inPerson does not bypass the gate', async () => {
    delete process.env.APPOINTMENT_CARD_REQUEST;
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline', inPerson: true });
    expect(res.reason).toBe('gate_off');
  });
});

describe('GATE_CARD_ASK_RETURNING_ONETIME end-to-end inside requestCardForAppointment', () => {
  afterEach(() => {
    delete process.env.GATE_CARD_ASK_RETURNING_ONETIME;
    delete process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE;
  });

  test('live gate with valid SINCE sends 1 SMS to returning cardless one-time customer, fails closed on saved-card error, and skips pre-cutoff backlog', async () => {
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = '2026-12-15T13:00:00Z';
    const postCutoffVisit = {
      ...VISIT,
      is_recurring: false,
      recurring_parent_id: null,
      recurring_pattern: null,
      is_callback: false,
      created_at: '2026-12-16T14:00:00Z',
    };
    mockTableHandlers.scheduled_services = {
      first: (chain) => {
        if (chain.calls.some((c) => c[0] === 'whereRaw')) return null;
        return { ...postCutoffVisit };
      },
      priorCompletedFirst: () => ({ id: 'svc-older' }),
    };

    const sent = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline' });
    expect(sent.requested).toBe(true);
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);

    mockSendCustomerMessage.mockClear();
    mockFindConsentedChargeableCard.mockRejectedValueOnce(new Error('stripe lookup timeout'));
    const failedClosed = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline' });
    expect(failedClosed).toMatchObject({ requested: false, action: 'skipped', reason: 'saved_method_lookup_failed' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    const backlogVisit = { ...postCutoffVisit, created_at: '2026-12-14T18:00:00Z' };
    mockTableHandlers.scheduled_services.first = (chain) => (
      chain.calls.some((c) => c[0] === 'whereRaw') ? null : { ...backlogVisit }
    );
    const backlogSkip = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline' });
    expect(backlogSkip).toMatchObject({ requested: false, action: 'skipped', reason: 'existing_customer' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('dateLineFor', () => {
  test('renders a clause for a real date and empty for junk', () => {
    expect(_test.dateLineFor('2099-07-20')).toMatch(/^ on \w{3}, Jul 20$/);
    expect(_test.dateLineFor(null)).toBe('');
    expect(_test.dateLineFor('nonsense')).toBe('');
  });
});

// ── /secure/:token capture lifecycle ──

const REQUEST = {
  id: 'req-1',
  scheduled_service_id: 'svc-1',
  customer_id: 'cust-1',
  status: 'pending',
  token: 'a'.repeat(64),
  stripe_setup_intent_id: null,
};
const GOOD_INTENT = {
  id: 'seti_1',
  status: 'succeeded',
  payment_method: 'pm_stripe_9',
  // Stamped at mint with the consent text version the page rendered.
  metadata: { purpose: 'appointment_card_request', request_id: 'req-1', consent_text_version: CURRENT_CONSENT_VERSION },
};

describe('verifySecureCardIntent — trust re-derived from Stripe, never the client', () => {
  test.each([
    ['not succeeded', { ...GOOD_INTENT, status: 'requires_payment_method' }],
    ['wrong purpose', { ...GOOD_INTENT, metadata: { purpose: 'estimate_recurring_card', request_id: 'req-1' } }],
    ['another request\'s intent', { ...GOOD_INTENT, metadata: { purpose: 'appointment_card_request', request_id: 'req-OTHER' } }],
    ['no payment method', { ...GOOD_INTENT, payment_method: null }],
  ])('rejects a live intent that is %s', async (_label, intent) => {
    mockRetrieveSetupIntent.mockResolvedValueOnce(intent);
    const res = await _test.verifySecureCardIntent({ request: REQUEST, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, reason: 'intent_mismatch' });
  });

  test('accepts a succeeded intent pinned to this request', async () => {
    mockRetrieveSetupIntent.mockResolvedValueOnce(GOOD_INTENT);
    const res = await _test.verifySecureCardIntent({ request: REQUEST, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true, stripePaymentMethodId: 'pm_stripe_9', setupIntentId: 'seti_1' });
  });

  test('Stripe retrieval failure fails closed', async () => {
    mockRetrieveSetupIntent.mockRejectedValueOnce(new Error('stripe down'));
    const res = await _test.verifySecureCardIntent({ request: REQUEST, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, reason: 'verification_failed' });
  });
});

describe('completeSecureCardCapture — save → consent → enroll → complete', () => {
  beforeEach(() => {
    mockAssertTerms.mockReset().mockResolvedValue(null);
    mockTableHandlers = {
      appointment_card_requests: { first: () => ({ ...REQUEST }) },
      payment_methods: { first: () => null },
      customers: { first: () => ({ ...CUSTOMER }) },
      scheduled_services: { first: () => ({ ...VISIT }) },
    };
    mockRetrieveSetupIntent.mockResolvedValue(GOOD_INTENT);
  });

  test('a request marked for the estimate terms saves nothing until they are recorded, then completes (terms_required)', async () => {
    mockAssertTerms.mockResolvedValueOnce({ ok: false, status: 409, code: 'terms_required' });
    const refused = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(refused).toEqual({ ok: false, code: 'terms_required' });
    expect(mockAssertTerms).toHaveBeenCalledWith(expect.objectContaining({ id: REQUEST.id }));
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockRecordConsent).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
    const allowed = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(allowed.ok).toBe(true);
    expect(mockSavePaymentMethod).toHaveBeenCalled();
  });

  test('a mark that lands after the pre-claim read fails the claim CAS: terms_required, nothing saved', async () => {
    // The pre-claim reads see the row unmarked; the in-person route marks it before the
    // claim. The claim's CAS carries the judged value, misses, and the re-read sees the mark.
    mockTableHandlers.appointment_card_requests.first = (chain, ...cols) => ({
      ...REQUEST, in_person_terms_required: cols.includes('in_person_terms_required'),
    });
    let claimWhere = null;
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => {
      if (patch.status !== 'completing') return 1;
      claimWhere = chain.calls.find((c) => c[0] === 'where')?.[1];
      return 0;
    };
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'terms_required' });
    expect(claimWhere).toEqual({ id: 'req-1', status: 'pending', in_person_terms_required: false });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
  });

  test('visit cancelled since page load → no_longer_needed, nothing saved', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, status: 'cancelled' });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'no_longer_needed' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockRecordConsent).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
  });

  test("a 'rescheduled' visit refuses completion — no save/enroll until the visit is re-slotted", async () => {
    // The reschedule-request row is a placeholder with no real slot; Auto
    // Pay must not be enrolled against it. Once the rebooker restores
    // 'confirmed', a page re-POST / webhook redelivery completes normally.
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, status: 'rescheduled' });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'no_longer_needed' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
  });

  test('payer attached since page load → no_longer_needed (never the wrong party)', async () => {
    mockResolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-7' });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'no_longer_needed' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });

  test('payer re-check failure refuses completion but stays retryable', async () => {
    mockResolveForInvoice.mockRejectedValueOnce(new Error('payer db down'));
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'completion_failed' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });

  test("the sticky-window consent marker is stamped from the completing tab's echoed disclosure version", async () => {
    // Frozen fee terms present (stamped at render) — the consent stamp rides them.
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, no_show_fee_amount: '49.00', cancel_window_hours: 24 });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', disclosureVersion: 'sticky_v1' });
    expect(res).toEqual({ ok: true });
    const completed = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.status === 'completed');
    expect(completed.sticky_window_disclosed).toBe(true);
    expect(completed.fee_agreed_at).toEqual(expect.any(Date));
  });

  test('a missing/legacy echo (old bundle, webhook backstop) stamps NON-sticky alongside the consent — never chargeable under unseen terms', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, no_show_fee_amount: '49.00', cancel_window_hours: 24 });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true });
    const completed = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.status === 'completed');
    expect(completed.sticky_window_disclosed).toBe(false);
  });

  test('webhook-first race: the browser\'s later /complete records its consent echo on the completed row (Codex #3342 r7)', async () => {
    const updates = [];
    mockTableHandlers.appointment_card_requests.first = () => ({
      ...REQUEST, status: 'completed', stripe_setup_intent_id: 'seti_1',
      fee_agreed_at: new Date(), sticky_window_disclosed: false,
    });
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => { updates.push(patch); return 1; };
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', disclosureVersion: 'sticky_v1' });
    expect(res).toEqual({ ok: true, alreadyCompleted: true });
    expect(updates.some((p) => p.sticky_window_disclosed === true)).toBe(true);
  });

  test('webhook-first race: a FAILED or zero-row echo write NACKs instead of acking — the client keeps its 3DS params and a reload retries (pre-push r8 P1)', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({
      ...REQUEST, status: 'completed', stripe_setup_intent_id: 'seti_1',
      fee_agreed_at: new Date(), sticky_window_disclosed: false,
    });
    // Zero rows moved (the row changed under us) — never acked as recorded.
    mockTableHandlers.appointment_card_requests.update = () => 0;
    let res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', disclosureVersion: 'sticky_v1' });
    expect(res).toEqual({ ok: false, code: 'consent_echo_failed' });
    // Thrown write — same NACK; this update is the SOLE writer of the
    // webhook-first consent marker, so a swallowed failure would lose the
    // disclosed sticky window permanently.
    mockTableHandlers.appointment_card_requests.update = () => { throw new Error('db down'); };
    res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', disclosureVersion: 'sticky_v1' });
    expect(res).toEqual({ ok: false, code: 'consent_echo_failed' });
  });

  test('LOST-CLAIM webhook-first race: the webhook wins between the browser\'s read and its claim — the echo still records (Codex #3342 r9)', async () => {
    // Initial read sees pending, so the completed-row recovery in
    // completeSecureCardCapture never runs; the claim then misses because
    // the webhook completed the row (non-sticky, no echo available). The
    // lost-claim path must route the fresh completed row through the same
    // consent-echo recording, or this interleaving silently keeps the
    // reschedule-then-cancel dodge.
    mockRetrieveSetupIntent.mockResolvedValueOnce(GOOD_INTENT);
    let reads = 0;
    const updates = [];
    mockTableHandlers.appointment_card_requests.first = () => {
      reads += 1;
      if (reads === 1) return { ...REQUEST }; // still pending at the browser's read
      return {
        id: 'req-1', status: 'completed', updated_at: new Date(),
        stripe_setup_intent_id: 'seti_1', fee_agreed_at: new Date(), sticky_window_disclosed: false,
      };
    };
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => {
      updates.push(patch);
      return patch.status === 'completing' ? 0 : 1; // the webhook won the claim
    };
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', disclosureVersion: 'sticky_v1' });
    expect(res).toEqual({ ok: true, alreadyCompleted: true });
    expect(updates.some((p) => p.sticky_window_disclosed === true)).toBe(true);
  });

  test('LOST-CLAIM webhook-first race: a failed echo write NACKs here too — never acked as recorded', async () => {
    mockRetrieveSetupIntent.mockResolvedValueOnce(GOOD_INTENT);
    let reads = 0;
    mockTableHandlers.appointment_card_requests.first = () => {
      reads += 1;
      if (reads === 1) return { ...REQUEST };
      return {
        id: 'req-1', status: 'completed', updated_at: new Date(),
        stripe_setup_intent_id: 'seti_1', fee_agreed_at: new Date(), sticky_window_disclosed: false,
      };
    };
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.status === 'completing' ? 0 : 0);
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', disclosureVersion: 'sticky_v1' });
    expect(res).toEqual({ ok: false, code: 'consent_echo_failed' });
  });

  test('webhook-first race: a mismatched SetupIntent or missing echo records NOTHING on the completed row', async () => {
    const updates = [];
    mockTableHandlers.appointment_card_requests.first = () => ({
      ...REQUEST, status: 'completed', stripe_setup_intent_id: 'seti_OTHER',
      fee_agreed_at: new Date(), sticky_window_disclosed: false,
    });
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => { updates.push(patch); return 1; };
    // Mismatched intent + valid echo.
    await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', disclosureVersion: 'sticky_v1' });
    // Matching intent + NO echo.
    mockTableHandlers.appointment_card_requests.first = () => ({
      ...REQUEST, status: 'completed', stripe_setup_intent_id: 'seti_1',
      fee_agreed_at: new Date(), sticky_window_disclosed: false,
    });
    await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(updates.some((p) => 'sticky_window_disclosed' in p)).toBe(false);
  });

  test('happy path: saves, records consent, enrolls, marks the row completed', async () => {
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1', ip: '1.2.3.4', userAgent: 'jest' });
    expect(res).toEqual({ ok: true });
    expect(mockSavePaymentMethod).toHaveBeenCalledWith('cust-1', 'pm_stripe_9', expect.objectContaining({ enableAutopay: false, makeDefault: false }));
    expect(mockRecordConsent).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      stripePaymentMethodId: 'pm_stripe_9',
      source: 'appointment_card_request',
      ip: '1.2.3.4',
    }));
    expect(mockEnrollConsentedMethod).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      paymentMethodId: 'pm-row-9',
      source: 'save_card_consent',
    }));
    const updates = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    // Claimed pending → completing BEFORE the side effects, completed after.
    expect(updates[0]).toMatchObject({ status: 'completing' });
    expect(updates.find((p) => p.status === 'completed')).toMatchObject({
      stripe_payment_method_id: 'pm_stripe_9',
      payment_method_id: 'pm-row-9',
    });
  });

  // Reprice/card-completion serialization (Codex #5253 follow-up): the
  // pending→completing claim and the completing→completed write each take
  // this visit's scheduled-invoice mint lock — the SAME lock
  // admin-schedule.js acquires before it ever reads this row or checks for
  // a 'completing' request — so the two sides serialize on one point
  // instead of racing a plain read against a plain UPDATE.
  test('the pending → completing claim takes this visit\'s scheduled-invoice mint lock', async () => {
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true });
    expect(mintLockCalls('svc-1').length).toBeGreaterThanOrEqual(1);
  });

  test('the completing → completed write re-acquires the same mint lock, in its own transaction (never spanning the Stripe re-read)', async () => {
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true });
    // Two lock acquisitions total: the claim, then the final write.
    expect(mintLockCalls('svc-1').length).toBe(2);
    // Every Stripe SetupIntent read this function makes runs OUTSIDE any
    // transaction, so the transaction-scoped mint lock is never held across
    // a network call.
    expect(mockStripeCallTrxDepths.length).toBeGreaterThanOrEqual(1);
    expect(mockStripeCallTrxDepths.every((d) => d === 0)).toBe(true);
    expect(mockTrxDepth).toBe(0);
  });

  test('eligibility is re-read UNDER the claim lock — a re-price that zeroed the visit after the pre-claim read refuses the capture and never claims', async () => {
    // Outside a transaction the visit still looks priced (the stale
    // pre-claim read); under the lock it shows the price a re-price save
    // committed in the gap.
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, estimated_price: mockTrxDepth > 0 ? '0.00' : VISIT.estimated_price });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'no_longer_needed' });
    expect(mintLockCalls('svc-1').length).toBe(1);
    const claimed = mockDbTouches.some((t) => t.table === 'appointment_card_requests'
      && (t.chain?.calls || []).some((c) => c[0] === 'update' && c[1]?.status === 'completing'));
    expect(claimed).toBe(false);
  });

  test('a claim that never wins the lock race (a concurrent re-price holds it, then refuses) still stays retryable — no lock leak', async () => {
    // The claim's own UPDATE misses (as if a re-price's guard had already
    // put the row somewhere this claim's WHERE no longer matches) —
    // confirms the lock is acquired and released around the claim attempt
    // itself, not held open on a miss.
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.status === 'completing' ? 0 : 1);
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'completion_in_progress' });
    expect(mintLockCalls('svc-1').length).toBe(1);
  });

  test('the lock is keyed on scheduled_service_id, not the request id — matches the reprice guard\'s own key', async () => {
    await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    const keys = mockRawCalls
      .filter((c) => /pg_advisory_xact_lock/.test(c.sql))
      .map((c) => c.bindings[1]);
    expect(keys.every((k) => k === REQUEST.scheduled_service_id)).toBe(true);
    expect(keys).not.toContain(REQUEST.id);
  });

  test('completion records consent against the DISCLOSED (row-stamped) terms — never re-reads live config (Codex #3153 r1)', async () => {
    // The /secure page RENDER stamped the disclosed fee onto the row; the
    // completion write only records WHEN agreement happened. Re-stamping
    // amounts here would let a config change between render and consent
    // move an agreed fee.
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, no_show_fee_amount: '49.00', cancel_window_hours: 24 });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true });
    const completedPatch = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.status === 'completed');
    expect(completedPatch.fee_agreed_at).toBeInstanceOf(Date);
    expect(completedPatch).not.toHaveProperty('no_show_fee_amount');
    expect(completedPatch).not.toHaveProperty('cancel_window_hours');
  });

  test('an UNSTAMPED row (fee off at render, or pre-stamp link) completes with NO fee consent — the rail skips it', async () => {
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true });
    const completedPatch = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.status === 'completed');
    expect(completedPatch.fee_agreed_at).toBeUndefined();
    expect(completedPatch).not.toHaveProperty('no_show_fee_amount');
  });

  test('lost completion claim (webhook overlap) → no side effects, retryable', async () => {
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.status === 'completing' ? 0 : 1);
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'completion_in_progress' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockRecordConsent).not.toHaveBeenCalled();
  });

  test('lost claim whose winner already finished → idempotent alreadyCompleted', async () => {
    let reads = 0;
    mockTableHandlers.appointment_card_requests.first = () => {
      reads += 1;
      return reads === 1 ? { ...REQUEST } : { ...REQUEST, status: 'completed' };
    };
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.status === 'completing' ? 0 : 1);
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true, alreadyCompleted: true });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });

  test('a stale completing claim (dead worker) is adopted by one retrier', async () => {
    const oldStamp = new Date(Date.now() - 60 * 60 * 1000);
    let reads = 0;
    mockTableHandlers.appointment_card_requests.first = () => {
      reads += 1;
      return reads === 1 ? { ...REQUEST } : { ...REQUEST, status: 'completing', updated_at: oldStamp };
    };
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.status === 'completing' ? 0 : 1);
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true });
    expect(mockSavePaymentMethod).toHaveBeenCalled();
  });

  test('a FRESH completing claim stays in-progress (never adopted)', async () => {
    let reads = 0;
    mockTableHandlers.appointment_card_requests.first = () => {
      reads += 1;
      return reads === 1 ? { ...REQUEST } : { ...REQUEST, status: 'completing', updated_at: new Date() };
    };
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.status === 'completing' ? 0 : 1);
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'completion_in_progress' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });

  test('a side-effect failure reverts the claim so retries can complete', async () => {
    mockSavePaymentMethod.mockRejectedValueOnce(new Error('stripe down'));
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'completion_failed' });
    const updates = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(updates.some((p) => p.status === 'completing')).toBe(true);
    expect(updates.some((p) => p.status === 'pending')).toBe(true);
  });

  test('already completed → idempotent ok, nothing re-runs', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'completed' });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true, alreadyCompleted: true });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
  });

  test('a card belonging to ANOTHER customer is refused and surfaced', async () => {
    mockTableHandlers.payment_methods.first = () => ({ id: 'pm-row-X', customer_id: 'cust-OTHER' });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'pm_ownership_mismatch' });
    expect(mockNotifyAdmin).toHaveBeenCalled();
    expect(mockRecordConsent).not.toHaveBeenCalled();
  });

  test('existing enrollment-scoped consent is not re-recorded', async () => {
    mockHasEnrollmentScopedConsent.mockResolvedValueOnce(true);
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: true });
    expect(mockRecordConsent).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).toHaveBeenCalled();
  });

  test('enrollment refusal stays retryable — never a completed-but-unprotected row', async () => {
    mockEnrollConsentedMethod.mockResolvedValueOnce({ enrolled: false, reason: 'method_not_found' });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'completion_failed' });
    expect(mockNotifyAdmin).toHaveBeenCalled();
    const updates = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(updates.some((p) => p.status === 'completed')).toBe(false);
    // The claim reverts so the page re-POST / webhook redelivery can retry.
    expect(updates.some((p) => p.status === 'pending')).toBe(true);
  });

  test('unverifiable intent never writes anything', async () => {
    mockRetrieveSetupIntent.mockResolvedValueOnce({ ...GOOD_INTENT, status: 'requires_action' });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'intent_mismatch' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockRecordConsent).not.toHaveBeenCalled();
    expect(touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))).toHaveLength(0);
  });
});

describe('completeSecureCardCaptureFromWebhook — durability backstop', () => {
  beforeEach(() => {
    mockTableHandlers = {
      appointment_card_requests: { first: () => ({ ...REQUEST }) },
      payment_methods: { first: () => null },
      customers: { first: () => ({ ...CUSTOMER }) },
      scheduled_services: { first: () => ({ ...VISIT }) },
    };
    mockRetrieveSetupIntent.mockResolvedValue(GOOD_INTENT);
  });

  test('pending request + matching signed intent completes; the ONLY Stripe read is the in-claim retirement re-read', async () => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    const res = await completeSecureCardCaptureFromWebhook(GOOD_INTENT);
    expect(res).toEqual({ ok: true });
    // The signed payload is trusted for verification (no pre-claim
    // retrieve); the one read is the retirement check under the claim.
    expect(mockRetrieveSetupIntent).toHaveBeenCalledTimes(1);
    expect(mockRetrieveSetupIntent).toHaveBeenCalledWith('seti_1');
    expect(mockSavePaymentMethod).toHaveBeenCalledWith('cust-1', 'pm_stripe_9', expect.anything());
    expect(mockEnrollConsentedMethod).toHaveBeenCalled();
  });

  // "Use a different payment method" (customer report 2026-09-08): the
  // webhook trusts its event payload — the intent AS IT SUCCEEDED — so a
  // retirement stamped after the event must be caught under the claim, or
  // the replaced card gets saved and enrolled anyway.
  test('a capture retired under the claim is refused and the claim reverted — never saved or enrolled', async () => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    mockRetrieveSetupIntent.mockResolvedValue({ ...GOOD_INTENT, metadata: { ...GOOD_INTENT.metadata, retired: 'true', replaced_by: 'seti_2' } });
    const res = await completeSecureCardCaptureFromWebhook(GOOD_INTENT);
    expect(res).toEqual({ ok: false, code: 'intent_mismatch' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
    const updates = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'update')).map(([, patch]) => patch);
    expect(updates.some((p) => p.status === 'completing')).toBe(true);
    expect(updates.some((p) => p.status === 'pending')).toBe(true);
    expect(updates.some((p) => p.status === 'completed')).toBe(false);
  });

  // codex #5434 r1 P1 (pre-push hook on the attestation round): the webhook
  // backstop carries no browser attestation, so the intent's OWN stamp — the
  // consent text version the page it was minted for rendered — decides. An
  // older tab's intent completed after a copy change is refused: nothing
  // saved, recorded or enrolled, the claim reverts (a fresh page load mints
  // under the current text), the office gets one bell, and the webhook acks
  // (a permanent code, not a retry).
  test.each([
    ['a stale stamp (minted under older copy)', { ...GOOD_INTENT.metadata, consent_text_version: 'v11_2026-08-25' }],
    ['no stamp (minted before stamps existed)', { purpose: 'appointment_card_request', request_id: 'req-1' }],
  ])('an intent carrying %s is refused under the claim (consent_version_stale) — never saved, recorded or enrolled', async (_name, metadata) => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    const staleIntent = { ...GOOD_INTENT, metadata };
    mockRetrieveSetupIntent.mockResolvedValue(staleIntent);
    const res = await completeSecureCardCaptureFromWebhook(staleIntent);
    expect(res).toEqual({ ok: false, code: 'consent_version_stale' });
    expect(mockDeferredCaptureConsentVersionCurrent).toHaveBeenCalledWith(staleIntent, expect.objectContaining({ customerId: 'cust-1' }));
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockRecordConsent).not.toHaveBeenCalled();
    expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
    const updates = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'update')).map(([, patch]) => patch);
    expect(updates.some((p) => p.status === 'completing')).toBe(true);
    expect(updates.some((p) => p.status === 'pending')).toBe(true);
    expect(updates.some((p) => p.status === 'completed')).toBe(false);
  });

  test('the browser path refuses the same stale intent the same way (the route maps it to 409 CONSENT_VERSION_STALE)', async () => {
    const { completeSecureCardCapture } = require('../services/appointment-card-request');
    mockRetrieveSetupIntent.mockResolvedValue({ ...GOOD_INTENT, metadata: { ...GOOD_INTENT.metadata, consent_text_version: 'v11_2026-08-25' } });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'consent_version_stale' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    expect(mockRecordConsent).not.toHaveBeenCalled();
  });

  test('an unreadable intent under the claim stays retryable (completion_failed) with the claim reverted', async () => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    mockRetrieveSetupIntent.mockRejectedValue(new Error('stripe down'));
    const res = await completeSecureCardCaptureFromWebhook(GOOD_INTENT);
    expect(res).toEqual({ ok: false, code: 'completion_failed' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
    const updates = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'update')).map(([, patch]) => patch);
    expect(updates.some((p) => p.status === 'pending')).toBe(true);
  });

  test('non-pending request no-ops (the page path won)', async () => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'completed' });
    const res = await completeSecureCardCaptureFromWebhook(GOOD_INTENT);
    expect(res).toEqual({ ok: true, alreadyCompleted: true });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });

  test('a FRESH mid-completion row is retryable, never acked (the retry is durable)', async () => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'completing', updated_at: new Date() });
    const res = await completeSecureCardCaptureFromWebhook(GOOD_INTENT);
    expect(res).toEqual({ ok: false, code: 'completion_in_progress' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });

  test('a STALE mid-completion row is adopted — the webhook is the durable retry', async () => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    const oldStamp = new Date(Date.now() - 60 * 60 * 1000);
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'completing', updated_at: oldStamp });
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => (patch.status === 'completing' ? 0 : 1);
    const res = await completeSecureCardCaptureFromWebhook(GOOD_INTENT);
    expect(res).toEqual({ ok: true });
    expect(mockSavePaymentMethod).toHaveBeenCalled();
  });

  test('wrong purpose or request id never writes', async () => {
    const { completeSecureCardCaptureFromWebhook } = require('../services/appointment-card-request');
    const res = await completeSecureCardCaptureFromWebhook({
      ...GOOD_INTENT,
      metadata: { purpose: 'estimate_recurring_card', request_id: 'req-1' },
    });
    expect(res).toEqual({ ok: false, code: 'intent_mismatch' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });
});

describe('loadSecureCardPageData — page state machine', () => {
  beforeEach(() => {
    mockTableHandlers = {
      appointment_card_requests: { first: () => ({ ...REQUEST }) },
      scheduled_services: { first: () => ({ ...VISIT }) },
      customers: { first: () => ({ ...CUSTOMER }) },
    };
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    mockRetrieveSetupIntent.mockImplementation(echoMintedIntent);
  });

  test('unknown token → null (route 404s, no existence oracle)', async () => {
    mockTableHandlers.appointment_card_requests.first = () => null;
    await expect(loadSecureCardPageData('f'.repeat(64))).resolves.toBeNull();
  });

  test('pending + live visit → ready with a minted intent persisted on the row', async () => {
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res).toMatchObject({
      state: 'ready',
      clientSecret: 'cs_1',
      setupIntentId: 'seti_1',
      firstName: 'Pat',
      serviceType: 'Pest Control',
    });
    const update = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))[0];
    expect(update[1]).toMatchObject({ stripe_setup_intent_id: 'seti_1' });
  });

  test('ready render stamps the DISCLOSED terms onto the pending row — fee frozen at disclosure (Codex #3153 r1)', async () => {
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('ready');
    const stamp = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => 'accepted_amount' in p);
    expect(stamp).toBeTruthy();
    // planContext is null here (gate off) → the page shows NO price, so
    // nothing is accepted: the sticky 0 sentinel pins the row unchargeable
    // by the completion lane (Codex #3153 r2+r3).
    expect(stamp.accepted_amount).toBe(0);
    // The fee stamp is monotonic-DOWN and sentinel-aware (r3): LEAST against
    // any prior render's value, and a prior no-fee render (window 0) wins.
    expect(String(stamp.no_show_fee_amount.__raw)).toContain('LEAST(COALESCE(no_show_fee_amount');
    expect(String(stamp.no_show_fee_amount.__raw)).toContain('CASE WHEN cancel_window_hours = 0 THEN NULL');
    expect(stamp.no_show_fee_amount.bindings).toContain(75);
    expect(String(stamp.cancel_window_hours.__raw)).toContain('LEAST(COALESCE(cancel_window_hours');
    expect(stamp.cancel_window_hours.bindings).toContain(24);
    // The render must NOT write the sticky-window marker (Codex #3342 r5
    // P1): render-time seeding poisons rows across a rolling deploy. The
    // marker is consent-time-only, stamped by the completion tail from the
    // completing tab's echoed disclosure version.
    expect(stamp.sticky_window_disclosed).toBeUndefined();
    // Consent is NOT recorded at render — only /complete stamps fee_agreed_at.
    expect(stamp.fee_agreed_at).toBeUndefined();
  });

  test('with the price DISPLAYED (planContext present) the render freezes it as the completion cap', async () => {
    const plans = require('../services/secure-appointment-plans');
    const spy = jest.spyOn(plans, 'deriveSecurePlanContext')
      .mockResolvedValueOnce({ mode: 'one_time', perVisit: 135, selected: null });
    try {
      const res = await loadSecureCardPageData(REQUEST.token);
      expect(res.state).toBe('ready');
      const stamp = touches('appointment_card_requests')
        .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
        .map(([, patch]) => patch)
        .find((p) => 'accepted_amount' in p);
      // Monotonic-DOWN + sticky no-price sentinel (r3): a display can lower
      // the frozen cap, never raise it, and a prior no-price render wins.
      expect(String(stamp.accepted_amount.__raw)).toContain('CASE WHEN accepted_amount = 0 THEN 0 ELSE LEAST(COALESCE(accepted_amount');
      expect(stamp.accepted_amount.bindings).toContain(135);
      // A priced display is not a pin — the manual-collect bell stays quiet.
      expect(mockNotifyAdmin).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('the rodent setup disclosure freezes with a sticky ZERO sentinel (codex #3591 r15/r17 P1)', async () => {
    const plans = require('../services/secure-appointment-plans');
    const stampFor = async (ctx) => {
      const spy = jest.spyOn(plans, 'deriveSecurePlanContext').mockResolvedValueOnce(ctx);
      try {
        await loadSecureCardPageData(REQUEST.token);
        // Touches accumulate across renders in this file — take the LAST stamp.
        return touches('appointment_card_requests')
          .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
          .map(([, patch]) => patch)
          .filter((p) => 'accepted_setup_fee' in p)
          .pop();
      } finally { spy.mockRestore(); }
    };
    // Unwaived setup displayed → monotonic-down with the zero sentinel guard.
    const shown = await stampFor({ mode: 'recurring', perVisit: 89, visitsPerYear: 4, annualBase: 356, prepay: { total: 437.2, discount: 17.8, ratePctLabel: '5%' }, setupFee: { amount: 99, waivedWithPrepay: false }, selected: null });
    expect(String(shown.accepted_setup_fee.__raw)).toContain('CASE WHEN accepted_setup_fee = 0 THEN 0 ELSE LEAST(COALESCE(accepted_setup_fee');
    expect(shown.accepted_setup_fee.bindings).toContain(99);
    // Recurring plan with NO unwaived setup (fee disabled / member) → sticky 0, never NULL.
    const none = await stampFor({ mode: 'recurring', perVisit: 89, visitsPerYear: 4, annualBase: 356, prepay: { total: 338.2, discount: 17.8, ratePctLabel: '5%' }, setupFee: null, selected: null });
    expect(none.accepted_setup_fee.bindings).toEqual([0, 0]);
    // No plan displayed → the column is left UNTOUCHED (codex r29 P1: a
    // NULL write here would erase a cap frozen by an earlier successful
    // render, and submit reads NULL as "price live").
    const before = touches('appointment_card_requests').length;
    const spy = jest.spyOn(plans, 'deriveSecurePlanContext').mockResolvedValueOnce({ mode: 'one_time', perVisit: 135, selected: null });
    try { await loadSecureCardPageData(REQUEST.token); } finally { spy.mockRestore(); }
    const oneTimePatches = touches('appointment_card_requests').slice(before)
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch);
    expect(oneTimePatches.length).toBeGreaterThan(0);
    expect(oneTimePatches.some((p) => 'accepted_setup_fee' in p)).toBe(false);
  });

  test('a plan-context derivation FAILURE renders unavailable and stamps NOTHING — a hiccup is never a no-price consent (#3175 hardening)', async () => {
    const plans = require('../services/secure-appointment-plans');
    const spy = jest.spyOn(plans, 'deriveSecurePlanContext')
      .mockRejectedValueOnce(new Error('db timeout'));
    try {
      const res = await loadSecureCardPageData(REQUEST.token);
      // The existing unavailable path: no form, no SetupIntent handed out —
      // a page reload retries against healthy dependencies.
      expect(res.state).toBe('unavailable');
      expect(res.clientSecret).toBeUndefined();
      // NOTHING was stamped: the sticky accepted_amount=0 sentinel is a
      // consent statement ("the page displayed no price"), permanent by
      // design — a transient failure must never write it, or any other
      // disclosure column.
      const stamp = touches('appointment_card_requests')
        .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
        .map(([, patch]) => patch)
        .find((p) => 'accepted_amount' in p || 'no_show_fee_amount' in p);
      expect(stamp).toBeUndefined();
      expect(mockNotifyAdmin).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('pinning the no-price sentinel fires the billing bell ON THE TRANSITION — and not on re-render of an already-0 row', async () => {
    // First render: policy null (gate off in this harness), row never
    // stamped (accepted_amount undefined/null) → pin + one bell.
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('ready');
    const bells = mockNotifyAdmin.mock.calls.filter(([category]) => category === 'billing');
    expect(bells).toHaveLength(1);
    expect(bells[0][1]).toContain('without a price');
    expect(bells[0][3]).toMatchObject({
      metadata: {
        // customerId is what notification-service's internal-test-account
        // suppression keys on — omit it and the demo account rings.
        customerId: REQUEST.customer_id,
        scheduledServiceId: REQUEST.scheduled_service_id,
        appointmentCardRequestId: REQUEST.id,
        reason: 'no_price_displayed',
      },
    });

    // Re-render of the already-pinned row (the stamp re-confirms 0): silent.
    mockNotifyAdmin.mockClear();
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, accepted_amount: '0.00' });
    const res2 = await loadSecureCardPageData(REQUEST.token);
    expect(res2.state).toBe('ready');
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  test('a FAILED stamp never bells — the pin did not persist, unavailable renders instead', async () => {
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => ('accepted_amount' in patch ? 0 : 1);
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('unavailable');
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
  });

  test('the page GET reads the fee disclosure ONCE — note and stamp share a single snapshot (Codex #3153 r4, source contract)', () => {
    const src = require('fs').readFileSync(require.resolve('../services/appointment-card-request.js'), 'utf8');
    const fn = src.slice(
      src.indexOf('async function loadSecureCardPageData'),
      src.indexOf('// ── No-show / late-cancel fee rail'),
    );
    expect(fn).toContain('readCancelFeeDisclosure()');
    // A second config read inside the GET could diverge from the note the
    // payload returns — the stamp must consume the same snapshot object.
    expect(fn).not.toContain('cardHoldNoShowFee');
    expect(fn).not.toContain('cardHoldCancelWindowHours');
  });

  test('a FAILED disclosure stamp renders unavailable — never a form over terms the row does not carry (pre-push r2 P0)', async () => {
    mockTableHandlers.appointment_card_requests.update = (chain, patch) => ('accepted_amount' in patch ? 0 : 1);
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('unavailable');
    expect(res.clientSecret).toBeUndefined();
  });

  test('completed request → secured (no new intent minted)', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'completed' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
  });

  test('secured render repeats the FROZEN fee terms for a page-consented row (Codex #3153 r8)', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({
      ...REQUEST, status: 'completed', no_show_fee_amount: '75.00', cancel_window_hours: 24,
    });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    // Row values, never live config — and the exact enforced window stated.
    // No sticky marker on the row → the terms it ACCEPTED, without the
    // reset sentence (pre-push r8 P1): legacy rows are never sticky-charged
    // and must never be shown the sticky rule.
    expect(res.cancelFeeNote).toBe('A $75 fee applies only to no-shows or cancellations less than 24 hours before your visit. Rescheduling is always free.');
  });

  test('secured render for a recurring visit with frozen terms carries NO fee note — the rail never enforces them (owner ruling 2026-10-29)', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({
      ...REQUEST, status: 'completed', no_show_fee_amount: '75.00', cancel_window_hours: 24,
    });
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, is_recurring: true, recurring_pattern: 'quarterly' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    expect(res.cancelFeeNote).toBeNull();
  });

  test('a sticky-marked row\'s secured render carries the reset sentence it consented to', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({
      ...REQUEST, status: 'completed', no_show_fee_amount: '75.00', cancel_window_hours: 24, sticky_window_disclosed: true,
    });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    expect(res.cancelFeeNote).toBe('A $75 fee applies only to no-shows or cancellations less than 24 hours before your visit. Rescheduling is always free, though a reschedule made within 24 hours doesn\'t reset the cancellation window.');
  });

  test('secured render for a satisfied (auto-secured) row carries NO fee note — no disclosure means no fee', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'satisfied' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    expect(res.cancelFeeNote).toBeNull();
  });

  test('a mid-completion row renders secured, never the card form again', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'completing', updated_at: new Date() });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
  });

  test('the disclosure echo token rides ONLY the ready payload — secured/completing/closed carry no stickyDisclosureVersion (Codex #3342 r8 P1)', async () => {
    // A secured payload that carried the version would be latched into the
    // client's sessionStorage; a replayed 3DS return could then upgrade a
    // non-sticky webhook/legacy completion to sticky_window_disclosed=true
    // from a disclosure rendered only AFTER consent.
    const ready = await loadSecureCardPageData(REQUEST.token);
    expect(ready.state).toBe('ready');
    expect(ready.stickyDisclosureVersion).toBe('sticky_v1');

    for (const status of ['completed', 'completing', 'satisfied']) {
      mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status, updated_at: new Date() });
      const res = await loadSecureCardPageData(REQUEST.token);
      expect(res.state).toBe('secured');
      expect('stickyDisclosureVersion' in res).toBe(false);
    }

    mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST });
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, status: 'cancelled' });
    const closed = await loadSecureCardPageData(REQUEST.token);
    expect(closed.state).toBe('closed');
    expect('stickyDisclosureVersion' in closed).toBe(false);
  });

  test('Tap to Pay: the ready payload carries tapSaveCard and the fee number only while GATE_TAP_SAVE_CARD is on', async () => {
    // The hand-off page offers the tap only on this flag, and posts cancelFeeAmount as the
    // fee the customer was shown; a dark gate leaves the payload byte-identical.
    const featureGates = require('../config/feature-gates');
    const plans = require('../services/secure-appointment-plans');
    const priceShown = () => jest.spyOn(plans, 'deriveSecurePlanContext')
      .mockResolvedValueOnce({ mode: 'one_time', perVisit: 135, selected: null });
    const dark = await loadSecureCardPageData(REQUEST.token);
    expect('tapSaveCard' in dark).toBe(false);
    expect('cancelFeeAmount' in dark).toBe(false);

    const before = featureGates.gates.tapSaveCard;
    featureGates.gates.tapSaveCard = true;
    try {
      let spy = priceShown();
      const on = await loadSecureCardPageData(REQUEST.token);
      spy.mockRestore();
      expect(on.state).toBe('ready');
      expect(on.tapSaveCard).toBe(true);
      expect(typeof on.cancelFeeAmount).toBe('number');
      expect(on.cancelFeeNote).toContain(`$${on.cancelFeeAmount}`);

      // The mint refuses a one-time visit whose page showed no price (accepted_amount 0:
      // plan context null, e.g. GATE_SECURE_PLAN_CHOICE off or a commercial property), so
      // the page must not offer a tap that can only fail. The typed save stays.
      const noPrice = await loadSecureCardPageData(REQUEST.token);
      expect(noPrice.state).toBe('ready');
      expect('tapSaveCard' in noPrice).toBe(false);
      expect('cancelFeeAmount' in noPrice).toBe(false);

      // A row an earlier no-price render pinned to the 0 sentinel never qualifies again.
      mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, accepted_amount: '0.00' });
      spy = priceShown();
      const pinned = await loadSecureCardPageData(REQUEST.token);
      spy.mockRestore();
      expect(pinned.state).toBe('ready');
      expect('tapSaveCard' in pinned).toBe(false);

      // A recurring visit bills per application and needs no frozen price.
      mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST });
      mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, is_recurring: true, recurring_pattern: 'quarterly' });
      const recurring = await loadSecureCardPageData(REQUEST.token);
      expect(recurring.state).toBe('ready');
      expect(recurring.tapSaveCard).toBe(true);

      mockTableHandlers.appointment_card_requests.first = () => ({ ...REQUEST, status: 'completed', updated_at: new Date() });
      const secured = await loadSecureCardPageData(REQUEST.token);
      expect(secured.state).toBe('secured');
      expect('tapSaveCard' in secured).toBe(false);
      expect('cancelFeeAmount' in secured).toBe(false);
    } finally {
      featureGates.gates.tapSaveCard = before;
    }
  });

  test('cancelled or past visit → closed (no intent minted)', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, status: 'cancelled' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('closed');
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
  });

  test("a 'rescheduled' visit renders the page CLOSED — never a ready form against the stale date/window", async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, status: 'rescheduled' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res).toMatchObject({ state: 'closed' });
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
  });

  test('a payer attached after the link was minted → closed before the form renders', async () => {
    mockResolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-3' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('closed');
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
  });

  test('Auto Pay enrolled after the link was minted → secured, row healed, no form', async () => {
    mockCustomerOnAutopay.mockResolvedValueOnce(true);
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
    const heal = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.status === 'satisfied');
    expect(heal).toBeTruthy();
  });

  test('a consented saved card acquired after minting → ENROLLED, then secured with the row healed', async () => {
    mockFindConsentedChargeableCard.mockResolvedValueOnce({ id: 'pm-row-7', stripe_payment_method_id: 'pm_x7' });
    // The request row already exists → the auto-secure insert conflicts and
    // the heal path flips it to satisfied.
    mockTableHandlers.appointment_card_requests.returning = () => [];
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('secured');
    // Auto-secured = no page disclosure = no fee — the live fee note must
    // NOT ride this payload (Codex #3153 r9 P2).
    expect(res.cancelFeeNote).toBeNull();
    // Enrollment is the coverage, not the row (completion auto-charge reads
    // active Auto Pay) — it MUST run before the heal.
    expect(mockEnrollConsentedMethod).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodId: 'pm-row-7' }));
    const heal = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
      .map(([, patch]) => patch)
      .find((p) => p.status === 'satisfied');
    expect(heal).toMatchObject({ payment_method_id: 'pm-row-7' });
  });

  test('a saved card whose enrollment is refused renders the form instead of lying', async () => {
    mockFindConsentedChargeableCard.mockResolvedValueOnce({ id: 'pm-row-7', stripe_payment_method_id: 'pm_x7' });
    mockEnrollConsentedMethod.mockResolvedValueOnce({ enrolled: false, reason: 'ach_blocked' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('ready');
    expect(mockCreateAppointmentCardSetupIntent).toHaveBeenCalled();
  });

  test('canceled intent replays walk the generation salt forward', async () => {
    mockCreateAppointmentCardSetupIntent
      .mockResolvedValueOnce({ id: 'seti_dead', status: 'canceled', client_secret: 'cs_dead' })
      .mockResolvedValueOnce({ id: 'seti_2', status: 'requires_payment_method', client_secret: 'cs_2' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('ready');
    expect(res.setupIntentId).toBe('seti_2');
    expect(mockCreateAppointmentCardSetupIntent).toHaveBeenCalledTimes(2);
    expect(mockCreateAppointmentCardSetupIntent.mock.calls[1][0]).toMatchObject({ generation: 1 });
  });

  test('Stripe unconfigured → unavailable, not a crash', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValueOnce(null);
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('unavailable');
  });
});

describe('the email leg (owner delivery rule 2026-07-23: both channels)', () => {
  test('confirmed-dispatched SMS fires the invitation email with funnel-composed vars', async () => {
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'office' });
    expect(res.action).toBe('sent');
    // fire-and-forget — let the microtask settle before asserting
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).toHaveBeenCalledTimes(1);
    expect(mockSendSetupInvitation).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      scheduledServiceId: 'svc-1',
      serviceType: 'Pest Control',
      secureUrl: expect.stringMatching(/\/secure\/[A-Za-z0-9_-]{22}$/),
      dateLine: expect.stringContaining(' on '),
    }));
  });

  test('a definitively blocked SMS sends NOTHING on either channel', async () => {
    mockSendCustomerMessage.mockResolvedValueOnce({ sent: false, blocked: true, code: 'SUPPRESSED' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('send_blocked:SUPPRESSED');
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).not.toHaveBeenCalled();
  });

  test('an UNCERTAIN SMS outcome keeps the email leg dark too', async () => {
    // The claim is consumed (maybe a text left) but nothing is confirmed —
    // the email must not become the channel that guarantees exposure of a
    // bearer link the SMS rails treat as ambiguous.
    mockSendCustomerMessage.mockRejectedValueOnce(new Error('socket hang up'));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res.reason).toBe('send_outcome_uncertain');
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).not.toHaveBeenCalled();
  });

  test('an email-leg failure never changes the funnel result', async () => {
    mockSendSetupInvitation.mockRejectedValueOnce(new Error('sendgrid down'));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1' });
    expect(res).toEqual({ requested: true, action: 'sent', reason: 'sent' });
    await new Promise((r) => setImmediate(r));
  });

  test('inline delivery (the /book card step) never emails — no invite message exists yet', async () => {
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', delivery: 'inline' });
    expect(res.action).toBe('link_created');
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).not.toHaveBeenCalled();
  });
});

// callback_number_needed email-only fallback (owner ruling 2026-09-25, PR
// #4807): a call-level SMS hold for a disclaimed caller ID must not simply
// strand the card/Auto-Pay ask — the AI call pipeline's delivery:'none'
// call is upgraded to an email-only invitation (the SAME invitation email
// that normally only piggybacks a confirmed text, awaited synchronously
// instead of fire-and-forget) when the visit carries the durable
// callback_number_hold_at hold. Twilio is never dialed. No usable email
// (or a send failure) resolves to the exact delivery_suppressed outcome —
// claim released, nothing sent — the same lever every other definitive
// non-send in this funnel already uses.
describe('callback_number_needed email-only fallback (owner ruling 2026-09-25)', () => {
  const HELD_VISIT = { ...VISIT, callback_number_hold_at: new Date(Date.now() - 3600000), call_sms_cleared_at: null };

  beforeEach(() => {
    mockDisclaimedNumberHeldForVisit.mockReset();
    mockDisclaimedNumberHeldForVisit.mockResolvedValue(false);
    mockDisclaimedNumberHoldEvidenceForVisit.mockReset();
    mockDisclaimedNumberHoldEvidenceForVisit.mockResolvedValue(false);
  });

  // Round 6: "held" is now a property of the customer's NUMBER
  // (disclaimed_number_holds), read through disclaimedNumberHeldForVisit;
  // the visit row itself still backs requestCardForAppointment's own load.
  function setHeldVisitFixture(row = HELD_VISIT) {
    mockTableHandlers.scheduled_services.first = () => ({ ...row });
    mockDisclaimedNumberHeldForVisit.mockResolvedValue(true);
    mockDisclaimedNumberHoldEvidenceForVisit.mockResolvedValue(true);
  }

  // Codex round 8 P1: the number on file is held by SOME call (another
  // call/customer disclaimed the same shared line), but this visit's
  // delivery:'none' came from something else (no SMS consent) — no stamp /
  // no hold row from this visit's own source call. Must stay silent: no
  // /secure token minted, no card-invitation email.
  test('a number held by ANOTHER call, with no hold evidence on this visit, stays delivery_suppressed — never emailed', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT });
    mockDisclaimedNumberHeldForVisit.mockResolvedValue(true);
    mockDisclaimedNumberHoldEvidenceForVisit.mockResolvedValue(false);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });
    expect(res.reason).toBe('delivery_suppressed');
    expect(mockDisclaimedNumberHoldEvidenceForVisit).toHaveBeenCalledWith('svc-1');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).not.toHaveBeenCalled();
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(0);
  });

  test('an evidence-read failure stays SILENT (never a confirmed hold)', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT });
    mockDisclaimedNumberHeldForVisit.mockResolvedValue(true);
    mockDisclaimedNumberHoldEvidenceForVisit.mockRejectedValue(new Error('select * from "customers" where "phone" = +19415551234'));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });
    expect(res.reason).toBe('delivery_suppressed');
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).not.toHaveBeenCalled();
  });

  test('disclaimed ANI + email on file: one invitation email, zero SMS, the claim consumed exactly once', async () => {
    setHeldVisitFixture();
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });

    expect(res).toEqual({ requested: true, action: 'sent', reason: 'sent_email_only_disclaimed_ani' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendSetupInvitation).toHaveBeenCalledTimes(1);
    expect(mockSendSetupInvitation).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      scheduledServiceId: 'svc-1',
      serviceType: 'Pest Control',
      secureUrl: expect.stringMatching(/\/secure\/[A-Za-z0-9_-]{22}$/),
    }));
    // One-text-ever claim consumed exactly once (same stamp mechanism a
    // real text would consume).
    const claimUpdates = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && patch.card_link_sent_at instanceof Date));
    expect(claimUpdates).toHaveLength(1);
    // Same durable audit stamp a real text leaves (sent_at) — this is what
    // stops a later trigger from re-inviting once the hold clears.
    const sentAtUpdates = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && 'sent_at' in patch));
    expect(sentAtUpdates).toHaveLength(1);
    const inserts = touches('appointment_card_requests')
      .flatMap((t) => t.chain.calls.filter(([op]) => op === 'insert'));
    expect(inserts).toHaveLength(1);
  });

  test('disclaimed ANI + no email on file: stays the delivery_suppressed outcome — claim and row release, no SMS ever attempted', async () => {
    setHeldVisitFixture();
    // sendAutopaySetupInvitation's own "no usable email" signal.
    mockSendSetupInvitation.mockResolvedValueOnce(null);
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });

    expect(res.reason).toBe('email_only_no_usable_email');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const releases = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && patch.card_link_sent_at === null));
    expect(releases).toHaveLength(1);
    const deletes = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'del'));
    expect(deletes).toHaveLength(1);
  });

  // codex round-3 P1: sendAutopaySetupInvitation/sendTemplate return TRUTHY
  // objects for a definite non-send too — a bare truthiness check on the
  // result treated these as delivered, permanently consuming the
  // one-text-ever claim on a message that never left.
  test('a suppressed recipient ({sent:false, blocked:true}) releases the claim instead of consuming it', async () => {
    setHeldVisitFixture();
    mockSendSetupInvitation.mockResolvedValueOnce({ sent: false, blocked: true, reason: 'Email suppressed' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });

    expect(res.reason).toBe('email_only_no_usable_email');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const releases = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && patch.card_link_sent_at === null));
    expect(releases).toHaveLength(1);
    const deletes = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'del'));
    expect(deletes).toHaveLength(1);
  });

  test('a pre-dispatch abort ({sent:false, aborted:true}) releases the claim instead of consuming it', async () => {
    setHeldVisitFixture();
    mockSendSetupInvitation.mockResolvedValueOnce({ sent: false, aborted: true, reason: 'aborted_by_caller_before_dispatch' });
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });

    expect(res.reason).toBe('email_only_no_usable_email');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    const releases = touches('scheduled_services')
      .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch && patch.card_link_sent_at === null));
    expect(releases).toHaveLength(1);
    const deletes = touches('appointment_card_requests').flatMap((t) => t.chain.calls.filter(([op]) => op === 'del'));
    expect(deletes).toHaveLength(1);
  });

  test('a plain "no SMS consent" delivery:none call (no callback_number_hold_at) is unaffected — still delivery_suppressed, never emailed', async () => {
    // Explicitly NOT the disclaimed-ANI hold — callback_number_hold_at unset.
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });
    expect(res.reason).toBe('delivery_suppressed');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).not.toHaveBeenCalled();
  });

  test('a hold-read failure stays SILENT — never authorizes the email-only path on an unproven hold (codex round-4 finding #1)', async () => {
    // Only the hold-check's own read (callbackNumberHoldConfirmedForVisit →
    // disclaimedNumberHeldForVisit) throws — the visit-load .first() a few lines
    // above it in requestCardForAppointment must keep resolving normally,
    // or the whole request wrongly aborts with a generic 'error:...' skip
    // instead of exercising this specific failure path. Round-2's fix
    // (fail CLOSED here, treating an unreadable result as held) was itself
    // the round-4 bug: this delivery:'none' path mints a /secure bearer
    // token and sends the card-enrollment EMAIL — the LAST channel left —
    // so a transient read error on an ordinary TCPA-suppressed call must
    // never be read as a CONFIRMED hold. Only a proven persisted hold may
    // authorize the email; an unreadable result now falls through to the
    // exact same delivery_suppressed outcome a plain TCPA block gets.
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT });
    mockDisclaimedNumberHeldForVisit.mockRejectedValue(new Error('db down'));
    const res = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });
    expect(res.reason).toBe('delivery_suppressed');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(mockSendSetupInvitation).not.toHaveBeenCalled();
  });

  test('once the invitation email has gone out, clearing the hold later does not re-send a second one', async () => {
    setHeldVisitFixture();
    const first = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'ai_call_pipeline', delivery: 'none' });
    expect(first.reason).toBe('sent_email_only_disclaimed_ani');
    expect(mockSendSetupInvitation).toHaveBeenCalledTimes(1);

    // The visit now carries a real (non-stale) card_link_sent_at claim from
    // the first call — the one-text-ever guard refuses a second claim
    // regardless of trigger or delivery, exactly as it does for a real
    // text (checks 3+4's "lost claim race" test uses the same lever).
    mockTableHandlers.scheduled_services.update = () => 0;
    setHeldVisitFixture({ ...HELD_VISIT, call_sms_cleared_at: new Date(), card_link_sent_at: new Date() });

    const second = await requestCardForAppointment({ scheduledServiceId: 'svc-1', trigger: 'previsit_backstop' });
    expect(second.reason).toBe('link_already_sent');
    expect(mockSendSetupInvitation).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('plan-choice lane (GATE_SECURE_PLAN_CHOICE) — page payload', () => {
  const PLAN_VISIT = {
    ...VISIT,
    estimated_price: '135.00',
    is_recurring: true,
    recurring_pattern: 'quarterly',
    recurring_interval_days: null,
    recurring_parent_id: null,
    pending_setup_fee: null,
  };
  const PLAN_CUSTOMER = {
    ...CUSTOMER,
    billing_mode: null,
    waveguard_tier: null,
    monthly_rate: null,
    property_type: 'single_family',
  };

  test('gate OFF: the ready payload carries NO planContext key — byte-identical to the original shape', async () => {
    mockTableHandlers = baseHandlers({
      appointment_card_requests: { first: () => ({ ...REQUEST }) },
      scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
      customers: { first: () => ({ ...PLAN_CUSTOMER }) },
    });
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    mockRetrieveSetupIntent.mockImplementation(echoMintedIntent);
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('ready');
    expect(Object.keys(res).sort()).toEqual([
      // cancelFeeNote joined the base payload 2026-07-30 (owner fee-disclosure
      // ruling) — present in ALL states, unrelated to the plan gate this test pins.
      // stickyDisclosureVersion (sticky cancel window) rides only with a fee
      // disclosure, and PLAN_VISIT is recurring — no fee since the
      // 2026-10-29 one-time-only ruling, so it is absent here.
      // paymentMethodTypes + capturedMethodType joined 2026-09-08 ("use a
      // different payment method") — the capture UI's tender slice, present
      // whenever a SetupIntent is offered; unrelated to the plan gate.
      'cancelFeeNote', 'capturedMethodType', 'clientSecret', 'dateDisplay', 'firstName', 'paymentMethodTypes', 'serviceType', 'setupIntentId', 'state', 'windowDisplay',
    ]);
    expect(res.cancelFeeNote).toBeNull();
  });

  test('a recurring-plan visit renders NO fee note and pins the row to no fee terms (owner ruling 2026-10-29)', async () => {
    const updates = [];
    mockTableHandlers = baseHandlers({
      appointment_card_requests: {
        first: () => ({ ...REQUEST }),
        update: (chain, patch) => { updates.push(patch); return 1; },
      },
      scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
      customers: { first: () => ({ ...PLAN_CUSTOMER }) },
    });
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    mockRetrieveSetupIntent.mockImplementation(echoMintedIntent);
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('ready');
    expect(res.cancelFeeNote).toBeNull();
    const stamp = updates.find((p) => 'cancel_window_hours' in p);
    expect(stamp).toEqual(expect.objectContaining({ no_show_fee_amount: null, cancel_window_hours: 0 }));
  });

  test('unpriced visit renders CLOSED and mints no SetupIntent — live price recheck on the token (Codex #3077 P1)', async () => {
    // A request minted before the $0/unpriced send guard existed (or a visit
    // repriced to $0 after the link went out) must not expose the capture
    // form or the fee disclosure.
    mockTableHandlers = baseHandlers({
      appointment_card_requests: { first: () => ({ ...REQUEST }) },
      scheduled_services: { first: () => ({ ...PLAN_VISIT, estimated_price: null }) },
      customers: { first: () => ({ ...PLAN_CUSTOMER }) },
    });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.state).toBe('closed');
    expect(res.cancelFeeNote).toBeNull();
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
  });

  describe('gate ON (fresh module graph with the env set)', () => {
    let loadPageGateOn;
    let completeGateOn;
    let requestGateOn;
    beforeAll(() => {
      process.env.GATE_SECURE_PLAN_CHOICE = 'true';
      jest.resetModules();
      ({
        loadSecureCardPageData: loadPageGateOn,
        completeSecureCardCapture: completeGateOn,
        requestCardForAppointment: requestGateOn,
      } = require('../services/appointment-card-request'));
    });
    afterAll(() => {
      delete process.env.GATE_SECURE_PLAN_CHOICE;
      jest.resetModules();
    });

    test('priced recurring pest visit → ready + planContext (fee_waiver, live-derived numbers)', async () => {
      mockTableHandlers = baseHandlers({
        appointment_card_requests: { first: () => ({ ...REQUEST }) },
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
      });
      mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
      mockRetrieveSetupIntent.mockImplementation(echoMintedIntent);
      const res = await loadPageGateOn(REQUEST.token);
      expect(res.state).toBe('ready');
      expect(res.planContext).toMatchObject({
        mode: 'recurring',
        planClass: 'fee_waiver',
        perVisit: 135,
        visitsPerYear: 4,
        annualBase: 540,
        prepay: { total: 540 },
        setupFee: { amount: 99, waivedWithPrepay: true },
      });
    });

    test('recorded prepay selection with a live unpaid invoice → prepay_selected with pay link AND a usable SetupIntent', async () => {
      mockTableHandlers = baseHandlers({
        appointment_card_requests: {
          first: () => ({ ...REQUEST, selected_plan: 'prepay_annual', prepay_invoice_id: 'inv-9' }),
        },
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
        invoices: { first: () => ({ id: 'inv-9', token: 'ptok', status: 'sent' }) },
      });
      mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
      mockRetrieveSetupIntent.mockImplementation(echoMintedIntent);
      const res = await loadPageGateOn(REQUEST.token);
      expect(res.state).toBe('prepay_selected');
      expect(res.payUrl).toMatch(/\/pay\/ptok$/);
      expect(res.clientSecret).toBe('cs_1');
    });

    test('capture completion REFUSES a plan-bearing recurring request without a per_application selection (Codex #2980 r3)', async () => {
      mockTableHandlers = baseHandlers({
        appointment_card_requests: { first: () => ({ ...REQUEST }) },
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
      });
      mockRetrieveSetupIntent.mockResolvedValue(GOOD_INTENT);
      const res = await completeGateOn({ token: REQUEST.token, setupIntentId: 'seti_1' });
      expect(res).toEqual({ ok: false, code: 'plan_required' });
      // Nothing saved, nothing enrolled — the request stays pending for a
      // retry after the customer records a selection.
      expect(mockSavePaymentMethod).not.toHaveBeenCalled();
      expect(mockEnrollConsentedMethod).not.toHaveBeenCalled();
    });

    test('capture completion proceeds with a per_application selection and stamps the billing lane BEFORE the completed flip', async () => {
      mockTableHandlers = baseHandlers({
        appointment_card_requests: { first: () => ({ ...REQUEST, selected_plan: 'per_application' }) },
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
      });
      mockRetrieveSetupIntent.mockResolvedValue(GOOD_INTENT);
      const res = await completeGateOn({ token: REQUEST.token, setupIntentId: 'seti_1' });
      expect(res).toEqual({ ok: true });
      const laneChain = touches('customers')
        .map((t) => t.chain)
        .find((c) => c.calls.some(([op, patch]) => op === 'update' && patch?.billing_mode === 'per_application'));
      expect(laneChain).toBeTruthy();
      // The stamp is a CAS on the billing_mode that was validated (NULL
      // here) — a concurrent staff lane change makes it miss instead of
      // being overwritten (Codex #2980 r5).
      expect(laneChain.calls).toContainEqual(['whereNull', 'billing_mode']);
      // The completing claim is PLAN-VALUE-GUARDED (Codex #2980 r4): a
      // concurrent plan switch after the plan check makes the claim miss.
      const claimChain = touches('appointment_card_requests')
        .map((t) => t.chain)
        .find((c) => c.calls.some(([op, patch]) => op === 'update' && patch?.status === 'completing'));
      expect(claimChain).toBeTruthy();
      expect(claimChain.calls).toContainEqual(['where', { selected_plan: 'per_application' }]);
    });

    test('lane stamp LOSES the CAS to a concurrent staff lane change → newer lane is never overwritten, completion still succeeds', async () => {
      // Race: between the lane read and the guarded update, staff moves the
      // customer onto annual prepay. The guarded update returns 0 rows; the
      // re-read sees the new lane and REFUSES (returns lane-correct) rather
      // than stamping per_application over it (Codex #2980 r5).
      let laneChanged = false;
      mockTableHandlers = baseHandlers({
        appointment_card_requests: { first: () => ({ ...REQUEST, selected_plan: 'per_application' }) },
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: {
          first: () => ({ ...PLAN_CUSTOMER, billing_mode: laneChanged ? 'annual_prepay' : null }),
          update: (chain, patch) => {
            if (patch?.billing_mode === 'per_application' && !laneChanged) {
              laneChanged = true;
              return 0; // the CAS guard missed — staff won the race
            }
            return 1;
          },
        },
      });
      mockRetrieveSetupIntent.mockResolvedValue(GOOD_INTENT);
      const res = await completeGateOn({ token: REQUEST.token, setupIntentId: 'seti_1' });
      expect(res).toEqual({ ok: true });
      // Exactly ONE stamp attempt — after the loss the re-read sees the
      // annual-prepay lane and stops; the newer choice survives untouched.
      const stampAttempts = touches('customers')
        .flatMap((t) => t.chain.calls.filter(([op, patch]) => op === 'update' && patch?.billing_mode === 'per_application'));
      expect(stampAttempts).toHaveLength(1);
    });

    test('plan-qualifying send uses the VARIANT copy when active, and the email leg follows the same probe', async () => {
      mockTableHandlers = baseHandlers({
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
      });
      const res = await requestGateOn({ scheduledServiceId: 'svc-1' });
      expect(res).toEqual({ requested: true, action: 'sent', reason: 'sent' });
      expect(mockGetTemplate).toHaveBeenCalledWith('secure_appointment_card_plans', expect.objectContaining({
        secure_link: expect.stringMatching(/\/secure\/[A-Za-z0-9_-]{22}$/),
      }));
      // Observability records which copy actually went out.
      expect(mockSendCustomerMessage.mock.calls[0][0].metadata.original_message_type)
        .toBe('secure_appointment_card_plans');
      await new Promise((r) => setImmediate(r));
      expect(mockSendSetupInvitation).toHaveBeenCalledWith(expect.objectContaining({ planChoice: true }));
    });

    test('an INACTIVE variant silently falls back to the approved base copy — the variant is an overlay, never a lever', async () => {
      mockTableHandlers = baseHandlers({
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
      });
      mockGetTemplate.mockImplementation(async (key) => (
        key === 'secure_appointment_card' ? 'Hi Pat! Secure your visit: link' : null
      ));
      try {
        const res = await requestGateOn({ scheduledServiceId: 'svc-1' });
        expect(res).toEqual({ requested: true, action: 'sent', reason: 'sent' });
        expect(mockSendCustomerMessage.mock.calls[0][0].metadata.original_message_type)
          .toBe('secure_appointment_card');
        await new Promise((r) => setImmediate(r));
        // The email follows the copy that ACTUALLY sent, not the raw probe:
        // base SMS copy → base email copy, so the two legs of one invite
        // can never contradict each other. Activating the SMS variant is
        // the single copy lever for both.
        expect(mockSendSetupInvitation).toHaveBeenCalledWith(expect.objectContaining({ planChoice: false }));
      } finally {
        // clearAllMocks clears calls, not implementations — restore the
        // suite-wide default so later tests keep an active base template.
        mockGetTemplate.mockImplementation(async () => 'Hi Pat! Secure your visit: https://wvs.link/sec1');
      }
    });

    test('base template deactivated mid-flight → NO send, even with an active variant (base render is the live kill switch — Codex #2987 P1)', async () => {
      mockTableHandlers = baseHandlers({
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
      });
      // The operator flips secure_appointment_card inactive between the
      // early probe and the send boundary: first base render (the probe)
      // succeeds, every later base render returns null; the variant stays
      // active throughout.
      let baseCalls = 0;
      mockGetTemplate.mockImplementation(async (key) => {
        if (key === 'secure_appointment_card') {
          baseCalls += 1;
          return baseCalls === 1 ? 'base body' : null;
        }
        return 'variant body';
      });
      try {
        const res = await requestGateOn({ scheduledServiceId: 'svc-1' });
        expect(res).toEqual({ requested: false, action: 'skipped', reason: 'template_inactive' });
        expect(mockSendCustomerMessage).not.toHaveBeenCalled();
        await new Promise((r) => setImmediate(r));
        expect(mockSendSetupInvitation).not.toHaveBeenCalled();
      } finally {
        mockGetTemplate.mockImplementation(async () => 'Hi Pat! Secure your visit: https://wvs.link/sec1');
      }
    });

    test('a reused pending request that already selected prepay passes ITS OWN row to the probe — its payment_pending term is not read as external coverage (Codex #2987)', async () => {
      // Inline /book request picked annual prepay (term minted, unpaid);
      // the office later triggers the one allowed SMS. Without the request
      // row, the probe would see the request's own term as an overlapping
      // external prepay and fall back to the base "only charged after
      // service is completed" copy — false on the prepay_selected page the
      // link opens.
      const REUSED = {
        id: 'req-7',
        status: 'pending',
        token: 'c'.repeat(64),
        selected_plan: 'prepay_annual',
        annual_prepay_term_id: 'term-9',
      };
      mockTableHandlers = baseHandlers({
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
        appointment_card_requests: { first: () => ({ ...REUSED }) },
        annual_prepay_terms: {
          // The term is the REQUEST'S OWN: visible unless the probe
          // excluded it via whereNot(id, term-9) — exactly what passing
          // the request row through enables.
          first: (chain) => (chain.calls.some(([op]) => op === 'whereNot')
            ? null
            : { id: 'term-9', term_end: '2099-12-31' }),
        },
      });
      const res = await requestGateOn({ scheduledServiceId: 'svc-1' });
      expect(res).toEqual({ requested: true, action: 'sent', reason: 'sent' });
      expect(mockSendCustomerMessage.mock.calls[0][0].metadata.original_message_type)
        .toBe('secure_appointment_card_plans');
      // The reused token rides the link — no second bearer credential.
      expect(mockGetTemplate).toHaveBeenCalledWith('secure_appointment_card_plans', expect.objectContaining({
        secure_link: expect.stringContaining('c'.repeat(64)),
      }));
    });

    test('a one-time visit (no plan picker) keeps the base copy on both legs even with the gate on', async () => {
      mockTableHandlers = baseHandlers({
        scheduled_services: {
          first: () => ({ ...PLAN_VISIT, is_recurring: false, recurring_pattern: null }),
        },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
      });
      const res = await requestGateOn({ scheduledServiceId: 'svc-1' });
      expect(res).toEqual({ requested: true, action: 'sent', reason: 'sent' });
      expect(mockGetTemplate).not.toHaveBeenCalledWith('secure_appointment_card_plans', expect.anything());
      expect(mockSendCustomerMessage.mock.calls[0][0].metadata.original_message_type)
        .toBe('secure_appointment_card');
      await new Promise((r) => setImmediate(r));
      expect(mockSendSetupInvitation).toHaveBeenCalledWith(expect.objectContaining({ planChoice: false }));
    });

    test('settled prepay invoice → secured and the pending row heals to satisfied', async () => {
      mockTableHandlers = baseHandlers({
        appointment_card_requests: {
          first: () => ({ ...REQUEST, selected_plan: 'prepay_annual', prepay_invoice_id: 'inv-9' }),
        },
        scheduled_services: { first: () => ({ ...PLAN_VISIT }) },
        customers: { first: () => ({ ...PLAN_CUSTOMER }) },
        invoices: { first: () => ({ id: 'inv-9', token: 'ptok', status: 'paid' }) },
      });
      const res = await loadPageGateOn(REQUEST.token);
      expect(res.state).toBe('secured');
      const heal = touches('appointment_card_requests')
        .flatMap((t) => t.chain.calls.filter(([op]) => op === 'update'))
        .map(([, patch]) => patch)
        .find((p) => p.status === 'satisfied');
      expect(heal).toBeTruthy();
    });
  });
});

// ── "Use a different payment method" (customer report 2026-09-08) ──────────
// The deterministic mint replays a SUCCEEDED SetupIntent on every reopen and
// Stripe will not cancel a succeeded intent — without replacement the first
// card saved on /secure/:token is the only one the visit can ever charge.
// Same design as the estimate accept's replaceRecurringCardIntent (#4144).
describe('replaceSecureCardIntent — "use a different payment method"', () => {
  const { replaceSecureCardIntent } = require('../services/appointment-card-request');
  const SAVED = { ...GOOD_INTENT, client_secret: 'cs_1', payment_method: { id: 'pm_stripe_9', type: 'card' }, payment_method_types: ['card'] };
  const FRESH = { id: 'seti_after', status: 'requires_payment_method', client_secret: 'cs_after', payment_method_types: ['card'], metadata: { purpose: 'appointment_card_request', request_id: 'req-1', replaces: 'seti_1' } };
  const ROW = { ...REQUEST, stripe_setup_intent_id: 'seti_1' };

  beforeEach(() => {
    mockTableHandlers = baseHandlers({
      appointment_card_requests: { first: () => ({ ...ROW }) },
      scheduled_services: { first: () => ({ ...VISIT }) },
      customers: { first: () => ({ ...CUSTOMER }) },
    });
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_after', status: 'requires_payment_method', client_secret: 'cs_after' });
    // Implementations persist across clearAllMocks — pin the happy path.
    mockRetireSetupIntent.mockResolvedValue({});
    mockRetrieveSetupIntent.mockImplementation(async (id) => {
      if (id === 'seti_1') return { ...SAVED };
      if (id === 'seti_after') return { ...FRESH };
      return echoMintedIntent(id);
    });
  });

  test('mints the replacement FIRST (keyed on the retired id, no generation), then stamps the old intent retired + replaced_by, then re-points the row', async () => {
    const order = [];
    mockCreateAppointmentCardSetupIntent.mockImplementation(async () => { order.push('mint'); return { id: 'seti_after', status: 'requires_payment_method', client_secret: 'cs_after' }; });
    mockRetireSetupIntent.mockImplementation(async () => { order.push('retire'); return {}; });
    const res = await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' });
    expect(res).toMatchObject({ ok: true, retired: true, intent: { clientSecret: 'cs_after', setupIntentId: 'seti_after', paymentMethodTypes: ['card'], capturedMethodType: null } });
    expect(order).toEqual(['mint', 'retire']);
    expect(mockCreateAppointmentCardSetupIntent).toHaveBeenCalledWith({ requestId: 'req-1', scheduledServiceId: 'svc-1', replacing: 'seti_1', consentTextVersion: null });
    expect(mockRetireSetupIntent).toHaveBeenCalledWith('seti_1', { replacedBy: 'seti_after' });
    // Row lock + the re-point on a still-pending row only.
    const chains = touches('appointment_card_requests').map((t) => t.chain);
    expect(chains.some((c) => c.calls.some(([op]) => op === 'forUpdate'))).toBe(true);
    const repoint = chains.flatMap((c) => c.calls).find(([op, patch]) => op === 'update' && patch.stripe_setup_intent_id === 'seti_after');
    expect(repoint).toBeTruthy();
    const repointChain = chains.find((c) => c.calls.some(([op, patch]) => op === 'update' && patch.stripe_setup_intent_id === 'seti_after'));
    expect(repointChain.calls.find(([op]) => op === 'where')[1]).toEqual({ id: 'req-1', status: 'pending' });
  });

  test('a mint failure retires NOTHING — the saved card stays usable', async () => {
    mockCreateAppointmentCardSetupIntent.mockRejectedValue(new Error('stripe down'));
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'mint_failed' });
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
    mockCreateAppointmentCardSetupIntent.mockResolvedValue(null);
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'mint_failed' });
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  test('a retire-stamp failure reports retire_failed and does not re-point the row', async () => {
    mockRetireSetupIntent.mockRejectedValue(new Error('stripe down'));
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'retire_failed' });
    const repoint = touches('appointment_card_requests').flatMap((t) => t.chain.calls).find(([op, patch]) => op === 'update' && patch.stripe_setup_intent_id);
    expect(repoint).toBeUndefined();
  });

  test.each([
    ['another request\'s intent', { ...SAVED, metadata: { purpose: 'appointment_card_request', request_id: 'req-OTHER' } }],
    ['another purpose', { ...SAVED, metadata: { purpose: 'estimate_recurring_card', request_id: 'req-1' } }],
  ])('refuses %s (intent_mismatch) and touches Stripe for nothing else', async (_label, intent) => {
    mockRetrieveSetupIntent.mockResolvedValue(intent);
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'intent_mismatch' });
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  test('an id Stripe has never heard of is the client\'s error (intent_mismatch); a Stripe outage stays retryable (verification_failed)', async () => {
    mockRetrieveSetupIntent.mockRejectedValueOnce(Object.assign(new Error('No such setupintent'), { code: 'resource_missing', statusCode: 404 }));
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_nope' })).toEqual({ ok: false, code: 'intent_mismatch' });
    mockRetrieveSetupIntent.mockRejectedValueOnce(new Error('stripe down'));
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'verification_failed' });
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  test('missing id / unknown token', async () => {
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: null })).toEqual({ ok: false, code: 'intent_mismatch' });
    mockTableHandlers.appointment_card_requests.first = () => null;
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'not_found' });
  });

  test.each(['completed', 'completing', 'satisfied', 'expired'])('a %s row under the lock retires nothing (request_closed) — a stale tab cannot mint for a row that moved on', async (status) => {
    mockTableHandlers.appointment_card_requests.first = () => ({ ...ROW, status });
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'request_closed' });
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  // GH Codex #4163 r1 P0: a pending row is not enough — the visit can stop
  // needing a card while its row stays pending. Same predicate as /complete,
  // evaluated under the lock BEFORE any Stripe state changes.
  test.each([
    ['cancelled', { scheduled_services: { first: () => ({ ...VISIT, status: 'cancelled' }) } }],
    ['rescheduled placeholder', { scheduled_services: { first: () => ({ ...VISIT, status: 'rescheduled' }) } }],
    ['past-dated', { scheduled_services: { first: () => ({ ...VISIT, scheduled_date: '2020-01-01' }) } }],
    ['repriced to $0', { scheduled_services: { first: () => ({ ...VISIT, estimated_price: '0' }) } }],
    ['visit gone', { scheduled_services: { first: () => null } }],
  ])('a visit that no longer needs a card (%s) is refused under the lock (no_longer_needed) — nothing minted or retired', async (_label, handlers) => {
    Object.assign(mockTableHandlers, handlers);
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'no_longer_needed' });
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  test('a third-party payer gained since page load refuses (no_longer_needed); a payer lookup failure stays retryable (verification_failed)', async () => {
    mockResolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-1' });
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'no_longer_needed' });
    mockResolveForInvoice.mockRejectedValueOnce(new Error('payer svc down'));
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'verification_failed' });
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  // GH Codex #4163 r4 P1: the plan gate completion runs is re-judged too —
  // mode before the lock, the SELECTION from the locked row.
  test('a plan-bearing RECURRING request without a per_application selection is refused (plan_required) — nothing minted or retired', async () => {
    const plans = require('../services/secure-appointment-plans');
    // The THROWING derivation (GH Codex #4163 r6 P1) — never the render
    // helper that collapses a failed read to "not recurring".
    const spy = jest.spyOn(plans, 'deriveSecurePlanContext').mockResolvedValue({ mode: 'recurring' });
    try {
      for (const selected of [null, 'prepay_annual']) {
        mockTableHandlers.appointment_card_requests.first = () => ({ ...ROW, selected_plan: selected });
        expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'plan_required' });
      }
      expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
      expect(mockRetireSetupIntent).not.toHaveBeenCalled();
      // A durable per_application selection proceeds; one-time / no-context requests are unaffected.
      mockTableHandlers.appointment_card_requests.first = () => ({ ...ROW, selected_plan: 'per_application' });
      expect((await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).ok).toBe(true);
      spy.mockResolvedValue({ mode: 'one_time' });
      mockTableHandlers.appointment_card_requests.first = () => ({ ...ROW, selected_plan: null });
      expect((await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).ok).toBe(true);
      // The selection is judged from the LOCKED row read (selected_plan requested there).
      const locked = touches('appointment_card_requests').map((t) => t.chain).find((c) => c.calls.some(([op]) => op === 'forUpdate'));
      expect(locked).toBeTruthy();
      // A failed derivation is UNKNOWN, not "one-time": retryable, nothing retired.
      spy.mockRejectedValue(new Error('plan read failed'));
      mockRetireSetupIntent.mockClear();
      expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'verification_failed' });
      expect(mockRetireSetupIntent).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('the visit-lane payer re-check under the replacement lock rides the transaction handle (GH Codex #4163 r3 P1)', async () => {
    await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' });
    expect(mockResolveForInvoice).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cust-1', database: expect.any(Function) }));
  });

  test('the eligibility re-check reads the visit on the LOCKED transaction handle, after the row lock', async () => {
    await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' });
    const order = mockDbTouches.map((t) => `${t.table}:${t.chain.calls.some(([op]) => op === 'forUpdate') ? 'lock' : 'read'}`);
    const lockAt = order.indexOf('appointment_card_requests:lock');
    const visitAt = order.indexOf('scheduled_services:read');
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(visitAt).toBeGreaterThan(lockAt);
  });

  test('an unfinished intent has nothing to retire — the ordinary mint is returned under the same lock', async () => {
    mockRetrieveSetupIntent.mockImplementation(async (id) => (id === 'seti_1' ? { ...SAVED, status: 'requires_payment_method', payment_method: null } : echoMintedIntent(id)));
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    const res = await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' });
    expect(res).toMatchObject({ ok: true, retired: false, intent: { setupIntentId: 'seti_1' } });
    expect(mockCreateAppointmentCardSetupIntent).toHaveBeenCalledWith(expect.objectContaining({ generation: 0 }));
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  test('an already-retired intent is not retired twice — the mint follows replaced_by to the live head', async () => {
    mockRetrieveSetupIntent.mockImplementation(async (id) => {
      if (id === 'seti_1') return { ...SAVED, metadata: { ...SAVED.metadata, retired: 'true', replaced_by: 'seti_after' } };
      if (id === 'seti_after') return { ...FRESH };
      return echoMintedIntent(id);
    });
    // The deterministic generation-0 key replays the retired intent.
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'succeeded', client_secret: 'cs_1' });
    const res = await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' });
    expect(res).toMatchObject({ ok: true, retired: false, intent: { setupIntentId: 'seti_after', clientSecret: 'cs_after' } });
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  test('a replacement replay that is itself retired or canceled is never offered — nothing retired', async () => {
    mockRetrieveSetupIntent.mockImplementation(async (id) => {
      if (id === 'seti_1') return { ...SAVED };
      if (id === 'seti_after') return { ...FRESH, status: 'canceled' };
      return echoMintedIntent(id);
    });
    expect(await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' })).toEqual({ ok: false, code: 'mint_failed' });
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });

  test('a standalone Auto Pay row (kind=customer) routes to the Auto Pay lane\'s replacement — the visit lane never mints or retires for it', async () => {
    mockTableHandlers.appointment_card_requests.first = () => ({ ...ROW, kind: 'customer' });
    // The (real) Auto Pay lane judges the id against ITS purpose: a visit-
    // lane intent handed to a customer-kind row is a mismatch there.
    const res = await replaceSecureCardIntent({ token: ROW.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'intent_mismatch' });
    expect(mockCreateAppointmentCardSetupIntent).not.toHaveBeenCalled();
    expect(mockRetireSetupIntent).not.toHaveBeenCalled();
  });
});

describe('the page replays a SUCCEEDED capture as a saved-method panel; the mint follows a retired replay to its replacement', () => {
  beforeEach(() => {
    mockTableHandlers = baseHandlers({
      appointment_card_requests: { first: () => ({ ...REQUEST, stripe_setup_intent_id: 'seti_1' }) },
      scheduled_services: { first: () => ({ ...VISIT }) },
      customers: { first: () => ({ ...CUSTOMER }) },
    });
  });

  test('succeeded replay → ready with capturedMethodType from the expanded payment method (no re-entry, "use a different payment method" offered)', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    mockRetrieveSetupIntent.mockResolvedValue({ ...GOOD_INTENT, client_secret: 'cs_1', payment_method: { id: 'pm_stripe_9', type: 'us_bank_account' }, payment_method_types: ['card'] });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res).toMatchObject({ state: 'ready', setupIntentId: 'seti_1', clientSecret: 'cs_1', capturedMethodType: 'us_bank_account', paymentMethodTypes: ['card'] });
    expect(mockRetrieveSetupIntent).toHaveBeenCalledWith('seti_1', { expand: ['payment_method'] });
  });

  test('the replay body says requires_payment_method but Stripe says SUCCEEDED — the live read wins', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    mockRetrieveSetupIntent.mockResolvedValue({ ...GOOD_INTENT, client_secret: 'cs_1', payment_method: 'pm_stripe_9' });
    mockRetrievePaymentMethod.mockResolvedValue({ id: 'pm_stripe_9', type: 'card' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.capturedMethodType).toBe('card');
  });

  test('retired replay → the live replacement is offered (row re-pointed), no generation consumed', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'succeeded', client_secret: 'cs_1' });
    mockRetrieveSetupIntent.mockImplementation(async (id) => {
      if (id === 'seti_1') return { ...GOOD_INTENT, client_secret: 'cs_1', metadata: { ...GOOD_INTENT.metadata, retired: 'true', replaced_by: 'seti_after' } };
      if (id === 'seti_after') return { id: 'seti_after', status: 'requires_payment_method', client_secret: 'cs_after', payment_method_types: ['card'], metadata: { purpose: 'appointment_card_request', request_id: 'req-1', consent_text_version: CURRENT_CONSENT_VERSION } };
      return null;
    });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res).toMatchObject({ state: 'ready', setupIntentId: 'seti_after', clientSecret: 'cs_after', capturedMethodType: null });
    expect(mockCreateAppointmentCardSetupIntent).toHaveBeenCalledTimes(1);
    const repoint = touches('appointment_card_requests').flatMap((t) => t.chain.calls).find(([op, patch]) => op === 'update' && patch.stripe_setup_intent_id === 'seti_after');
    expect(repoint).toBeTruthy();
  });

  test('a replacement chain that leaves this request\'s capture family is refused — the next generation is minted instead', async () => {
    mockCreateAppointmentCardSetupIntent
      .mockResolvedValueOnce({ id: 'seti_1', status: 'succeeded', client_secret: 'cs_1' })
      .mockResolvedValueOnce({ id: 'seti_g1', status: 'requires_payment_method', client_secret: 'cs_g1' });
    mockRetrieveSetupIntent.mockImplementation(async (id) => {
      if (id === 'seti_1') return { ...GOOD_INTENT, metadata: { ...GOOD_INTENT.metadata, retired: 'true', replaced_by: 'seti_foreign' } };
      if (id === 'seti_foreign') return { id: 'seti_foreign', status: 'requires_payment_method', client_secret: 'cs_x', metadata: { purpose: 'appointment_card_request', request_id: 'req-OTHER' } };
      return echoMintedIntent(id);
    });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res).toMatchObject({ state: 'ready', setupIntentId: 'seti_g1' });
    expect(mockCreateAppointmentCardSetupIntent.mock.calls[1][0]).toMatchObject({ generation: 1 });
  });

  // GH Codex #4163 r2 P2: a GET that read the old intent live while a
  // replacement committed must not write the RETIRED id back on the row.
  test('the row repoint is a CAS on the pointer this load observed; on a miss the load follows the replacement instead of regressing the row', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    let reads = 0;
    mockTableHandlers.appointment_card_requests = {
      // Load observed pointer null; by the time the CAS runs, a replacement moved it.
      first: () => (reads++ === 0 ? { ...REQUEST, stripe_setup_intent_id: null } : { ...REQUEST, stripe_setup_intent_id: 'seti_after' }),
      update: (chain, patch) => (patch.stripe_setup_intent_id ? 0 : 1),
    };
    mockRetrieveSetupIntent.mockImplementation(async (id) => {
      if (id === 'seti_1') return { ...GOOD_INTENT, client_secret: 'cs_1', payment_method: { id: 'pm_stripe_9', type: 'card' } };
      if (id === 'seti_after') return { id: 'seti_after', status: 'requires_payment_method', client_secret: 'cs_after', payment_method_types: ['card'], metadata: { purpose: 'appointment_card_request', request_id: 'req-1', consent_text_version: CURRENT_CONSENT_VERSION } };
      return null;
    });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res).toMatchObject({ state: 'ready', setupIntentId: 'seti_after', clientSecret: 'cs_after', capturedMethodType: null });
    const cas = touches('appointment_card_requests').map((t) => t.chain).find((c) => c.calls.some(([op, patch]) => op === 'update' && patch.stripe_setup_intent_id === 'seti_1'));
    expect(cas.calls.find(([op]) => op === 'where')[1]).toEqual({ id: 'req-1', status: 'pending', stripe_setup_intent_id: null });
  });

  test('a CAS miss whose replacement was minted under OLDER consent copy is not offered (completion would refuse it) — the page renders unavailable and a refresh re-mints (codex #5434 r1 P1)', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    let reads = 0;
    mockTableHandlers.appointment_card_requests = {
      first: () => (reads++ === 0 ? { ...REQUEST, stripe_setup_intent_id: null } : { ...REQUEST, stripe_setup_intent_id: 'seti_stale' }),
      update: (chain, patch) => (patch.stripe_setup_intent_id ? 0 : 1),
    };
    mockRetrieveSetupIntent.mockImplementation(async (id) => {
      if (id === 'seti_1') return { ...GOOD_INTENT, client_secret: 'cs_1', payment_method: { id: 'pm_stripe_9', type: 'card' } };
      if (id === 'seti_stale') return { id: 'seti_stale', status: 'requires_payment_method', client_secret: 'cs_stale', payment_method_types: ['card'], metadata: { purpose: 'appointment_card_request', request_id: 'req-1', consent_text_version: 'v11_2026-08-25' } };
      return null;
    });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.setupIntentId).not.toBe('seti_stale');
    expect(res.clientSecret).not.toBe('cs_stale');
  });

  test('a CAS miss because a CONCURRENT load stored the SAME intent adopts it (GH Codex #4163 r3 P2) — never unavailable for a usable row', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    let reads = 0;
    mockTableHandlers.appointment_card_requests = {
      first: () => (reads++ === 0 ? { ...REQUEST, stripe_setup_intent_id: null } : { ...REQUEST, stripe_setup_intent_id: 'seti_1' }),
      update: (chain, patch) => (patch.stripe_setup_intent_id ? 0 : 1),
    };
    mockRetrieveSetupIntent.mockImplementation(echoMintedIntent);
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res).toMatchObject({ state: 'ready', setupIntentId: 'seti_1', clientSecret: 'cs_1' });
    // Adopted from the observed body — no extra Stripe read for the same id.
    expect(mockRetrieveSetupIntent).toHaveBeenCalledTimes(1);
  });

  test('a CAS miss whose row left pending (or whose new pointer is unusable) renders unavailable, never the stale panel', async () => {
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    let reads = 0;
    mockTableHandlers.appointment_card_requests = {
      first: () => (reads++ === 0 ? { ...REQUEST, stripe_setup_intent_id: null } : { ...REQUEST, status: 'completed', stripe_setup_intent_id: 'seti_1' }),
      update: (chain, patch) => (patch.stripe_setup_intent_id ? 0 : 1),
    };
    mockRetrieveSetupIntent.mockResolvedValue({ ...GOOD_INTENT, client_secret: 'cs_1', payment_method: { id: 'pm_stripe_9', type: 'card' } });
    expect((await loadSecureCardPageData(REQUEST.token)).state).toBe('unavailable');
  });

  test('a completion whose intent was retired under the claim is refused (page POST path)', async () => {
    mockTableHandlers.payment_methods = { first: () => null };
    // Pre-claim verify sees the succeeded capture; the in-claim re-read sees
    // the retirement stamp that landed between them.
    mockRetrieveSetupIntent
      .mockResolvedValueOnce({ ...GOOD_INTENT })
      .mockResolvedValueOnce({ ...GOOD_INTENT, metadata: { ...GOOD_INTENT.metadata, retired: 'true' } });
    const res = await completeSecureCardCapture({ token: REQUEST.token, setupIntentId: 'seti_1' });
    expect(res).toEqual({ ok: false, code: 'intent_mismatch' });
    expect(mockSavePaymentMethod).not.toHaveBeenCalled();
  });
});

describe('renderTemplate options', () => {
  const { renderTemplate } = require('../services/appointment-card-request');

  test('getTemplate options (e.g. requiredVars) pass through untouched; without them the call is exactly as before', async () => {
    mockGetTemplate.mockClear();
    await renderTemplate({ secure_link: 'https://wvs.link/x' }, 'autopay_setup_link', { requiredVars: ['secure_link'] });
    expect(mockGetTemplate).toHaveBeenLastCalledWith('autopay_setup_link', { secure_link: 'https://wvs.link/x' }, {}, { requiredVars: ['secure_link'] });
    await renderTemplate({ secure_link: 'https://wvs.link/x' }, 'autopay_setup_link');
    expect(mockGetTemplate).toHaveBeenLastCalledWith('autopay_setup_link', { secure_link: 'https://wvs.link/x' });
  });
});

describe('loadSecureCardPageData — the shown hour (part C1)', () => {
  const NOTE = 'Arrival window texted the day before';
  beforeEach(() => {
    mockLoadTimeDisplayOverride.mockReset();
    mockTableHandlers = {
      appointment_card_requests: { first: () => ({ ...REQUEST }) },
      scheduled_services: { first: () => ({ ...VISIT, window_start: '13:30:00', window_display: '9:00 AM' }) },
      customers: { first: () => ({ ...CUSTOMER }) },
    };
    mockCreateAppointmentCardSetupIntent.mockResolvedValue({ id: 'seti_1', status: 'requires_payment_method', client_secret: 'cs_1' });
    mockRetrieveSetupIntent.mockImplementation(echoMintedIntent);
  });

  test('BUG FIX (not gated): the hour comes from window_start, even when the stored window_display is stale', async () => {
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.windowDisplay).toBe('1:30 PM - 3:30 PM');
    expect(res).not.toHaveProperty('day_only');
    expect(res).not.toHaveProperty('arrival_note');
  });

  test('a visit with no window_start shows no hour (never the stale stored text)', async () => {
    mockTableHandlers.scheduled_services.first = () => ({ ...VISIT, window_start: null, window_display: '9:00 AM' });
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.windowDisplay).toBeNull();
  });

  test('day-only: no hour at all, day_only + the shared note', async () => {
    mockLoadTimeDisplayOverride.mockImplementation(async (_conn, rows) => new Map(rows.map((r) => [r.id, { showHour: false, level: 'none', eligible: true }])));
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(mockLoadTimeDisplayOverride).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ windowDisplay: null, day_only: true, arrival_note: NOTE, dateDisplay: expect.any(String) });
    expect(JSON.stringify(res)).not.toMatch(/1:30|13:30|3:30/);
  });

  test('customer-picked or inside the cutoff (showHour true): the hour is shown, no new key', async () => {
    mockLoadTimeDisplayOverride.mockImplementation(async (_conn, rows) => new Map(rows.map((r) => [r.id, { showHour: true, level: 'hour', eligible: false }])));
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.windowDisplay).toBe('1:30 PM - 3:30 PM');
    expect(res).not.toHaveProperty('day_only');
  });

  test('a loadTimeDisplay failure shows the hour', async () => {
    mockLoadTimeDisplayOverride.mockRejectedValue(new Error('db down'));
    const res = await loadSecureCardPageData(REQUEST.token);
    expect(res.windowDisplay).toBe('1:30 PM - 3:30 PM');
  });
});
