/**
 * payment_intent.payment_failed → async monthly-autopay bounce arming.
 *
 * ACH autopay charges record 'processing' at initiation, so the monthly
 * cron's synchronous catch (the only path that armed retry_count /
 * next_retry_at) never runs for them. The bank return arrives days later
 * as payment_intent.payment_failed; the handler must arm the SAME retry
 * ladder the cron arms so processPaymentRetries() re-collects the month.
 *
 * Contract pinned here:
 *  - invoice-less monthly_autopay bounce on a 'processing' row → armed
 *    with the cron's first-rung cadence (RETRY_DELAYS_DAYS[0] days) and
 *    retry_count = prior failed attempts for the obligation month;
 *  - invoice-linked PIs are NEVER armed (that lane reopens the invoice
 *    and dunning collects — arming would double-collect);
 *  - non-monthly PIs and rows that were already 'failed' (sync lane, the
 *    cron armed those) are untouched;
 *  - 2 prior failed attempts on ACH = NACHA 2-retry cap reached (3 total
 *    attempts max): routes immediately to terminal finalization (`ach_no_retry`
 *    + `ach_cap_exhausted`) instead of arming another +2d bank debit;
 *  - non-insufficient_funds ACH returns (account_closed, debit_not_authorized,
 *    missing code) never arm a 2-day bank retry; they park with ach_no_retry
 *    and Day-6 grace so processPaymentRetries finalizes without re-debiting;
 *  - failed ACH intents missing last_payment_error.payment_method still enter
 *    the ACH allowlist/cap via payment_method_types or payment_methods lookup;
 *  - arming is idempotent (whereNull guards) under webhook redelivery;
 *  - the invoice-link lookup FAILS CLOSED (Codex #2822 P1): a transient
 *    DB error rejects the handler (webhook 500s, Stripe redelivers)
 *    instead of reading as "invoice-less" and arming a ladder that could
 *    double-collect alongside the invoice/dunning lane.
 */
const mockConstructEvent = jest.fn();
const mockRetrieveIntent = jest.fn();
jest.mock('stripe', () => jest.fn(() => ({
  webhooks: { constructEvent: mockConstructEvent },
  paymentIntents: { retrieve: mockRetrieveIntent },
})));
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));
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
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ bellWritten: true })) }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true })),
}));
jest.mock('../services/sms-template-renderer', () => ({
  renderRequiredSmsTemplate: jest.fn(async () => 'msg'),
}));
jest.mock('../services/stripe-invoice-state', () => ({
  assertInvoicePaymentIntentTenderMatches: jest.fn(),
  isAchPaymentIntent: jest.fn(() => true),
  isTerminalInvoicePaymentIntent: jest.fn(() => false),
  nextInvoiceStatusAfterFailedPayment: jest.fn(() => 'sent'),
}));
jest.mock('../services/stripe-pricing', () => ({ computeChargeAmount: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => false), gates: {}, achFailureEmailLive: () => false }));
jest.mock('../services/invoice-helpers', () => ({ INVOICE_UNCOLLECTIBLE_STATUSES: ['void'], invoiceAmountDue: jest.fn() }));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: jest.fn(() => 'https://portal.test') }));
jest.mock('../services/payment-lifecycle-email', () => ({ sendPaymentFailed: jest.fn(async () => {}) }));
jest.mock('../services/receipt-delivery-queue', () => ({}));
jest.mock('../services/payment-failure-notifications', () => ({
  enqueuePaymentFailureNotification: jest.fn(async () => ({ enqueued: true })),
}));
jest.mock('../services/annual-prepay-renewals', () => ({ syncTermForInvoicePayment: jest.fn() }));
jest.mock('../services/estimate-deposits', () => ({ handleDepositChargeReversed: jest.fn(async () => ({ handled: false })) }));
jest.mock('../services/stripe', () => ({
  friendlyStripeError: jest.fn(() => 'Payment could not be completed.'),
  resolveFailedInvoiceSavedCardChargeAttempt: jest.fn(async () => false),
}));
jest.mock('../services/customer-health', () => ({ scoreCustomer: jest.fn(async () => {}) }));
jest.mock('../services/invoice-followups', () => ({ handleAutopayFailure: jest.fn(async () => {}) }));
jest.mock('../services/autopay-log', () => ({ logAutopay: jest.fn(async () => {}) }));
// The arming path lazy-requires only the cadence constant from the cron.
jest.mock('../services/billing-cron', () => ({ RETRY_DELAYS_DAYS: [2, 2] }));

// Mutable fixtures behind the shared db mock.
const mockState = {};
function resetMockState() {
  Object.assign(mockState, {
    processingRow: null,   // payments row matched by { pi, status: 'processing' }
    paymentRow: null,      // payments row matched by { pi } alone
    invoiceRow: null,      // invoices row matched by the PI
    webhookEvent: null,
    failInvoiceLookup: false, // invoices .first() throws (fail-closed path)
    priorFailedCount: 0,   // payments count() result (prior attempts)
    priorAchFailedCount: null, // optional separate count for bank-only prior attempts
    customer: { id: 'cust-1', first_name: 'Pat', phone: '+15550001111' },
    paymentMethodRow: null, // payment_methods .first() lookup
    recentFailures: 1,     // ach_failure_log count inside the trx
    updates: [],           // { table, wheres, patch } outside transactions
    trxUpdates: [],
  });
}

function mockMakeBuilder(table, sink) {
  const b = { _wheres: [], _counted: false };
  const chain = (name) => {
    b[name] = (...args) => {
      if (args.length && typeof args[0] === 'object') b._wheres.push(args[0]);
      else if (args.length && typeof args[0] === 'function') args[0].call(b);
      else if (args.length) b._wheres.push({ [name]: args });
      return b;
    };
  };
  ['where', 'andWhere', 'orWhere', 'whereNot', 'whereIn', 'whereNotIn',
    'whereNull', 'whereNotNull', 'whereRaw', 'orderBy', 'select'].forEach(chain);
  b.modify = (fn) => { fn(b); return b; };
  b.count = () => { b._counted = true; return b; };
  b.columnInfo = async () => ({ stripe_event_id: {} });
  b.first = async () => {
    if (table === 'stripe_webhook_events') return mockState.webhookEvent;
    const hasBankFilter = b._wheres.some((w) => w && w.whereRaw && String(w.whereRaw[0] || '').includes('us_bank_account'));
    if (table === 'payments') {
      if (b._counted) {
        return { cnt: hasBankFilter && mockState.priorAchFailedCount != null ? mockState.priorAchFailedCount : mockState.priorFailedCount };
      }
      const wantsProcessing = b._wheres.some((w) => w && w.status === 'processing');
      if (wantsProcessing) return mockState.processingRow;
      return mockState.paymentRow;
    }
    if (table === 'invoices') {
      if (mockState.failInvoiceLookup) throw new Error('invoice lookup failed');
      return mockState.invoiceRow;
    }
    if (table === 'customers') return mockState.customer;
    if (table === 'payment_methods') return mockState.paymentMethodRow;
    if (table === 'ach_failure_log') {
      if (b._counted) return { cnt: mockState.recentFailures };
      return null;
    }
    return null;
  };
  // Awaiting the bare builder resolves an empty row list — the real
  // findConsentedChargeableCard (handleAchFailure's consent-scoped
  // fallback resolution) lists saved cards this way; no cards here keeps
  // these tests on the arming contract.
  b.then = (resolve, reject) => Promise.resolve([]).then(resolve, reject);
  b.update = async (patch) => {
    if (table === 'stripe_webhook_events') Object.assign(mockState.webhookEvent, patch);
    sink.push({ table, wheres: b._wheres, patch });
    return 1;
  };
  b.insert = (row) => {
    if (table !== 'stripe_webhook_events') return Promise.resolve([]);
    const inserted = !mockState.webhookEvent;
    if (inserted) mockState.webhookEvent = row;
    return { onConflict: () => ({ ignore: () => ({ returning: async () => inserted ? [{ id: row.id }] : [] }) }) };
  };
  return b;
}

jest.mock('../models/db', () => {
  const db = jest.fn((table) => mockMakeBuilder(table, mockState.updates));
  db.raw = jest.fn(async () => ({ rowCount: 0 }));
  db.transaction = jest.fn(async (fn) => {
    const trx = jest.fn((table) => mockMakeBuilder(table, mockState.trxUpdates));
    trx.raw = jest.fn(async () => {});
    return fn(trx);
  });
  return db;
});

const {
  _handlePaymentIntentFailed: handlePaymentIntentFailed,
  _armMonthlyAutopayRetryForAsyncFailure: armMonthlyAutopayRetryForAsyncFailure,
} = require('../routes/stripe-webhook');
const { logAutopay } = require('../services/autopay-log');

const processingRow = (over = {}) => ({
  id: 'pay-proc-1',
  customer_id: 'cust-1',
  status: 'processing',
  amount: '33.00',
  payment_date: '2026-07-01',
  retry_count: 0,
  next_retry_at: null,
  superseded_by_payment_id: null,
  metadata: JSON.stringify({ billed_month: '2026-07' }),
  ...over,
});

const achBouncePI = (over = {}) => ({
  id: 'pi_ach_1',
  metadata: { type: 'monthly_autopay', billed_month: '2026-07' },
  latest_charge: 'ch_1',
  last_payment_error: {
    message: 'The customer\'s bank account could not be debited.',
    code: 'insufficient_funds',
    payment_method: { type: 'us_bank_account' },
  },
  ...over,
});

const armUpdates = () => mockState.updates.filter(
  (u) => u.table === 'payments' && u.patch.next_retry_at !== undefined && u.patch.retry_count !== undefined,
);

beforeEach(() => {
  jest.clearAllMocks();
  mockRetrieveIntent.mockResolvedValue({ status: 'requires_payment_method' });
  resetMockState();
});

describe('async monthly-autopay bounce arming', () => {
  test('invoice-less monthly ACH bounce arms the retry ladder with the cron cadence (+2 days, rung 0)', async () => {
    const row = processingRow();
    mockState.processingRow = row;
    mockState.paymentRow = row;

    const before = Date.now();
    await handlePaymentIntentFailed(achBouncePI(), 'evt_1');

    const arms = armUpdates();
    expect(arms).toHaveLength(1);
    expect(arms[0].patch.retry_count).toBe(0);
    // Mirror of billing-cron's first rung: RETRY_DELAYS_DAYS[0] = 2 days out.
    const nextRetryMs = new Date(arms[0].patch.next_retry_at).getTime();
    const twoDays = 2 * 24 * 60 * 60 * 1000;
    expect(nextRetryMs - before).toBeGreaterThanOrEqual(twoDays - 60 * 1000);
    expect(nextRetryMs - before).toBeLessThanOrEqual(twoDays + 60 * 1000);
    // Idempotency guards must ride the arming update itself.
    expect(arms[0].wheres).toContainEqual({ whereNull: ['superseded_by_payment_id'] });
    expect(arms[0].wheres).toContainEqual({ whereNull: ['next_retry_at'] });
    // The status flip to failed still happens.
    const flip = mockState.updates.find((u) => u.table === 'payments' && u.patch.status === 'failed');
    expect(flip).toBeTruthy();
    expect(logAutopay).toHaveBeenCalledWith('cust-1', 'charge_failed',
      expect.objectContaining({
        paymentId: 'pay-proc-1',
        details: expect.objectContaining({ source: 'autopay_async_bounce', billed_month: '2026-07' }),
      }));
  });

  test('invoice-linked PI is NEVER armed — the invoice lane re-collects (double-collect guard)', async () => {
    const row = processingRow();
    mockState.processingRow = row;
    mockState.paymentRow = row;
    mockState.invoiceRow = { id: 'inv-1', status: 'processing', customer_id: 'cust-1' };

    await handlePaymentIntentFailed(achBouncePI(), 'evt_2');

    expect(armUpdates()).toHaveLength(0);
    // The invoice reopen path still runs.
    const reopen = mockState.updates.find((u) => u.table === 'invoices' && u.patch.paid_at === null);
    expect(reopen).toBeTruthy();
  });

  test('non-monthly (pay-page style) PI metadata does not arm', async () => {
    const row = processingRow({ metadata: JSON.stringify({}) });
    mockState.processingRow = row;
    mockState.paymentRow = row;

    await handlePaymentIntentFailed(achBouncePI({ metadata: {} }), 'evt_3');

    expect(armUpdates()).toHaveLength(0);
  });

  test('synchronously-failed row (no processing row at bounce time) is left to the cron ladder', async () => {
    mockState.processingRow = null;
    mockState.paymentRow = processingRow({ status: 'failed', next_retry_at: '2026-07-19T14:00:00Z' });

    await handlePaymentIntentFailed(achBouncePI(), 'evt_4');

    expect(armUpdates()).toHaveLength(0);
  });

  test('row already armed or superseded is not re-armed (redelivery idempotency)', async () => {
    await armMonthlyAutopayRetryForAsyncFailure(
      achBouncePI(),
      processingRow({ next_retry_at: '2026-07-19T14:00:00Z' }),
    );
    await armMonthlyAutopayRetryForAsyncFailure(
      achBouncePI(),
      processingRow({ superseded_by_payment_id: 'pay-other' }),
    );
    expect(armUpdates()).toHaveLength(0);
  });

  test('ladder position carries prior failed attempts for the obligation month (1 prior -> 2nd ACH retry)', async () => {
    mockState.priorFailedCount = 1;
    await armMonthlyAutopayRetryForAsyncFailure(achBouncePI(), processingRow());

    const arms = armUpdates();
    expect(arms).toHaveLength(1);
    expect(arms[0].patch.retry_count).toBe(1);
  });

  test('3 prior attempts on ACH (ladder exhausted) stamps ladder_exhausted=true so even a fallback card cannot run a 4th retry', async () => {
    mockState.priorFailedCount = 3;
    mockState.priorAchFailedCount = 1;
    await armMonthlyAutopayRetryForAsyncFailure(achBouncePI(), processingRow({ payment_method_id: 'pm-bank-1' }));

    const arms = armUpdates();
    expect(arms).toHaveLength(1);
    const db = require('../models/db');
    const stamped = JSON.parse(db.raw.mock.calls[db.raw.mock.calls.length - 1][1][0]);
    expect(stamped).toMatchObject({ ach_no_retry: true, ladder_exhausted: true });
  });

  test('2 prior card failures do NOT consume the ACH retry allowance (0 prior ACH attempts still arms ACH retry)', async () => {
    mockState.priorFailedCount = 2;
    mockState.priorAchFailedCount = 0;
    const before = Date.now();
    await armMonthlyAutopayRetryForAsyncFailure(achBouncePI(), processingRow());

    const arms = armUpdates();
    expect(arms).toHaveLength(1);
    // +2 days normal ACH retry (NOT capped immediately)
    const nextRetryMs = new Date(arms[0].patch.next_retry_at).getTime();
    const twoDays = 2 * 24 * 60 * 60 * 1000;
    expect(nextRetryMs - before).toBeGreaterThanOrEqual(twoDays - 60 * 1000);
    expect(nextRetryMs - before).toBeLessThanOrEqual(twoDays + 60 * 1000);
  });

  test('2 prior ACH attempts = NACHA 2-retry cap reached: routes to immediate terminal finalization (ach_no_retry + ach_cap_exhausted), NOT a +2d bank retry', async () => {
    mockState.priorFailedCount = 2;
    const before = Date.now();
    await armMonthlyAutopayRetryForAsyncFailure(achBouncePI(), processingRow({ payment_method_id: 'pm-bank-1' }));

    const arms = armUpdates();
    expect(arms).toHaveLength(1);
    expect(arms[0].patch.retry_count).toBe(2);
    // Due immediately for next sweep's pre-charge finalization (NOT +2 days out).
    expect(Math.abs(new Date(arms[0].patch.next_retry_at).getTime() - before)).toBeLessThan(60 * 1000);
    const db = require('../models/db');
    const lastRawCall = db.raw.mock.calls[db.raw.mock.calls.length - 1];
    const stamped = JSON.parse(lastRawCall[1][0]);
    expect(stamped).toMatchObject({ ach_no_retry: true, ach_cap_exhausted: true, hard_decline_pm_id: 'pm-bank-1' });
  });

  test('failed ACH intent missing last_payment_error.payment_method still enforces ACH policy via payment_method_types or payment_methods lookup', async () => {
    const { isAchPaymentIntent } = require('../services/stripe-invoice-state');
    isAchPaymentIntent.mockReturnValue(false);
    try {
      // Case 1: single-type payment_method_types: ['us_bank_account']
      mockState.updates = [];
      mockState.priorFailedCount = 0;
      const incompletePi = achBouncePI({
        status: 'requires_payment_method',
        payment_method_types: ['us_bank_account'],
        last_payment_error: { message: 'Account closed', code: 'account_closed' },
      });
      await armMonthlyAutopayRetryForAsyncFailure(incompletePi, processingRow());
      const db = require('../models/db');
      const stamped1 = JSON.parse(db.raw.mock.calls[db.raw.mock.calls.length - 1][1][0]);
      expect(stamped1).toMatchObject({ ach_no_retry: true, hard_decline_code: 'account_closed' });

      // Case 2: payment_method_types omitted -> falls back to payment_methods row lookup
      mockState.updates = [];
      mockState.paymentMethodRow = { method_type: 'us_bank_account' };
      const minimalPi = achBouncePI({
        status: 'requires_payment_method',
        payment_method_types: ['card', 'us_bank_account'],
        last_payment_error: { message: 'Debit not authorized', code: 'debit_not_authorized' },
      });
      await armMonthlyAutopayRetryForAsyncFailure(minimalPi, processingRow({ payment_method_id: 'pm-bank-lookup' }));
      const stamped2 = JSON.parse(db.raw.mock.calls[db.raw.mock.calls.length - 1][1][0]);
      expect(stamped2).toMatchObject({ ach_no_retry: true, hard_decline_code: 'debit_not_authorized' });
    } finally {
      isAchPaymentIntent.mockReturnValue(true);
    }
  });

  test('permanent ACH return (account_closed / debit_not_authorized / missing code) parks with ach_no_retry + Day-6 grace instead of a +2d bank retry', async () => {
    for (const code of ['account_closed', 'debit_not_authorized', null]) {
      mockState.updates = [];
      mockState.priorFailedCount = 0;
      const before = Date.now();
      const pi = achBouncePI({
        last_payment_error: {
          message: 'Bank account cannot be debited.',
          ...(code ? { code } : {}),
          payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
        },
      });
      await armMonthlyAutopayRetryForAsyncFailure(pi, processingRow({ payment_method_id: 'pm-row-1' }));

      const arms = armUpdates();
      expect(arms).toHaveLength(1);
      // Day-6 grace (~6 days - 1 hour), NOT the 2-day bank retry cadence.
      const nextRetryMs = new Date(arms[0].patch.next_retry_at).getTime();
      const fiveDays = 5 * 24 * 60 * 60 * 1000;
      const sixDays = 6 * 24 * 60 * 60 * 1000;
      expect(nextRetryMs - before).toBeGreaterThanOrEqual(fiveDays);
      expect(nextRetryMs - before).toBeLessThanOrEqual(sixDays);
      // Metadata merge stamps ach_no_retry + failing PM ids via db.raw.
      const db = require('../models/db');
      const lastRawCall = db.raw.mock.calls[db.raw.mock.calls.length - 1];
      expect(lastRawCall[0]).toContain("COALESCE(metadata, '{}'::jsonb) || ?::jsonb");
      const stamped = JSON.parse(lastRawCall[1][0]);
      expect(stamped.ach_no_retry).toBe(true);
      expect(stamped.hard_decline_code).toBe(code || 'unknown');
      expect(stamped.hard_decline_pm_id).toBe('pm-row-1');
      expect(stamped.hard_decline_stripe_pm_id).toBe('pm_bank_1');
    }
  });

  test('a never-attempted collections-hold placeholder does not count toward the ladder position', async () => {
    const hold = require('../services/collections/collection-hold');
    const spy = jest.spyOn(hold, 'excludeNeverAttemptedHoldDeferrals');
    try {
      mockState.priorFailedCount = 0;
      await armMonthlyAutopayRetryForAsyncFailure(achBouncePI(), processingRow());
      expect(spy).toHaveBeenCalledTimes(1);
      expect(armUpdates()[0].patch.retry_count).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('3 prior non-ACH attempts = ladder exhausted (mirrors the sweep\'s retry_count < 3 bound) — no re-arm', async () => {
    const { isAchPaymentIntent } = require('../services/stripe-invoice-state');
    isAchPaymentIntent.mockReturnValue(false);
    try {
      mockState.priorFailedCount = 3;
      const cardBouncePi = achBouncePI({
        last_payment_error: { message: 'declined', code: 'card_declined', payment_method: { type: 'card' } },
      });
      await armMonthlyAutopayRetryForAsyncFailure(cardBouncePi, processingRow());
      expect(armUpdates()).toHaveLength(0);
    } finally {
      isAchPaymentIntent.mockReturnValue(true);
    }
  });

  test('invoice-link lookup error fails closed: rejects for redelivery, never arms, no status flip', async () => {
    const row = processingRow();
    mockState.processingRow = row;
    mockState.paymentRow = row;
    mockState.failInvoiceLookup = true;

    await expect(handlePaymentIntentFailed(achBouncePI(), 'evt_err')).rejects.toThrow('invoice lookup failed');

    // Indeterminate lookup must never arm — the PI might be
    // invoice-linked, and that lane re-collects via reopen + dunning.
    expect(armUpdates()).toHaveLength(0);
    // The failed flip never ran either: the row is still 'processing' on
    // redelivery, so the retried event re-runs the arming from scratch.
    expect(mockState.updates.find((u) => u.table === 'payments' && u.patch.status === 'failed')).toBeUndefined();
  });

  test('legacy row without a billed_month stamp attributes by payment_date month and still arms', async () => {
    await armMonthlyAutopayRetryForAsyncFailure(
      achBouncePI(),
      processingRow({ metadata: null, payment_date: '2026-06-05' }),
    );

    const arms = armUpdates();
    expect(arms).toHaveLength(1);
    expect(logAutopay).toHaveBeenCalledWith('cust-1', 'charge_failed',
      expect.objectContaining({ details: expect.objectContaining({ billed_month: '2026-06' }) }));
  });
});

describe('a late payment_failed for an attempt the customer has replaced (sweep #9375 B4)', () => {
  const { enqueuePaymentFailureNotification } = require('../services/payment-failure-notifications');
  const lifecycleEmail = require('../services/payment-lifecycle-email');
  const microdeposits = { status: 'requires_action', next_action: { type: 'verify_with_microdeposits' } };
  const oldCardDecline = () => achBouncePI({ metadata: { waves_invoice_id: 'inv-1' }, last_payment_error: {
    message: 'declined', code: 'card_declined', payment_method: { type: 'card' },
  } });

  beforeEach(() => {
    mockState.processingRow = processingRow();
    mockState.paymentRow = mockState.processingRow;
    mockState.invoiceRow = { id: 'inv-1', status: 'processing', customer_id: 'cust-1' };
  });

  test.each([
    ['a new bank debit is in flight', { status: 'processing' }],
    ['the new attempt settled', { status: 'succeeded' }],
    ['a new bank account awaits microdeposit verification', microdeposits],
  ])('%s: the ledger, the invoice and the customer are left alone', async (_label, live) => {
    mockRetrieveIntent.mockResolvedValue(live);
    await handlePaymentIntentFailed(oldCardDecline(), 'evt_late');
    expect(mockRetrieveIntent).toHaveBeenCalledWith('pi_ach_1');
    expect([...mockState.updates, ...mockState.trxUpdates]).toEqual([]);
    expect(lifecycleEmail.sendPaymentFailed).not.toHaveBeenCalled();
    expect(enqueuePaymentFailureNotification).not.toHaveBeenCalled();
  });

  test('a debit still in flight is not armed for a second monthly collection', async () => {
    mockState.invoiceRow = null;
    mockRetrieveIntent.mockResolvedValue({ status: 'processing' });
    await handlePaymentIntentFailed(achBouncePI(), 'evt_late_monthly');
    expect(armUpdates()).toHaveLength(0);
  });

  test.each([
    ['still failed', { status: 'requires_payment_method' }],
    ['waiting on a card challenge, not on a bank', { status: 'requires_action', next_action: { type: 'use_stripe_sdk' } }],
  ])('current failure (%s): the invoice reopens and the customer is told', async (_label, live) => {
    mockRetrieveIntent.mockResolvedValue(live);
    await handlePaymentIntentFailed(oldCardDecline(), 'evt_current');
    expect(mockState.updates).toContainEqual(expect.objectContaining({ table: 'invoices', patch: expect.objectContaining({ status: 'sent', paid_at: null }) }));
    expect(lifecycleEmail.sendPaymentFailed).toHaveBeenCalledTimes(1);
  });

  test('an unreadable intent rejects before any write, so Stripe redelivers', async () => {
    mockRetrieveIntent.mockRejectedValue(new Error('stripe unavailable'));
    await expect(handlePaymentIntentFailed(oldCardDecline(), 'evt_unreadable')).rejects.toThrow('stripe unavailable');
    expect(mockState.updates).toEqual([]);
  });
});

describe('payment_failed durable notification enqueue', () => {
  const { enqueuePaymentFailureNotification } = require('../services/payment-failure-notifications');
  const { triggerNotification } = require('../services/notification-triggers');
  beforeEach(() => {
    enqueuePaymentFailureNotification.mockReset().mockResolvedValue({ enqueued: true });
  });

  test('acknowledges the event after enqueue without waiting for phone delivery', async () => {
    triggerNotification.mockImplementation(() => new Promise(() => {}));
    await handlePaymentIntentFailed(achBouncePI(), 'evt_queued');
    expect(enqueuePaymentFailureNotification).toHaveBeenCalledWith(
      achBouncePI(), 'Bank account had insufficient funds (ACH returned).', 'evt_queued');
    expect(triggerNotification).not.toHaveBeenCalled();
  });

  test('the webhook returns 500 on enqueue failure, then acknowledges successful replay', async () => {
    const router = require('../routes/stripe-webhook');
    const route = router.stack.find((layer) => layer.route?.path === '/').route;
    const handler = route.stack[route.stack.length - 1].handle;
    const { classifyExistingWebhookEvent } = require('../routes/stripe-webhook-helpers');
    classifyExistingWebhookEvent.mockImplementation((row) => row.processed ? 'duplicate' : 'reclaim');
    mockConstructEvent.mockReturnValue({ id: 'evt_http_replay', type: 'payment_intent.payment_failed',
      data: { object: achBouncePI() } });
    enqueuePaymentFailureNotification.mockRejectedValueOnce(new Error('Synthetic enqueue outage'));
    const post = async () => {
      const res = { status: jest.fn(() => res), json: jest.fn(() => res), send: jest.fn(() => res) };
      await handler({ headers: { 'stripe-signature': 'synthetic-signature' }, body: Buffer.from('{}') }, res);
      return res;
    };
    expect((await post()).status).toHaveBeenCalledWith(500);
    expect(mockState.webhookEvent.processed).toBe(false);
    expect((await post()).status).toHaveBeenCalledWith(200);
    expect(mockState.webhookEvent.processed).toBe(true);
    expect((await post()).json).toHaveBeenCalledWith({ received: true, duplicate: true });
    expect(enqueuePaymentFailureNotification).toHaveBeenCalledTimes(2);
    expect(triggerNotification).not.toHaveBeenCalled();
  });

  test('an enqueue outage does not block the independent customer failure email', async () => {
    const lifecycleEmail = require('../services/payment-lifecycle-email');
    enqueuePaymentFailureNotification.mockRejectedValueOnce(new Error('Synthetic enqueue outage'));
    const cardFailure = achBouncePI({ metadata: {}, last_payment_error: {
      message: 'declined', code: 'card_declined', payment_method: { type: 'card' },
    } });
    await expect(handlePaymentIntentFailed(cardFailure, 'evt_card')).rejects.toThrow('enqueue outage');
    expect(lifecycleEmail.sendPaymentFailed).toHaveBeenCalledWith(expect.objectContaining({
      paymentIntentId: 'pi_ach_1',
      attemptId: 'ch_1',
      customerInitiated: true,
    }));
  });

  test('the failure email is handed the failed intent and Stripe\'s event time (card label + attempt date, GATE_BILLING_EMAIL_DETAILS)', async () => {
    const lifecycleEmail = require('../services/payment-lifecycle-email');
    const cardFailure = achBouncePI({ metadata: {}, last_payment_error: {
      message: 'declined', code: 'card_declined', payment_method: { type: 'card', card: { brand: 'visa', last4: '4242' } },
    } });
    await handlePaymentIntentFailed(cardFailure, 'evt_card', 1790000000);
    expect(lifecycleEmail.sendPaymentFailed).toHaveBeenLastCalledWith(expect.objectContaining({
      paymentIntent: cardFailure,
      failedAt: new Date(1790000000 * 1000),
    }));
    await handlePaymentIntentFailed(cardFailure, 'evt_card_no_time');
    expect(lifecycleEmail.sendPaymentFailed).toHaveBeenLastCalledWith(expect.objectContaining({ failedAt: null }));
  });

  test('enqueues plain-English admin decline reason without altering customer-facing friendlyStripeError', async () => {
    const { adminStripeFailureReason } = require('../utils/stripe-admin-reason');
    const actualStripe = jest.requireActual('../services/stripe');
    const declineErr = { code: 'card_declined', decline_code: 'do_not_honor', message: 'Your card was declined.' };
    expect(adminStripeFailureReason(declineErr)).toContain('do not honor');
    expect(adminStripeFailureReason({ code: 'card_declined', decline_code: 'insufficient_funds' })).toBe('Card declined for insufficient funds.');
    expect(adminStripeFailureReason({ code: 'card_declined', decline_code: 'custom_bank_code' })).toBe('Card declined (custom bank code).');
    expect(adminStripeFailureReason({ code: 'insufficient_funds', payment_method: { type: 'us_bank_account' } }))
      .toBe('Bank account had insufficient funds (ACH returned).');
    expect(adminStripeFailureReason({ code: 'insufficient_funds' })).toBe('Payment declined for insufficient funds.');
    // Customer-facing helper stays untouched.
    expect(actualStripe.friendlyStripeError(declineErr)).toBe('Your card was declined. Please try another payment method.');

    const achPi = achBouncePI();
    await handlePaymentIntentFailed(achPi, 'evt_ach_reason');
    expect(enqueuePaymentFailureNotification).toHaveBeenCalledWith(
      achPi,
      'Bank account had insufficient funds (ACH returned).',
      'evt_ach_reason',
    );

    const cardPi = achBouncePI({ last_payment_error: declineErr });
    await handlePaymentIntentFailed(cardPi, 'evt_decline_reason');
    expect(enqueuePaymentFailureNotification).toHaveBeenCalledWith(
      cardPi,
      expect.stringContaining('do not honor'),
      'evt_decline_reason',
    );
  });
});
