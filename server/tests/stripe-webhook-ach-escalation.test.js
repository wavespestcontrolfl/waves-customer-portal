/**
 * handleAchFailure — escalation contract.
 *
 * Pins the fixes from the payments audit:
 *  - an escalation write failure REJECTS (the router records the error and
 *    500s, so the event stays unprocessed and Stripe redelivers) instead
 *    of being swallowed and acked — the failure-count bump is never lost;
 *  - the >=3-failure card fallback is COMPLETE: the card row gets BOTH
 *    is_default and autopay_enabled (non-selected rows get both cleared,
 *    the customer-autopay PUT idiom) and customers.autopay_payment_method_id
 *    is repointed — after the flip getChargeableAutopayMethod returns the
 *    card, so collection keeps working;
 *  - the fallback is CONSENT-SCOPED (Codex #2822 P1): only a card with an
 *    enrollment-qualifying consent row (v8+, non-hold source, no later
 *    Auto Pay opt-out — the REAL findConsentedChargeableCard over the db
 *    mock) is ever promoted; hold-only/legacy-consent cards leave the
 *    account without a fallback, and a consent-lookup error REJECTS
 *    (fail closed, webhook redelivers) instead of reading as "no consent";
 *  - notification-side failures (SMS provider, follow-up engine) stay
 *    non-critical: inner-caught, no rethrow;
 *  - replayed events (ach_failure_log event-id dedupe) skip SMS + follow-up
 *    side effects.
 */
// payment_failed re-reads the live intent before it writes; these failures are current.
jest.mock('stripe', () => jest.fn(() => ({ paymentIntents: { retrieve: async () => ({ status: 'requires_payment_method' }) } })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config/stripe-config', () => ({ secretKey: 'sk_test_mock', webhookSecret: 'whsec_mock' }));
jest.mock('../routes/stripe-webhook-helpers', () => ({
  classifyExistingWebhookEvent: jest.fn(),
  invoicePaymentIntentBlocksFallback: jest.fn(() => false),
  lateSavedCardPaymentNeedsOrphan: jest.fn(() => false),
  savedCardAttemptMatchesPaymentIntent: jest.fn(() => false),
  savedCardCreditAdjustment: jest.fn(() => null),
  STALE_CLAIM_WINDOW_MS: 60000,
}));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));
const mockSendCustomerMessage = jest.fn(async () => ({ sent: true }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...a) => mockSendCustomerMessage(...a),
}));
const mockRenderTemplate = jest.fn(async () => 'msg');
jest.mock('../services/sms-template-renderer', () => ({
  renderRequiredSmsTemplate: (...a) => mockRenderTemplate(...a),
}));
jest.mock('../services/stripe-invoice-state', () => ({
  assertInvoicePaymentIntentTenderMatches: jest.fn(),
  isAchPaymentIntent: jest.fn(() => true),
  isTerminalInvoicePaymentIntent: jest.fn(() => false),
  nextInvoiceStatusAfterFailedPayment: jest.fn(() => 'sent'),
}));
jest.mock('../services/stripe-pricing', () => ({ computeChargeAmount: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(() => false),
  gates: {},
  // The renewal reconciler's own gate (Codex #4971 r25) — per-test.
  gateEnvValue: (name) => (name === 'GATE_TERMITE_ANNUAL_PLAN' ? mockState.termiteGateOn : false),
  // GATE_ACH_FAILURE_EMAIL — per-test.
  achFailureEmailLive: () => mockState.achEmailOn,
}));
jest.mock('../services/invoice-helpers', () => ({ INVOICE_UNCOLLECTIBLE_STATUSES: ['void'], invoiceAmountDue: jest.fn() }));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: jest.fn(() => 'https://portal.test') }));
const mockSendAchFailureNotice = jest.fn(async () => ({ ok: true }));
const mockAchEmailRecorded = jest.fn(async () => false);
jest.mock('../services/payment-lifecycle-email', () => ({
  sendPaymentFailed: jest.fn(async () => {}),
  sendAchFailureNotice: (...a) => mockSendAchFailureNotice(...a),
  achFailureEmailRecorded: (...a) => mockAchEmailRecorded(...a),
}));
jest.mock('../services/receipt-delivery-queue', () => ({}));
jest.mock('../services/annual-prepay-renewals', () => ({ syncTermForInvoicePayment: jest.fn() }));
jest.mock('../services/estimate-deposits', () => ({ handleDepositChargeReversed: jest.fn(async () => ({ handled: false })) }));
const mockHandleAutopayFailure = jest.fn(async () => {});
jest.mock('../services/invoice-followups', () => ({
  handleAutopayFailure: (...a) => mockHandleAutopayFailure(...a),
}));

const mockResolveFailedSavedCard = jest.fn(async () => true);
jest.mock('../services/stripe', () => ({
  friendlyStripeError: jest.fn((err) => err?.message || 'Payment failed'),
  resolveFailedInvoiceSavedCardChargeAttempt: (...a) => mockResolveFailedSavedCard(...a),
}));
jest.mock('../services/payment-failure-notifications', () => ({
  enqueuePaymentFailureNotification: jest.fn(async () => {}),
}));
jest.mock('../services/customer-health', () => ({
  scoreCustomer: jest.fn(async () => {}),
}));

// Mutable fixtures behind the shared db mock.
const mockState = {};
function resetMockState() {
  Object.assign(mockState, {
    paymentRow: { id: 'pay-1', customer_id: 'cust-1', stripe_payment_intent_id: 'pi_ach_1' },
    invoiceRow: null,
    invoiceLookup: null,      // optional (wheres) => row for PI-cleared lookup tests
    savedCardAttemptRow: null,
    termiteRenewalTerm: null, // annual_prepay_terms row for invoiceRow (a renewal successor when set)
    termiteGateOn: false,     // GATE_TERMITE_ANNUAL_PLAN — the renewal reconciler is live
    achEmailOn: false,        // GATE_ACH_FAILURE_EMAIL
    customer: { id: 'cust-1', first_name: 'Pat', phone: '+15550001111' },
    achLogRow: null,        // existing ach_failure_log row (replay when set)
    recentFailures: 1,
    paymentMethodRows: [],  // live rows — trx updates are APPLIED to these
    consentRows: [],        // payment_method_consents rows (real helper reads these)
    lastAutopayToggle: null, // latest autopay_log enable/disable row
    failConsentLookup: false, // consent-helper db reads throw (fail-closed path)
    vanishCardAfterResolve: false, // simulate card deletion between resolution and the trx
    customerUpdates: [],
    trxUpdates: [],
    failCustomerUpdate: false,
  });
}

const mockRowMatches = (row, wheres) => wheres.every((w) => (
  w && typeof w === 'object' && !Array.isArray(w)
    ? Object.entries(w).every(([k, v]) => row[k] === v)
    : true
));

function mockMakeTrxBuilder(table) {
  const b = { _wheres: [], _counted: false };
  ['where', 'andWhere', 'whereIn', 'whereNot', 'whereNull', 'whereRaw'].forEach((name) => {
    b[name] = (...args) => {
      if (args.length && typeof args[0] === 'object') b._wheres.push(args[0]);
      return b;
    };
  });
  b.count = () => { b._counted = true; return b; };
  b.columnInfo = async () => ({ stripe_event_id: {} });
  b.first = async () => {
    if (table === 'ach_failure_log') return b._counted ? { cnt: mockState.recentFailures } : mockState.achLogRow;
    if (table === 'payment_methods') {
      return mockState.paymentMethodRows.find((r) => mockRowMatches(r, b._wheres)) || null;
    }
    if (table === 'customers') return mockState.customer;
    return null;
  };
  b.update = async (patch) => {
    mockState.trxUpdates.push({ table, wheres: b._wheres, patch });
    if (table === 'customers') {
      if (mockState.failCustomerUpdate) throw new Error('escalation write failed');
      mockState.customerUpdates.push(patch);
    }
    if (table === 'payment_methods') {
      let matched = 0;
      for (const row of mockState.paymentMethodRows) {
        if (mockRowMatches(row, b._wheres)) { Object.assign(row, patch); matched += 1; }
      }
      // Real knex returns the affected-row count — the TOCTOU guard
      // (vanished fallback card) branches on it.
      return matched;
    }
    return 1;
  };
  b.insert = async () => [];
  return b;
}

jest.mock('../models/db', () => {
  const db = jest.fn((table) => {
    const b = { _wheres: [] };
    // whereNull/whereNotNull/orderBy/select are chain-only; the REAL
    // payment-method-consents helper runs over this mock.
    ['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'orderBy', 'select'].forEach((name) => {
      b[name] = (...args) => {
        if (args.length && typeof args[0] === 'object' && !Array.isArray(args[0])) b._wheres.push(args[0]);
        return b;
      };
    });
    b.first = async () => {
      if (table === 'autopay_log' && mockState.failConsentLookup) throw new Error('consent lookup failed');
      if (table === 'payments') return mockState.paymentRow;
      if (table === 'invoices') return mockState.invoiceLookup ? mockState.invoiceLookup(b._wheres) : mockState.invoiceRow;
      if (table === 'stripe_invoice_charge_attempts') return mockState.savedCardAttemptRow;
      if (table === 'annual_prepay_terms') return mockState.termiteRenewalTerm;
      if (table === 'customers') return mockState.customer;
      if (table === 'autopay_log') return mockState.lastAutopayToggle;
      return null;
    };
    // Awaiting the bare builder resolves the row LIST — how the real
    // findConsentedChargeableCard / hasEnrollmentScopedConsent read
    // saved cards and their consent rows.
    b.then = (resolve, reject) => (async () => {
      if (mockState.failConsentLookup) throw new Error('consent lookup failed');
      if (table === 'payment_methods') {
        const rows = mockState.paymentMethodRows.filter((r) => mockRowMatches(r, b._wheres));
        // TOCTOU simulation: the resolver has now READ the card — delete it
        // before the escalation transaction runs its flip.
        if (mockState.vanishCardAfterResolve) {
          mockState.vanishCardAfterResolve = false;
          mockState.paymentMethodRows = mockState.paymentMethodRows.filter((r) => r.method_type !== 'card');
        }
        return rows;
      }
      if (table === 'payment_method_consents') return mockState.consentRows.filter((r) => mockRowMatches(r, b._wheres));
      return [];
    })().then(resolve, reject);
    b.update = async () => 1;
    return b;
  });
  db.raw = jest.fn(async () => ({ rowCount: 1 }));
  db.transaction = jest.fn(async (fn) => {
    const trx = jest.fn((table) => mockMakeTrxBuilder(table));
    trx.raw = jest.fn(async () => {});
    return fn(trx);
  });
  return db;
});

const {
  _handleAchFailure: handleAchFailure,
  _handlePaymentIntentFailed: handlePaymentIntentFailed,
  _resetAchFailureStateForSucceededIntent: resetAchFailureStateForSucceededIntent,
} = require('../routes/stripe-webhook');
// Real predicate — the whole point of the fallback fix is that this
// starts returning the card after the flip.
const { getChargeableAutopayMethod } = jest.requireActual('../services/autopay-eligibility');

const BANK_ROW = () => ({
  id: 'pm-bank',
  customer_id: 'cust-1',
  processor: 'stripe',
  method_type: 'ach',
  is_default: true,
  autopay_enabled: true,
  stripe_payment_method_id: 'pm_bank_stripe',
  exp_month: null,
  exp_year: null,
});
const CARD_ROW = () => ({
  id: 'pm-card',
  customer_id: 'cust-1',
  processor: 'stripe',
  method_type: 'card',
  is_default: false,
  autopay_enabled: false,
  stripe_payment_method_id: 'pm_card_stripe',
  exp_month: 12,
  exp_year: 2031,
});
// Enrollment-qualifying consent (v8+ copy, full save-and-charge source).
// Override version/source to model hold-only or legacy-implicit rows.
const CARD_CONSENT = (over = {}) => ({
  customer_id: 'cust-1',
  stripe_payment_method_id: 'pm_card_stripe',
  consent_text_version: 'v8_2026-06-08',
  source: 'pay_page',
  ...over,
});

// knex stub over the in-memory payment_methods rows so the REAL
// getChargeableAutopayMethod can query post-flip mockState.
const stubKnex = (table) => {
  const q = {
    _criteria: null,
    where(criteria) { q._criteria = criteria; return q; },
    orderBy() { return q; },
    _matches() {
      if (table !== 'payment_methods') return [];
      return mockState.paymentMethodRows.filter(
        (r) => Object.entries(q._criteria).every(([k, v]) => r[k] === v),
      );
    },
    // getChargeableAutopayMethod walks candidates via orderBy().select()
    // since the multi-default fix; first() kept for other callers.
    async select() { return q._matches(); },
    async first() { return q._matches()[0] || null; },
  };
  return q;
};

const PI = { id: 'pi_ach_1', metadata: { type: 'monthly_autopay' } };

beforeEach(() => {
  jest.clearAllMocks();
  resetMockState();
});

describe('handleAchFailure — escalation error propagation', () => {
  test('an escalation write failure rejects so the event is redelivered (never acked-and-lost)', async () => {
    mockState.recentFailures = 2;
    mockState.failCustomerUpdate = true;

    await expect(handleAchFailure(PI, 'R01', 'evt_1')).rejects.toThrow('escalation write failed');
    // No customer SMS for an escalation that never committed.
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });

  test('SMS provider failure stays non-critical — handler resolves, follow-up engine still notified', async () => {
    mockState.recentFailures = 1;
    mockSendCustomerMessage.mockRejectedValueOnce(new Error('twilio down'));

    await expect(handleAchFailure(PI, 'R01', 'evt_2')).resolves.toBeUndefined();
    expect(mockHandleAutopayFailure).toHaveBeenCalledWith('cust-1');
  });

  test('replayed event (already in ach_failure_log) skips SMS + follow-up side effects', async () => {
    mockState.achLogRow = { id: 'log-1' };

    await expect(handleAchFailure(PI, 'R01', 'evt_3')).resolves.toBeUndefined();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });

  // Codex #4971 r22 P1: a termite annual RENEWAL debit has its own failure
  // follow-through (leg 7d → 'declined' → one renewal notice + pay link,
  // never a retry). The generic ladder must not send a second, contradictory
  // "we'll retry" notice, log an escalation failure, or flip methods.
  test('a termite renewal successor\'s debit failure is left to the renewal follow-through — no ACH notice, no escalation, no log row', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];
    mockState.invoiceRow = { id: 'inv-renewal', customer_id: 'cust-1', payer_id: null };
    mockState.termiteRenewalTerm = { id: 'succ-1' };
    mockState.termiteGateOn = true;

    await expect(handleAchFailure(PI, 'R01', 'evt_r22')).resolves.toBeUndefined();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
    expect(mockState.trxUpdates).toEqual([]);
    expect(mockState.customerUpdates).toEqual([]);
  });

  // Codex #4971 r25 P1: with the gate OFF the renewal sweep (leg 7d) never
  // runs, so a renewal debit's failure would have no owner — the generic
  // ladder keeps handling it.
  test('gate OFF: a renewal successor\'s debit failure still takes the ordinary ACH path (the renewal reconciler is not running)', async () => {
    mockState.recentFailures = 1;
    mockState.invoiceRow = { id: 'inv-renewal', customer_id: 'cust-1', payer_id: null };
    mockState.termiteRenewalTerm = { id: 'succ-1' };
    mockState.termiteGateOn = false;

    await expect(handleAchFailure(PI, 'R01', 'evt_r25')).resolves.toBeUndefined();
    expect(mockHandleAutopayFailure).toHaveBeenCalledWith('cust-1');
  });

  test('a non-renewal invoice on the same shape still takes the ordinary ACH path', async () => {
    mockState.recentFailures = 1;
    mockState.invoiceRow = { id: 'inv-plain', customer_id: 'cust-1', payer_id: null };
    mockState.termiteRenewalTerm = null;
    mockState.termiteGateOn = true;

    await expect(handleAchFailure(PI, 'R01', 'evt_r22b')).resolves.toBeUndefined();
    expect(mockHandleAutopayFailure).toHaveBeenCalledWith('cust-1');
  });
});

describe('handleAchFailure — GATE_ACH_FAILURE_EMAIL bank failure email', () => {
  const EVENT = 'evt_mail_1';

  beforeEach(() => {
    mockState.achEmailOn = true;
    mockState.invoiceRow = { id: 'inv-plain', customer_id: 'cust-1', payer_id: null };
  });

  test('gate off: no email is attempted and the text path is unchanged', async () => {
    mockState.achEmailOn = false;
    mockState.recentFailures = 2;

    await handleAchFailure(PI, 'R01', EVENT);

    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockAchEmailRecorded).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test.each([
    [1, 'ach_retry_notice'],
    [2, 'ach_card_fallback'],
    // No consented card on file: Auto Pay was turned off, so the "pay by card" email, never "Auto Pay uses your card".
    [3, 'ach_suspended_no_card'],
  ])('%i recent failure(s) send the %s email for this payment intent and event', async (recentFailures, messageType) => {
    mockState.recentFailures = recentFailures;

    await handleAchFailure(PI, 'R01', EVENT);

    expect(mockSendAchFailureNotice).toHaveBeenCalledTimes(1);
    expect(mockSendAchFailureNotice).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1', invoiceId: 'inv-plain', paymentId: 'pay-1', paymentIntentId: 'pi_ach_1', eventId: EVENT, messageType,
    }));
    expect(mockHandleAutopayFailure).toHaveBeenCalledWith('cust-1');
  });

  test('stage 3 says "Auto Pay now uses your card" only when the flip moved a customer on Auto Pay to a consented card', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];

    await handleAchFailure(PI, 'R01', EVENT);

    expect(mockState.customerUpdates).toContainEqual(expect.objectContaining({ autopay_payment_method_id: 'pm-card' }));
    expect(mockSendAchFailureNotice).toHaveBeenCalledWith(expect.objectContaining({ messageType: 'ach_suspended' }));
  });

  test('stage 3 for a customer not on Auto Pay gets the "pay by card" email even when a consented card was flipped', async () => {
    mockState.recentFailures = 3;
    mockState.customer = { ...mockState.customer, autopay_enabled: false };
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];

    await handleAchFailure(PI, 'R01', EVENT);

    expect(mockState.customerUpdates).toContainEqual(expect.objectContaining({ autopay_payment_method_id: 'pm-card' }));
    expect(mockSendAchFailureNotice).toHaveBeenCalledWith(expect.objectContaining({ messageType: 'ach_suspended_no_card' }));
  });

  test('stage 3 whose consented card vanished before the flip gets the "pay by card" email', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];
    mockState.vanishCardAfterResolve = true;

    await handleAchFailure(PI, 'R01', EVENT);

    expect(mockState.customerUpdates).toContainEqual(expect.objectContaining({ autopay_enabled: false }));
    expect(mockSendAchFailureNotice).toHaveBeenCalledWith(expect.objectContaining({ messageType: 'ach_suspended_no_card' }));
  });

  test('a replay whose email is already recorded sends nothing and skips follow-ups', async () => {
    mockState.achLogRow = { id: 'log-1' };
    mockAchEmailRecorded.mockResolvedValueOnce(true);

    await expect(handleAchFailure(PI, 'R01', EVENT)).resolves.toBeUndefined();

    expect(mockAchEmailRecorded).toHaveBeenCalledWith({ paymentIntentId: 'pi_ach_1', eventId: EVENT, messageType: 'ach_retry_notice' });
    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });

  test('a replay with no recorded email re-attempts the email once, without re-counting follow-ups', async () => {
    mockState.achLogRow = { id: 'log-1' };

    await expect(handleAchFailure(PI, 'R01', EVENT)).resolves.toBeUndefined();

    expect(mockSendAchFailureNotice).toHaveBeenCalledTimes(1);
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });

  test('a transient email miss fails the handler after the follow-ups so Stripe redelivers', async () => {
    mockSendAchFailureNotice.mockResolvedValueOnce({ ok: false, retryable: true, reason: 'billing_prefs_unavailable' });

    await expect(handleAchFailure(PI, 'R01', EVENT)).rejects.toThrow('ACH failure email not delivered');
    expect(mockHandleAutopayFailure).toHaveBeenCalledWith('cust-1');
  });

  test.each([
    ['no email on file', { ok: false, skipped: true, reason: 'missing_email' }],
    ['a suppressed address', { ok: false, blocked: true, reason: 'Suppressed: unsubscribe' }],
    ['a dispute hold', { ok: false, blocked: true, skipped: true, retryable: true, code: 'COLLECTION_HOLD_DEFER' }],
  ])('%s is not an error and not retried', async (_label, outcome) => {
    mockSendAchFailureNotice.mockResolvedValueOnce(outcome);

    await expect(handleAchFailure(PI, 'R01', EVENT)).resolves.toBeUndefined();
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('a payer-billed invoice and a termite renewal debit still return before any email', async () => {
    mockState.invoiceRow = { id: 'inv-payer', customer_id: 'cust-1', payer_id: 'payer-1' };
    await handleAchFailure(PI, 'R01', 'evt_payer');

    mockState.invoiceRow = { id: 'inv-renewal', customer_id: 'cust-1', payer_id: null };
    mockState.termiteRenewalTerm = { id: 'succ-1' };
    mockState.termiteGateOn = true;
    await handleAchFailure(PI, 'R01', 'evt_renewal');

    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockAchEmailRecorded).not.toHaveBeenCalled();
  });
});

describe('handleAchFailure — >=3 failures card fallback', () => {
  test('card fallback is complete: flags flipped on both rows, customer repointed, method chargeable', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];

    await handleAchFailure(PI, 'R01', 'evt_4');

    const bank = mockState.paymentMethodRows.find((r) => r.id === 'pm-bank');
    const card = mockState.paymentMethodRows.find((r) => r.id === 'pm-card');
    // Non-selected rows: BOTH flags cleared (customer-autopay PUT idiom).
    expect(bank.is_default).toBe(false);
    expect(bank.autopay_enabled).toBe(false);
    // The card carries BOTH flags — is_default alone is not chargeable.
    expect(card.is_default).toBe(true);
    expect(card.autopay_enabled).toBe(true);
    // Customer-level pointer follows the card in the same transaction.
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ autopay_payment_method_id: 'pm-card' }),
    );
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ ach_status: 'suspended' }),
    );

    // The collection predicate must now find the card — this is what
    // every future autopay charge calls before charging.
    const method = await getChargeableAutopayMethod({ id: 'cust-1' }, stubKnex);
    expect(method).toBeTruthy();
    expect(method.id).toBe('pm-card');
    expect(method.method_type).toBe('card');

    // The suspension SMS lane fired, deep-linking the real Billing tab
    // (query-param routed — the customer app has no /billing path).
    expect(mockRenderTemplate).toHaveBeenCalledWith(
      'ach_suspended',
      expect.objectContaining({ billing_url: 'https://portal.test/?tab=billing' }),
      expect.anything(),
    );
  });

  test('no card on file: ACH suspended AND autopay disarmed — the sweep cannot re-debit the dead bank (Codex round 2 P1)', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW()];

    await expect(handleAchFailure(PI, 'R01', 'evt_5')).resolves.toBeUndefined();

    const bank = mockState.paymentMethodRows.find((r) => r.id === 'pm-bank');
    // Display default stays (portal state), but the chargeable predicate
    // (is_default AND autopay_enabled) is broken method-side…
    expect(bank.is_default).toBe(true);
    expect(bank.autopay_enabled).toBe(false);
    expect(await getChargeableAutopayMethod({ id: 'cust-1' }, stubKnex)).toBeFalsy();
    // …and the retry sweep's stop condition is set customer-side, so the
    // armed retry_count/next_retry_at row parks instead of re-debiting.
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ autopay_enabled: false }),
    );
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ ach_status: 'suspended' }),
    );
    expect(mockState.customerUpdates.some((p) => p.autopay_payment_method_id)).toBe(false);
  });

  test('2 failures sends the verification notice, not a switch claim — no method flip happens', async () => {
    mockState.recentFailures = 2;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];

    await handleAchFailure(PI, 'R01', 'evt_6');

    const bank = mockState.paymentMethodRows.find((r) => r.id === 'pm-bank');
    const card = mockState.paymentMethodRows.find((r) => r.id === 'pm-card');
    expect(bank.is_default).toBe(true);
    expect(card.is_default).toBe(false);
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ ach_status: 'needs_verification' }),
    );
    expect(mockRenderTemplate).toHaveBeenCalledWith(
      'ach_card_fallback',
      expect.objectContaining({ billing_url: 'https://portal.test/?tab=billing' }),
      expect.anything(),
    );
  });
});

describe('handleAchFailure — consent-scoped fallback (enrollment consent required)', () => {
  const cardOf = () => mockState.paymentMethodRows.find((r) => r.id === 'pm-card');
  const bankOf = () => mockState.paymentMethodRows.find((r) => r.id === 'pm-bank');

  test('hold-only consent (estimate_card_hold) never promotes the card into Auto Pay', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT({ source: 'estimate_card_hold' })];

    await expect(handleAchFailure(PI, 'R01', 'evt_7')).resolves.toBeUndefined();

    // No flip anywhere: the hold-only card stays out of Auto Pay and the
    // account is deliberately left without a fallback.
    expect(cardOf().is_default).toBe(false);
    expect(cardOf().autopay_enabled).toBe(false);
    expect(bankOf().is_default).toBe(true);
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ ach_status: 'suspended' }),
    );
    expect(mockState.customerUpdates.some((p) => p.autopay_payment_method_id)).toBe(false);
  });

  test('pre-v8 consent copy does not authorize enrollment — no fallback', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT({ consent_text_version: 'v0_implicit_pre_consent' })];

    await handleAchFailure(PI, 'R01', 'evt_8');

    expect(cardOf().autopay_enabled).toBe(false);
    expect(mockState.customerUpdates.some((p) => p.autopay_payment_method_id)).toBe(false);
  });

  test('a later Auto Pay opt-out is honored — consented card still not promoted', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];
    mockState.lastAutopayToggle = { event_type: 'autopay_disabled' };

    await handleAchFailure(PI, 'R01', 'evt_9');

    expect(cardOf().autopay_enabled).toBe(false);
    expect(mockState.customerUpdates.some((p) => p.autopay_payment_method_id)).toBe(false);
  });

  test('consent lookup error fails closed: rejects for redelivery, no flip, no SMS', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];
    mockState.failConsentLookup = true;

    await expect(handleAchFailure(PI, 'R01', 'evt_10')).rejects.toThrow('consent lookup failed');

    expect(cardOf().autopay_enabled).toBe(false);
    expect(mockState.customerUpdates).toHaveLength(0);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });
});

// Codex round 2 (07-18, P2): the retry sweep charges whatever ends up
// default+enabled with no expiry re-check, so an expired card must never be
// promoted into Auto Pay by the ACH suspension flip. Junk expiry data reads
// as expired (same fail-closed rule as the portal enable gate); when only
// expired cards are consented, the no-fallback disarm path applies instead.
describe('handleAchFailure — expired-card fallback exclusion (Codex round 2)', () => {
  const cardOf = (id = 'pm-card') => mockState.paymentMethodRows.find((r) => r.id === id);

  test('an expired consented card is never promoted — autopay disarms instead', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), { ...CARD_ROW(), exp_year: 2024 }];
    mockState.consentRows = [CARD_CONSENT()];

    await handleAchFailure(PI, 'R01', 'evt_exp_1');

    expect(cardOf().is_default).toBe(false);
    expect(cardOf().autopay_enabled).toBe(false);
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ autopay_enabled: false }),
    );
    expect(mockState.customerUpdates.some((p) => p.autopay_payment_method_id)).toBe(false);
  });

  test('junk expiry data fails closed — treated as expired, no promotion', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), { ...CARD_ROW(), exp_month: null, exp_year: null }];
    mockState.consentRows = [CARD_CONSENT()];

    await handleAchFailure(PI, 'R01', 'evt_exp_2');

    expect(cardOf().autopay_enabled).toBe(false);
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ autopay_enabled: false }),
    );
  });

  test('a current consented card is still promoted past an expired one ahead of it', async () => {
    mockState.recentFailures = 3;
    const expiredDefault = {
      ...CARD_ROW(), id: 'pm-card-old', stripe_payment_method_id: 'pm_card_old', is_default: true, exp_year: 2024,
    };
    mockState.paymentMethodRows = [BANK_ROW(), expiredDefault, CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT(), CARD_CONSENT({ stripe_payment_method_id: 'pm_card_old' })];

    await handleAchFailure(PI, 'R01', 'evt_exp_3');

    expect(cardOf().is_default).toBe(true);
    expect(cardOf().autopay_enabled).toBe(true);
    expect(cardOf('pm-card-old').autopay_enabled).toBe(false);
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ autopay_payment_method_id: 'pm-card' }),
    );
  });
});

// Codex round 3 (07-18, P2): the fallback card is resolved OUTSIDE the
// escalation transaction — if it is removed in that window, the flip
// update hits 0 rows and the old code still repointed the customer at the
// dead id with autopay left armed, so the retry sweep final-failed with
// 'No Stripe autopay payment method on file' instead of parking.
describe('handleAchFailure — fallback card vanishes before the transaction (Codex round 3)', () => {
  test('0-row flip → disarm path, never a dead pointer', async () => {
    mockState.recentFailures = 3;
    mockState.paymentMethodRows = [BANK_ROW(), CARD_ROW()];
    mockState.consentRows = [CARD_CONSENT()];
    mockState.vanishCardAfterResolve = true;

    await expect(handleAchFailure(PI, 'R01', 'evt_toctou')).resolves.toBeUndefined();

    // No dead pointer stored…
    expect(mockState.customerUpdates.some((p) => p.autopay_payment_method_id)).toBe(false);
    // …the sweep's stop condition is set…
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ autopay_enabled: false }),
    );
    expect(mockState.customerUpdates).toContainEqual(
      expect.objectContaining({ ach_status: 'suspended' }),
    );
    // …and the surviving bank row is not chargeable.
    const bank = mockState.paymentMethodRows.find((r) => r.id === 'pm-bank');
    expect(bank.autopay_enabled).toBe(false);
    expect(await getChargeableAutopayMethod({ id: 'cust-1' }, stubKnex)).toBeFalsy();
  });
});

describe('B-07: handleAchFailure resolves invoice even after saved-card failure clears stripe_payment_intent_id', () => {
  const INV_UUID = '11111111-1111-4111-8111-111111111111';
  const helpers = require('../routes/stripe-webhook-helpers');

  test('handlePaymentIntentFailed passes failedAttemptInvoice so termite renewal ACH skips generic ladder after PI clear', async () => {
    const liveInvoice = {
      id: INV_UUID,
      customer_id: 'cust-1',
      invoice_number: 'INV-TERM-1',
      status: 'processing',
      payer_id: null,
      stripe_payment_intent_id: 'pi_ach_renewal',
    };
    mockState.paymentRow = { id: 'pay-r1', customer_id: 'cust-1', stripe_payment_intent_id: 'pi_ach_renewal' };
    mockState.savedCardAttemptRow = { id: 'att-1', invoice_id: INV_UUID, status: 'claimed', stripe_payment_intent_id: 'pi_ach_renewal' };
    mockState.termiteRenewalTerm = { id: 'succ-term-1' };
    mockState.termiteGateOn = true;
    mockState.achEmailOn = true;
    helpers.savedCardAttemptMatchesPaymentIntent.mockReturnValueOnce(true);
    mockState.invoiceLookup = (wheres) => {
      const piWhere = wheres.find((w) => 'stripe_payment_intent_id' in w);
      if (piWhere) return liveInvoice.stripe_payment_intent_id === piWhere.stripe_payment_intent_id ? { ...liveInvoice } : null;
      const idWhere = wheres.find((w) => 'id' in w);
      if (idWhere) return idWhere.id === liveInvoice.id ? { ...liveInvoice } : null;
      return null;
    };
    // Simulate resolveFailedInvoiceSavedCardChargeAttempt clearing invoices.stripe_payment_intent_id before handleAchFailure runs.
    mockResolveFailedSavedCard.mockImplementationOnce(async () => {
      liveInvoice.stripe_payment_intent_id = null;
      return true;
    });

    await handlePaymentIntentFailed({
      id: 'pi_ach_renewal',
      metadata: { source: 'admin_card_on_file', saved_card_attempt_id: 'att-1' },
      last_payment_error: { message: 'NSF', code: 'insufficient_funds', payment_method: { type: 'us_bank_account' } },
    }, 'evt_b07_renewal');

    expect(liveInvoice.stripe_payment_intent_id).toBeNull();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });

  test('handlePaymentIntentFailed passes failedAttemptInvoice so payer-billed ACH skips homeowner handling after PI clear', async () => {
    const liveInvoice = {
      id: INV_UUID,
      customer_id: 'cust-1',
      invoice_number: 'INV-PAYER-1',
      status: 'processing',
      payer_id: 'payer-99',
      stripe_payment_intent_id: 'pi_ach_payer',
    };
    mockState.paymentRow = { id: 'pay-p1', customer_id: 'cust-1', stripe_payment_intent_id: 'pi_ach_payer' };
    mockState.savedCardAttemptRow = { id: 'att-2', invoice_id: INV_UUID, status: 'claimed', stripe_payment_intent_id: 'pi_ach_payer' };
    mockState.achEmailOn = true;
    helpers.savedCardAttemptMatchesPaymentIntent.mockReturnValueOnce(true);
    mockState.invoiceLookup = (wheres) => {
      const piWhere = wheres.find((w) => 'stripe_payment_intent_id' in w);
      if (piWhere) return liveInvoice.stripe_payment_intent_id === piWhere.stripe_payment_intent_id ? { ...liveInvoice } : null;
      return null;
    };
    mockResolveFailedSavedCard.mockImplementationOnce(async () => {
      liveInvoice.stripe_payment_intent_id = null;
      return true;
    });

    await handlePaymentIntentFailed({
      id: 'pi_ach_payer',
      metadata: { source: 'admin_card_on_file', saved_card_attempt_id: 'att-2' },
      last_payment_error: { message: 'NSF', code: 'insufficient_funds', payment_method: { type: 'us_bank_account' } },
    }, 'evt_b07_payer');

    expect(liveInvoice.stripe_payment_intent_id).toBeNull();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });

  test('direct handleAchFailure falls back to metadata waves_invoice_id and ledgerInvoiceId when PI binding is cleared', async () => {
    mockState.achEmailOn = true;
    mockState.recentFailures = 1;
    mockState.paymentRow = {
      id: 'pay-meta-1',
      customer_id: 'cust-1',
      stripe_payment_intent_id: 'pi_cleared',
      metadata: JSON.stringify({ invoice_id: INV_UUID }),
    };
    const clearedInvoice = { id: INV_UUID, customer_id: 'cust-1', payer_id: null, stripe_payment_intent_id: null };
    mockState.invoiceLookup = (wheres) => {
      const idWhere = wheres.find((w) => 'id' in w);
      return idWhere && idWhere.id === INV_UUID ? clearedInvoice : null;
    };

    await handleAchFailure({ id: 'pi_cleared', metadata: {} }, 'R01', 'evt_b07_ledger');

    expect(mockSendAchFailureNotice).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      invoiceId: INV_UUID,
      paymentId: 'pay-meta-1',
    }));
  });

  test('direct handleAchFailure resolves payer-billed invoice via ledgerInvoiceId when PI binding is cleared', async () => {
    mockState.achEmailOn = true;
    mockState.paymentRow = {
      id: 'pay-meta-payer',
      customer_id: 'cust-1',
      stripe_payment_intent_id: 'pi_cleared_payer',
      metadata: JSON.stringify({ invoice_id: INV_UUID }),
    };
    const clearedPayerInvoice = { id: INV_UUID, customer_id: 'cust-1', invoice_number: 'INV-P2', payer_id: 'payer-42', stripe_payment_intent_id: null };
    mockState.invoiceLookup = (wheres) => {
      const idWhere = wheres.find((w) => 'id' in w);
      return idWhere && idWhere.id === INV_UUID ? clearedPayerInvoice : null;
    };

    await handleAchFailure({ id: 'pi_cleared_payer', metadata: {} }, 'R01', 'evt_b07_ledger_payer');

    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
  });

  test('payment.payer_id (and metadata.payer_id) directly skips homeowner ACH handling even without an invoice row', async () => {
    mockState.achEmailOn = true;
    mockState.invoiceRow = null;
    mockState.paymentRow = {
      id: 'pay-direct-payer',
      customer_id: 'cust-1',
      payer_id: 'payer-77',
      stripe_payment_intent_id: 'pi_direct_payer',
    };

    await handleAchFailure({ id: 'pi_direct_payer', metadata: {} }, 'R01', 'evt_direct_payer');

    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
    expect(mockState.customerUpdates).toEqual([]);
  });

  test('invoice lookup DB error propagates through handleAchFailure so Stripe retries before any homeowner action', async () => {
    mockState.achEmailOn = true;
    mockState.paymentRow = {
      id: 'pay-db-err',
      customer_id: 'cust-1',
      stripe_payment_intent_id: 'pi_db_err',
      metadata: JSON.stringify({ invoice_id: INV_UUID }),
    };
    mockState.invoiceLookup = () => { throw new Error('db connection reset'); };

    await expect(handleAchFailure({ id: 'pi_db_err', metadata: {} }, 'R01', 'evt_db_err'))
      .rejects.toThrow('db connection reset');

    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
    expect(mockState.customerUpdates).toEqual([]);
  });

  test('known invoice id that cannot be loaded fails closed and skips homeowner ACH handling', async () => {
    mockState.achEmailOn = true;
    mockState.paymentRow = {
      id: 'pay-missing-inv',
      customer_id: 'cust-1',
      stripe_payment_intent_id: 'pi_missing_inv',
      metadata: JSON.stringify({ invoice_id: INV_UUID }),
    };
    mockState.invoiceLookup = () => null;

    await handleAchFailure({ id: 'pi_missing_inv', metadata: {} }, 'R01', 'evt_missing_inv');

    expect(mockSendAchFailureNotice).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockHandleAutopayFailure).not.toHaveBeenCalled();
    expect(mockState.customerUpdates).toEqual([]);
  });

  test('resetAchFailureStateForSucceededIntent honors payment.payer_id and fails closed on invoice lookup errors', async () => {
    const db = require('../models/db');
    const touchedTables = () => db.mock.calls.map(([t]) => t);

    // Direct payment.payer_id → never resets ach_failure_log or customers.ach_status.
    mockState.paymentRow = { id: 'pay-ok-payer', customer_id: 'cust-1', payer_id: 'payer-88', stripe_payment_intent_id: 'pi_ok_payer' };
    await resetAchFailureStateForSucceededIntent({ id: 'pi_ok_payer', payment_method_types: ['us_bank_account'], metadata: {} });
    expect(touchedTables()).not.toContain('ach_failure_log');
    expect(touchedTables()).not.toContain('customers');

    // Invoice lookup DB error → fails closed, never resets homeowner ACH state.
    db.mockClear();
    mockState.paymentRow = {
      id: 'pay-ok-err',
      customer_id: 'cust-1',
      stripe_payment_intent_id: 'pi_ok_err',
      metadata: JSON.stringify({ invoice_id: INV_UUID }),
    };
    mockState.invoiceLookup = () => { throw new Error('db timeout'); };
    await resetAchFailureStateForSucceededIntent({ id: 'pi_ok_err', payment_method_types: ['us_bank_account'], metadata: {} });
    expect(touchedTables()).not.toContain('ach_failure_log');
    expect(touchedTables()).not.toContain('customers');
  });
});
