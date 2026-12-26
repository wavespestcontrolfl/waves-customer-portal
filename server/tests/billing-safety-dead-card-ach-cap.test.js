/**
 * Billing-safety guard tests (owner 2026-12-18 approval, #13 + #38):
 *  1. Monthly AutoPay hard card declines stop automatic retries against the
 *     same dead card while preserving the 6-day grace period before pause, and
 *     immediately allow collection when the customer swaps cards or updates
 *     expiry in place (stripping no-retry metadata BEFORE charging).
 *  2. ACH retry ladder obeys NACHA Operating Rules: allowlisted strictly to
 *     `insufficient_funds` and capped at 2 retries (3 total attempts max),
 *     both pre-charge and on sync failure, with `retry ladder stopped` so
 *     `monthlyAttemptRecovery()` reports `ENDED`.
 *  3. Recurring per_application / per_visit / Bronze-null-mode auto-invoicing
 *     (`shouldAutoInvoiceCompletion`) safely bills performed non-callback work
 *     with `create_invoice_on_complete = false` without enabling the operator
 *     override hammer that would bill callbacks or unperformed visits (#38).
 */

let mockCustomers = [];
let mockCustomer = null;
let mockFailedPayments = [];
let mockPaymentMethods = [];
let mockPaymentUpdates = [];
let mockCustomerUpdates = [];
let mockHealthInserts = [];
let mockChargeableMethod = null;
let mockChargeableMethodError = null;
let mockDisputeHold = null;

jest.mock('../models/db', () => {
  function builder(table) {
    const b = { _id: null, _wheres: [] };
    for (const m of [
      'andWhere', 'orWhere', 'whereIn', 'whereNot', 'whereNull',
      'whereNotNull', 'whereRaw', 'whereNotExists', 'distinct', 'select',
      'orderBy', 'join', 'leftJoin', 'pluck', 'count', 'returning',
    ]) b[m] = () => b;
    b.where = (...args) => {
      if (args[0] === 'id') b._id = args[1];
      else if (args[0] && typeof args[0] === 'object') {
        if (args[0].id !== undefined) b._id = args[0].id;
        b._wheres.push(args[0]);
      }
      return b;
    };
    b.insert = (row) => {
      if (table === 'customer_health_alerts') mockHealthInserts.push(row);
      return Promise.resolve([]);
    };
    b.update = (patch) => {
      if (table === 'payments') mockPaymentUpdates.push({ id: b._id, patch });
      if (table === 'customers') mockCustomerUpdates.push({ id: b._id, patch });
      return Promise.resolve(1);
    };
    b.first = () => {
      if (table === 'customers') return Promise.resolve(mockCustomer);
      if (table === 'collections_flags') return Promise.resolve(mockDisputeHold);
      if (table === 'payment_methods') {
        const pm = b._id
          ? mockPaymentMethods.find((m) => String(m.id) === String(b._id)) || null
          : mockPaymentMethods[0] || null;
        return Promise.resolve(pm);
      }
      return Promise.resolve(null);
    };
    b.then = (resolve, reject) => {
      let rows = [];
      if (table === 'payments') rows = mockFailedPayments;
      else if (table === 'customers') rows = mockCustomers;
      else if (table === 'payment_methods') rows = mockPaymentMethods;
      return Promise.resolve(rows).then(resolve, reject);
    };
    return b;
  }
  const db = jest.fn((table) => builder(table));
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.schema = { hasTable: jest.fn(() => Promise.resolve(true)) };
  db.fn = { now: () => new Date() };
  return db;
});

jest.mock('../services/health-alert-insert', () => ({
  insertHealthAlert: (row) => require('../models/db')('customer_health_alerts').insert(row),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn() }));
jest.mock('../services/prepaid-pi-guard', () => ({ neutralizeOpenPaymentIntent: jest.fn() }));
jest.mock('../services/autopay-log', () => ({ logAutopay: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/ops-digest', () => ({
  ...jest.requireActual('../services/ops-digest'),
  deliverOpsDigest: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'n-1' })),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(() => Promise.resolve({ sent: true })),
}));
jest.mock('../services/sms-template-renderer', () => ({ renderSmsTemplate: jest.fn(() => 'msg') }));
jest.mock('../routes/admin-sms-templates', () => ({ getTemplate: jest.fn(() => Promise.resolve(null)) }));
jest.mock('../services/payment-lifecycle-email', () => ({
  sendChargeSuccess: jest.fn(),
  sendChargeFailed: jest.fn(),
  sendPaymentFailed: jest.fn(() => Promise.resolve({ ok: true })),
  sendPaymentRetryNotice: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../services/billing-retry-email-obligation', () => ({
  DESCRIPTOR_FIELD: 'billing_retry_email_notice',
  pendingDescriptor: jest.fn(({ customerId, paymentId, attemptPaymentId, retryDate, noticeKind }) => ({
    key: `${noticeKind === 'payment_failed' ? 'payment.failed' : 'payment.retry_notice'}:${attemptPaymentId || paymentId}:${new Date(retryDate).toISOString().slice(0, 10)}`,
    customer_id: customerId,
    payment_id: paymentId,
    ...(attemptPaymentId ? { attempt_payment_id: attemptPaymentId } : {}),
    ...(noticeKind ? { notice_kind: noticeKind } : {}),
    retry_date: new Date(retryDate).toISOString().slice(0, 10),
    state: 'pending_decision',
  })),
  mergePendingDescriptor: jest.fn((_db, descriptor) => ({ descriptor })),
  reconcilePendingNotices: jest.fn(() => Promise.resolve({ checked: 0, queued: 0 })),
  sendPaymentRetryNotice: jest.fn(() => Promise.resolve({ ok: true })),
  sendPaymentFailedNotice: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../services/account-membership-email', () => ({
  sendMembershipPaused: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../services/billing-helpers', () => ({ isBillingDayMatch: jest.fn(() => true) }));
jest.mock('../services/billing-delivery-channels', () => ({ billingChannelAllowed: jest.fn(() => true) }));
jest.mock('../services/autopay-eligibility', () => ({
  ...jest.requireActual('../services/autopay-eligibility'),
  getChargeableAutopayMethod: jest.fn(async () => {
    if (mockChargeableMethodError) throw mockChargeableMethodError;
    return mockChargeableMethod;
  }),
}));
jest.mock('../services/stripe', () => ({
  charge: jest.fn(),
  chargeOneTime: jest.fn(),
  chargeMonthly: jest.fn(),
}));

const StripeService = require('../services/stripe');
const AnnualPrepayRenewals = require('../services/annual-prepay-renewals');
const BillingCron = require('../services/billing-cron');
const BillingRetryEmail = require('../services/billing-retry-email-obligation');
const PaymentLifecycleEmail = require('../services/payment-lifecycle-email');
const { deliverOpsDigest } = require('../services/ops-digest');
const { logAutopay } = require('../services/autopay-log');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { monthlyAttemptRecovery, ATTEMPT_RECOVERY } = require('../services/retry-collectibility');
const {
  MAX_ACH_RETRY_RUNGS,
  classifyMonthlyAutopayCardDecline,
  classifyAchRetryPolicy,
  isSameDeadPaymentMethod,
} = require('../services/autopay-retry-policy');
const { shouldAutoInvoiceCompletion } = require('../services/complete-scheduled-service');

const CUSTOMER = {
  id: 'cust-1',
  first_name: 'Pat',
  last_name: 'Sample',
  phone: '+15550001111',
  monthly_rate: 55.3,
  waveguard_tier: 'Bronze',
  billing_mode: 'monthly_membership',
  billing_day: 1,
  autopay_enabled: true,
  autopay_payment_method_id: 'pm-card-1',
  autopay_paused_until: null,
  deleted_at: null,
};

const DEAD_CARD_PM = {
  id: 'pm-card-1',
  customer_id: 'cust-1',
  method_type: 'card',
  processor: 'stripe',
  is_default: true,
  autopay_enabled: true,
  stripe_payment_method_id: 'pm_stripe_dead_1',
  exp_month: 1,
  exp_year: 2026,
};

const BANK_PM = {
  id: 'pm-bank-1',
  customer_id: 'cust-1',
  method_type: 'us_bank_account',
  processor: 'stripe',
  is_default: true,
  autopay_enabled: true,
  stripe_payment_method_id: 'pm_stripe_bank_1',
  ach_status: 'verified',
};

function failedMonthlyRow(over = {}) {
  return {
    id: 'pay-1',
    customer_id: 'cust-1',
    payment_method_id: 'pm-card-1',
    status: 'failed',
    retry_count: 0,
    next_retry_at: '2026-12-07T14:00:00.000Z',
    superseded_by_payment_id: null,
    stripe_payment_intent_id: 'pi_orig_1',
    payment_date: '2026-12-01',
    created_at: '2026-12-01T13:00:00.000Z',
    amount: '56.90',
    base_amount_cents: 5530,
    description: 'Bronze WaveGuard Monthly — Pat Sample — FAILED',
    failure_reason: 'expired_card',
    metadata: JSON.stringify({ base_amount: 55.3, billed_month: '2026-12' }),
    ...over,
  };
}

let coveredSpy;
let pendingSpy;

beforeEach(() => {
  mockCustomers = [{ ...CUSTOMER }];
  mockCustomer = { ...CUSTOMER };
  mockFailedPayments = [];
  mockPaymentMethods = [{ ...DEAD_CARD_PM }];
  mockChargeableMethod = { ...DEAD_CARD_PM };
  mockChargeableMethodError = null;
  mockDisputeHold = null;
  mockPaymentUpdates = [];
  mockCustomerUpdates = [];
  mockHealthInserts = [];
  jest.clearAllMocks();
  StripeService.charge.mockReset();
  StripeService.chargeOneTime.mockReset();
  StripeService.chargeMonthly.mockReset();
  coveredSpy = jest.spyOn(AnnualPrepayRenewals, 'getActivelyCoveredCustomerIds').mockResolvedValue(new Set());
  pendingSpy = jest.spyOn(AnnualPrepayRenewals, 'getPaymentPendingCustomerIds').mockResolvedValue(new Set());
});

afterEach(() => {
  coveredSpy.mockRestore();
  pendingSpy.mockRestore();
});

describe('autopay-retry-policy pure rules', () => {
  test('classifies permanent Stripe card declines and network advice codes 03/21 as hard declines, excluding authentication_required and soft declines', () => {
    for (const code of ['expired_card', 'stolen_card', 'lost_card', 'fraudulent', 'pickup_card', 'invalid_account', 'do_not_try_again']) {
      expect(classifyMonthlyAutopayCardDecline({ code: 'card_declined', decline_code: code })).toEqual({
        hardDecline: true,
        code,
      });
    }
    expect(classifyMonthlyAutopayCardDecline({ advice_code: 'do_not_try_again' })).toEqual({
      hardDecline: true,
      code: 'advice:do_not_try_again',
    });
    expect(classifyMonthlyAutopayCardDecline({ network_advice_code: '03' })).toEqual({
      hardDecline: true,
      code: 'network_advice:03',
    });
    expect(classifyMonthlyAutopayCardDecline({ network_advice_code: '21' })).toEqual({
      hardDecline: true,
      code: 'network_advice:21',
    });
    // SCA and soft declines must NOT be classified as permanent hard declines.
    expect(classifyMonthlyAutopayCardDecline({ code: 'authentication_required', decline_code: 'authentication_required' }).hardDecline).toBe(false);
    for (const soft of ['insufficient_funds', 'try_again_later', 'processing_error', 'do_not_honor', null]) {
      expect(classifyMonthlyAutopayCardDecline({ code: 'card_declined', decline_code: soft }).hardDecline).toBe(false);
    }
  });

  test('detects card replacement, in-place expiry update, and bank-to-card switch', () => {
    const cardMeta = { hard_decline_no_retry: true, hard_decline_pm_id: 'pm-card-1', hard_decline_pm_exp: '01/2026' };
    expect(isSameDeadPaymentMethod(cardMeta, DEAD_CARD_PM)).toBe(true);
    expect(isSameDeadPaymentMethod(cardMeta, null)).toBe(true);
    expect(isSameDeadPaymentMethod(cardMeta, { ...DEAD_CARD_PM, id: 'pm-card-2' })).toBe(false);
    // In-place Stripe Card Updater / expiry refresh on the SAME payment_methods row
    expect(isSameDeadPaymentMethod(cardMeta, { ...DEAD_CARD_PM, exp_month: 1, exp_year: 2030 })).toBe(false);
    // Dead ACH bank replaced by a card
    const achMeta = { ach_no_retry: true, hard_decline_pm_id: 'pm-bank-1' };
    expect(isSameDeadPaymentMethod(achMeta, BANK_PM)).toBe(true);
    expect(isSameDeadPaymentMethod(achMeta, DEAD_CARD_PM)).toBe(false);
  });

  test('enforces NACHA ACH allowlist (insufficient_funds only) and 2-retry cap', () => {
    expect(classifyAchRetryPolicy({ failureCode: 'insufficient_funds', priorAttempts: 0 }).allowRetry).toBe(true);
    expect(classifyAchRetryPolicy({ failureCode: 'insufficient_funds', priorAttempts: 1 }).allowRetry).toBe(true);
    expect(classifyAchRetryPolicy({ failureCode: 'insufficient_funds', priorAttempts: 2 })).toMatchObject({
      allowRetry: false,
      reason: 'ach_retry_cap_reached',
    });
    for (const code of ['account_closed', 'no_account', 'invalid_account_number', 'debit_not_authorized', 'bank_account_restricted', null]) {
      expect(classifyAchRetryPolicy({ failureCode: code, priorAttempts: 0 })).toMatchObject({
        allowRetry: false,
        reason: 'ach_permanent_return',
      });
    }
  });
});

describe('billing-cron dead-card stop with 6-day grace (#13)', () => {
  test('initial monthly hard card decline schedules Day-6 grace (not Day-3 retry) and stamps hard_decline_no_retry atomically', async () => {
    const createdAt = new Date('2026-12-01T13:00:00.000Z');
    const declineErr = Object.assign(new Error('Your card has expired.'), {
      code: 'expired_card',
      decline_code: 'expired_card',
      paymentRecord: {
        id: 'pay-hard-1',
        status: 'failed',
        amount: 56.9,
        payment_method_id: 'pm-card-1',
        created_at: createdAt.toISOString(),
      },
    });
    StripeService.chargeMonthly.mockRejectedValue(declineErr);

    await BillingCron.processMonthlyBilling();

    const arm = mockPaymentUpdates.find((u) => u.id === 'pay-hard-1');
    expect(arm).toBeTruthy();
    expect(arm.patch.retry_count).toBe(0);
    // Day +6 minus 60m from created_at so Day-6 10 AM sweep always fires on Day 6.
    const expectedMs = createdAt.getTime() + (6 * 24 - 1) * 60 * 60 * 1000;
    expect(new Date(arm.patch.next_retry_at).getTime()).toBe(expectedMs);
    expect(arm.patch.metadata.sql).toContain("COALESCE(metadata, '{}'::jsonb) || ?::jsonb");
    const stamped = JSON.parse(arm.patch.metadata.bindings[0]);
    expect(stamped).toMatchObject({
      hard_decline_no_retry: true,
      hard_decline_code: 'expired_card',
      hard_decline_pm_id: 'pm-card-1',
      hard_decline_stripe_pm_id: 'pm_stripe_dead_1',
      hard_decline_pm_exp: '01/2026',
    });
    // Hard declines queue a durable payment_failed notice (NOT payment.retry_notice)
    // and retain blocked_methods for later rungs.
    expect(stamped.blocked_methods).toHaveLength(1);
    expect(stamped.billing_retry_email_notice).toMatchObject({
      notice_kind: 'payment_failed',
      attempt_payment_id: 'pay-hard-1',
    });
    expect(BillingRetryEmail.reconcilePendingNotices).toHaveBeenCalledWith({ paymentId: 'pay-hard-1' });
    expect(BillingRetryEmail.sendPaymentRetryNotice).not.toHaveBeenCalled();
    // Parked hard declines must NOT send retry-promising autopay_charge_failed SMS/app notices.
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(logAutopay).toHaveBeenCalledWith('cust-1', 'charge_failed', expect.objectContaining({
      details: expect.objectContaining({ hard_decline_no_retry: true, hard_decline_code: 'expired_card' }),
    }));
  });

  test('initial synchronous ACH permanent return (account_closed) parks with ach_no_retry + Day-6 grace and durable payment_failed notice', async () => {
    const createdAt = new Date('2026-12-01T13:00:00.000Z');
    mockCustomers = [{ ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' }];
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockPaymentMethods = [{ ...BANK_PM }];
    const achErr = Object.assign(new Error('Bank account closed'), {
      code: 'account_closed',
      paymentRecord: {
        id: 'pay-ach-sync-1',
        status: 'failed',
        amount: 55.3,
        payment_method_id: 'pm-bank-1',
        created_at: createdAt.toISOString(),
        metadata: { stripe_decline: { code: 'account_closed', payment_method_type: 'us_bank_account' } },
      },
    });
    StripeService.chargeMonthly.mockRejectedValue(achErr);

    await BillingCron.processMonthlyBilling();

    const arm = mockPaymentUpdates.find((u) => u.id === 'pay-ach-sync-1');
    expect(arm).toBeTruthy();
    const expectedMs = createdAt.getTime() + (6 * 24 - 1) * 60 * 60 * 1000;
    expect(new Date(arm.patch.next_retry_at).getTime()).toBe(expectedMs);
    const stamped = JSON.parse(arm.patch.metadata.bindings[0]);
    expect(stamped).toMatchObject({ ach_no_retry: true, hard_decline_code: 'account_closed', hard_decline_pm_id: 'pm-bank-1' });
    expect(stamped.billing_retry_email_notice).toMatchObject({ notice_kind: 'payment_failed', attempt_payment_id: 'pay-ach-sync-1' });
    expect(BillingRetryEmail.reconcilePendingNotices).toHaveBeenCalledWith({ paymentId: 'pay-ach-sync-1' });
  });

  test('legacy armed row with stripe_decline metadata reschedules to Day-6 grace when < 6d old and finalizes without Stripe once >= 6d old', async () => {
    // 1. Only 2 days old -> reschedules to Day +6 instead of pausing early on Day 3
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    mockFailedPayments = [failedMonthlyRow({
      retry_count: 1,
      created_at: twoDaysAgo,
      metadata: JSON.stringify({
        base_amount: 55.3,
        billed_month: '2026-12',
        stripe_decline: { code: 'card_declined', decline_code: 'stolen_card', payment_method_type: 'card' },
      }),
    })];
    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(mockCustomerUpdates).toHaveLength(0);
    const rescheduled = mockPaymentUpdates.find((u) => u.id === 'pay-1' && u.patch.next_retry_at);
    expect(rescheduled).toBeTruthy();

    // 2. Older than 6 days -> finalizes immediately without calling Stripe
    mockPaymentUpdates = [];
    mockFailedPayments = [failedMonthlyRow({
      retry_count: 1,
      created_at: '2026-11-01T13:00:00.000Z',
      metadata: JSON.stringify({
        base_amount: 55.3,
        billed_month: '2026-12',
        stripe_decline: { code: 'card_declined', decline_code: 'stolen_card', payment_method_type: 'card' },
      }),
    })];
    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(mockPaymentUpdates.some((u) => u.patch.next_retry_at === null && u.patch.failure_reason.includes('retry ladder stopped'))).toBe(true);
  });

  test('ladder_exhausted row blocks even a fallback card from running a 4th retry', async () => {
    mockChargeableMethod = { ...DEAD_CARD_PM, id: 'pm-card-fallback', exp_year: 2029 };
    mockFailedPayments = [failedMonthlyRow({
      retry_count: 2,
      metadata: JSON.stringify({
        base_amount: 55.3,
        billed_month: '2026-12',
        ach_no_retry: true,
        ladder_exhausted: true,
        hard_decline_pm_id: 'pm-bank-1',
      }),
    })];

    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(mockPaymentUpdates.some((u) => u.patch.next_retry_at === null && u.patch.failure_reason.includes('retry ladder stopped'))).toBe(true);
  });

  test('full ACH insufficient_funds sequence permits 2 retries (3 total debits) and blocks the 3rd retry (4th debit)', async () => {
    mockCustomers = [{ ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' }];
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockPaymentMethods = [{ ...BANK_PM }];
    mockChargeableMethod = { ...BANK_PM };

    // Step 1: Initial monthly ACH insufficient_funds -> arms retry #1 with ach_retry_count = 0
    StripeService.chargeMonthly.mockRejectedValue(Object.assign(new Error('NSF'), {
      code: 'insufficient_funds',
      paymentRecord: {
        id: 'pay-ach-seq-1', status: 'failed', amount: 55.3, payment_method_id: 'pm-bank-1',
        metadata: { stripe_decline: { code: 'insufficient_funds', payment_method_type: 'us_bank_account' } },
      },
    }));
    await BillingCron.processMonthlyBilling();
    const step1Meta = JSON.parse(mockPaymentUpdates.find((u) => u.id === 'pay-ach-seq-1').patch.metadata.bindings[0]);
    expect(step1Meta.ach_retry_count).toBe(0);

    // Step 2: Retry #1 fails insufficient_funds -> arms retry #2 with ach_retry_count = 1 (NOT blocked early!)
    mockPaymentUpdates = [];
    mockFailedPayments = [failedMonthlyRow({
      id: 'pay-ach-seq-1', payment_method_id: 'pm-bank-1', payment_method_type: 'us_bank_account', retry_count: 0,
      metadata: JSON.stringify({ base_amount: 55.3, billed_month: '2026-12', ach_retry_count: 0 }),
    })];
    StripeService.charge.mockRejectedValue(Object.assign(new Error('NSF retry 1'), {
      code: 'insufficient_funds',
      paymentRecord: {
        id: 'pay-ach-seq-r1', status: 'failed', amount: 55.3, payment_method_id: 'pm-bank-1',
        metadata: { stripe_decline: { code: 'insufficient_funds', payment_method_type: 'us_bank_account' } },
      },
    }));
    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).toHaveBeenCalledTimes(1);
    const step2Arm = mockPaymentUpdates.find((u) => u.id === 'pay-ach-seq-1' && u.patch.next_retry_at);
    expect(step2Arm).toBeTruthy();
    expect(JSON.parse(step2Arm.patch.metadata.bindings[0]).ach_retry_count).toBe(1);

    // Step 3: Retry #2 IS ALLOWED (2nd retry / 3rd total debit!) and if it fails, finalizes immediately (0 3rd retry!)
    mockPaymentUpdates = [];
    StripeService.charge.mockClear();
    mockFailedPayments = [failedMonthlyRow({
      id: 'pay-ach-seq-1', payment_method_id: 'pm-bank-1', payment_method_type: 'us_bank_account', retry_count: 1,
      metadata: JSON.stringify({ base_amount: 55.3, billed_month: '2026-12', ach_retry_count: 1 }),
    })];
    StripeService.charge.mockRejectedValue(Object.assign(new Error('NSF retry 2'), {
      code: 'insufficient_funds',
      paymentRecord: { id: 'pay-ach-seq-r2', status: 'failed', amount: 55.3, payment_method_id: 'pm-bank-1' },
    }));
    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).toHaveBeenCalledTimes(1);
    const step3Final = mockPaymentUpdates.find((u) => u.id === 'pay-ach-seq-1' && u.patch.next_retry_at === null);
    expect(step3Final).toBeTruthy();
    expect(step3Final.patch.failure_reason).toContain('retry ladder stopped');
  });

  test('replacing a hard-declined card with an async processing ACH passes blocked_methods atomically into StripeService.charge initialPaymentMetadata', async () => {
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockChargeableMethod = { ...BANK_PM };
    mockFailedPayments = [failedMonthlyRow({
      id: 'pay-card-dead',
      metadata: JSON.stringify({
        base_amount: 55.3,
        billed_month: '2026-12',
        hard_decline_no_retry: true,
        hard_decline_code: 'expired_card',
        hard_decline_pm_id: 'pm-card-1',
        blocked_methods: [{ kind: 'card', code: 'expired_card', pm_id: 'pm-card-1', stripe_pm_id: 'pm_stripe_dead_1', pm_exp: '01/2026' }],
      }),
    })];
    StripeService.charge.mockImplementation(async (_cid, _amt, _desc, _meta, _key, opts) => {
      expect(opts?.initialPaymentMetadata?.blocked_methods).toEqual([
        expect.objectContaining({ kind: 'card', pm_id: 'pm-card-1' }),
      ]);
      return { id: 'pay-ach-proc-2', status: 'processing', amount: '55.30' };
    });

    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).toHaveBeenCalledTimes(1);
  });

  test('2 prior card failures followed by switching to ACH still allows an ACH debit (card failures do not consume ACH retry allowance)', async () => {
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockPaymentMethods = [{ ...BANK_PM }];
    mockChargeableMethod = { ...BANK_PM };
    mockFailedPayments = [failedMonthlyRow({
      payment_method_id: 'pm-card-1',
      payment_method_type: 'card',
      retry_count: 2,
      metadata: JSON.stringify({ base_amount: 55.3, billed_month: '2026-12', ach_retry_count: 0 }),
    })];
    StripeService.charge.mockResolvedValue({ id: 'pay-ach-ok', status: 'processing', amount: '55.30' });

    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).toHaveBeenCalledTimes(1);
  });

  test('long collection-hold deferral placeholder anchors Day-6 grace to the first real hard decline, not the old placeholder created_at', async () => {
    const now = Date.now();
    const twentyDaysAgo = new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString();
    const attemptNow = new Date(now).toISOString();
    mockFailedPayments = [failedMonthlyRow({
      retry_count: 0,
      stripe_payment_intent_id: null,
      created_at: twentyDaysAgo,
      metadata: JSON.stringify({ base_amount: 55.3, billed_month: '2026-12', deferred_reason: 'collection_hold' }),
    })];
    StripeService.charge.mockRejectedValue(Object.assign(new Error('Card expired'), {
      code: 'expired_card',
      decline_code: 'expired_card',
      paymentRecord: { id: 'pay-real-attempt-1', status: 'failed', amount: 56.9, payment_method_id: 'pm-card-1', created_at: attemptNow },
    }));

    await BillingCron.processPaymentRetries();

    // Must park for 6 days from the fresh attempt — NOT pause service immediately!
    expect(mockCustomerUpdates).toHaveLength(0);
    const arm = mockPaymentUpdates.find((u) => u.id === 'pay-1' && u.patch.next_retry_at);
    expect(arm).toBeTruthy();
    expect(new Date(arm.patch.next_retry_at).getTime() - now).toBeGreaterThan(5 * 24 * 60 * 60 * 1000);
    // Durable payment.failed descriptor references the fresh attempt's id (pay-real-attempt-1), not old pay-1.
    const stamped = JSON.parse(arm.patch.metadata.bindings[0]);
    expect(stamped.billing_retry_email_notice).toMatchObject({
      notice_kind: 'payment_failed',
      attempt_payment_id: 'pay-real-attempt-1',
    });
  });

  test('active collections dispute hold blocks Day-6 hard-decline finalization and preserves parked metadata on card swap', async () => {
    mockDisputeHold = { id: 'hold-1' };
    const parkedMeta = JSON.stringify({
      base_amount: 55.3,
      billed_month: '2026-12',
      hard_decline_no_retry: true,
      hard_decline_code: 'expired_card',
      hard_decline_pm_id: 'pm-card-1',
      hard_decline_pm_exp: '01/2026',
    });
    mockFailedPayments = [failedMonthlyRow({ metadata: parkedMeta })];
    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(mockPaymentUpdates).toHaveLength(0);
    expect(mockCustomerUpdates).toHaveLength(0);

    mockChargeableMethod = { ...DEAD_CARD_PM, id: 'pm-card-2', exp_year: 2029 };
    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(mockPaymentUpdates).toHaveLength(0);
  });

  test('payment-method lookup failure defers without charging or consuming a retry (fail-closed ACH cap)', async () => {
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockChargeableMethodError = new Error('db connection dropped');
    mockFailedPayments = [failedMonthlyRow({ payment_method_id: 'pm-bank-1', payment_method_type: 'us_bank_account', retry_count: MAX_ACH_RETRY_RUNGS })];

    // The run then says that a payment was not tried, so a lasting fault reaches the failing-jobs alert.
    await expect(BillingCron.processPaymentRetries()).rejects.toThrow('not tried because of an error: 1');

    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(mockPaymentUpdates).toHaveLength(0);
    expect(mockCustomerUpdates).toHaveLength(0);
  });

  test('replayPaymentRetryNotice blocks ordinary retry_notice on parked rows and dispatches payment.failed for notice_kind=payment_failed', async () => {
    const actualObligation = jest.requireActual('../services/billing-retry-email-obligation');
    const fakeDb = jest.fn(() => ({
      where: () => ({
        first: async () => ({
          id: 'pay-parked-1',
          customer_id: 'cust-1',
          status: 'failed',
          superseded_by_payment_id: null,
          retry_count: 0,
          next_retry_at: '2026-12-07T14:00:00.000Z',
          metadata: { hard_decline_no_retry: true },
        }),
      }),
    }));
    const blocked = await actualObligation.replayPaymentRetryNotice(
      { customer_id: 'cust-1', payment_id: 'pay-parked-1', retry_date: '2026-12-07' },
      fakeDb,
    );
    expect(blocked).toMatchObject({ sent: false, blocked: true, code: 'PAYMENT_RETRY_PARKED_NO_RETRY' });
  });

  test('Day-6 sweep on unchanged dead card makes ZERO Stripe charge calls, pauses service, alerts owner, and marks retry ladder stopped (ENDED)', async () => {
    mockFailedPayments = [failedMonthlyRow({
      retry_count: 0,
      metadata: JSON.stringify({
        base_amount: 55.3,
        billed_month: '2026-12',
        hard_decline_no_retry: true,
        hard_decline_code: 'expired_card',
        hard_decline_pm_id: 'pm-card-1',
        hard_decline_pm_exp: '01/2026',
      }),
    })];

    await BillingCron.processPaymentRetries();

    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(StripeService.chargeOneTime).not.toHaveBeenCalled();
    const finalize = mockPaymentUpdates.find((u) => u.id === 'pay-1' && u.patch.next_retry_at === null);
    expect(finalize).toBeTruthy();
    expect(finalize.patch.retry_count).toBe(0);
    expect(finalize.patch.failure_reason).toContain('retry ladder stopped');
    // Verify monthlyAttemptRecovery treats the finalized row as ENDED (never re-charged by catch-up).
    expect(monthlyAttemptRecovery({
      status: 'failed',
      superseded_by_payment_id: null,
      next_retry_at: null,
      retry_count: finalize.patch.retry_count,
      failure_reason: finalize.patch.failure_reason,
      metadata: {},
    })).toBe(ATTEMPT_RECOVERY.ENDED);
    expect(mockCustomerUpdates).toContainEqual(expect.objectContaining({
      id: 'cust-1',
      patch: expect.objectContaining({ service_pause_reason: 'autopay_final_failure' }),
    }));
    expect(deliverOpsDigest).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ ownerAlert: 'autopay-exhausted' }),
    }));
    expect(mockHealthInserts).toHaveLength(1);
  });

  test('Day-6 sweep when customer replaced card OR updated expiry passes assertSelectedMethod (closing TOCTOU) without erasing blocked_methods before charging', async () => {
    const updatedCard = { ...DEAD_CARD_PM, exp_month: 8, exp_year: 2029 };
    mockChargeableMethod = updatedCard;
    mockFailedPayments = [failedMonthlyRow({
      metadata: JSON.stringify({
        base_amount: 55.3,
        billed_month: '2026-12',
        hard_decline_no_retry: true,
        hard_decline_code: 'expired_card',
        hard_decline_pm_id: 'pm-card-1',
        hard_decline_pm_exp: '01/2026',
      }),
    })];
    StripeService.charge.mockImplementation(async (_cid, _amt, _desc, _meta, _key, opts) => {
      // TOCTOU protection: StripeService.charge gets assertSelectedMethod and must still reject DEAD_CARD_PM.
      expect(typeof opts?.assertSelectedMethod).toBe('function');
      expect(() => opts.assertSelectedMethod(DEAD_CARD_PM)).toThrow(/Permanent card decline/);
      expect(() => opts.assertSelectedMethod(updatedCard)).not.toThrow();
      return { id: 'pay-collected-2', status: 'paid', amount: '56.90' };
    });

    await BillingCron.processPaymentRetries();

    expect(StripeService.charge).toHaveBeenCalledTimes(1);
    expect(mockCustomerUpdates).toHaveLength(0);
  });
});

describe('billing-cron ACH 2-retry cap and permanent return guards (#13)', () => {
  test('in-flight ACH row at ach_retry_count === 2 stops before Stripe with ZERO bank debit and marks ENDED', async () => {
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockPaymentMethods = [{ ...BANK_PM }];
    mockChargeableMethod = { ...BANK_PM };
    mockFailedPayments = [failedMonthlyRow({
      payment_method_id: 'pm-bank-1',
      payment_method_type: 'us_bank_account',
      retry_count: MAX_ACH_RETRY_RUNGS,
      metadata: JSON.stringify({ base_amount: 55.3, billed_month: '2026-12', ach_retry_count: MAX_ACH_RETRY_RUNGS }),
    })];

    await BillingCron.processPaymentRetries();

    expect(StripeService.charge).not.toHaveBeenCalled();
    const finalize = mockPaymentUpdates.find((u) => u.id === 'pay-1' && u.patch.next_retry_at === null);
    expect(finalize).toBeTruthy();
    expect(finalize.patch.retry_count).toBe(2);
    expect(finalize.patch.failure_reason).toContain('retry ladder stopped');
    expect(mockHealthInserts[0].title).toContain('retry limit');
    expect(monthlyAttemptRecovery({
      status: 'failed',
      superseded_by_payment_id: null,
      next_retry_at: null,
      retry_count: finalize.patch.retry_count,
      failure_reason: finalize.patch.failure_reason,
      metadata: {},
    })).toBe(ATTEMPT_RECOVERY.ENDED);
  });

  test('ach_no_retry permanent return stops with rejected-bank alert (not retry-limit); switching to card collects cleanly', async () => {
    // 1. Same bank still on file -> stops with 0 Stripe calls and permanent-rejection alert copy
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockChargeableMethod = { ...BANK_PM };
    const parkedAchRow = failedMonthlyRow({
      payment_method_id: 'pm-bank-1',
      payment_method_type: 'us_bank_account',
      retry_count: 0,
      metadata: JSON.stringify({
        base_amount: 55.3,
        billed_month: '2026-12',
        ach_no_retry: true,
        hard_decline_code: 'account_closed',
        hard_decline_pm_id: 'pm-bank-1',
      }),
    });
    mockFailedPayments = [parkedAchRow];

    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).not.toHaveBeenCalled();
    expect(mockPaymentUpdates.some((u) => u.patch.next_retry_at === null && u.patch.failure_reason.includes('retry ladder stopped'))).toBe(true);
    expect(mockHealthInserts[0].title).toContain('rejected bank account');

    // 2. Customer switches to a card -> collects on the card (passing assertSelectedMethod that still blocks BANK_PM)
    mockPaymentUpdates = [];
    mockCustomerUpdates = [];
    mockHealthInserts = [];
    const newCard = { ...DEAD_CARD_PM, id: 'pm-card-new', exp_year: 2029 };
    mockChargeableMethod = newCard;
    mockFailedPayments = [parkedAchRow];
    StripeService.charge.mockImplementation(async (_cid, _amt, _desc, _meta, _key, opts) => {
      expect(() => opts.assertSelectedMethod(BANK_PM)).toThrow(/Permanent ACH return/);
      expect(() => opts.assertSelectedMethod(newCard)).not.toThrow();
      return { id: 'pay-card-ok', status: 'paid', amount: '56.90' };
    });

    await BillingCron.processPaymentRetries();
    expect(StripeService.charge).toHaveBeenCalledTimes(1);
  });

  test('synchronous ACH failure on retry #2 (priorAchRetries + 1 === 2) finalizes immediately instead of arming a 3rd retry', async () => {
    mockCustomer = { ...CUSTOMER, autopay_payment_method_id: 'pm-bank-1' };
    mockPaymentMethods = [{ ...BANK_PM }];
    mockChargeableMethod = { ...BANK_PM };
    mockFailedPayments = [failedMonthlyRow({
      payment_method_id: 'pm-bank-1',
      payment_method_type: 'us_bank_account',
      retry_count: 1,
      metadata: JSON.stringify({ base_amount: 55.3, billed_month: '2026-12', ach_retry_count: 1 }),
    })];
    StripeService.charge.mockRejectedValue(Object.assign(new Error('Bank debit failed'), {
      paymentRecord: { id: 'pay-attempt-2', status: 'failed', amount: 55.3, payment_method_id: 'pm-bank-1' },
    }));

    await BillingCron.processPaymentRetries();

    const finalize = mockPaymentUpdates.find((u) => u.id === 'pay-1' && u.patch.next_retry_at === null);
    expect(finalize).toBeTruthy();
    expect(finalize.patch.retry_count).toBe(2);
    expect(finalize.patch.failure_reason).toContain('retry ladder stopped');
  });
});

describe('#38 recurring auto-invoice safety contract (shouldAutoInvoiceCompletion)', () => {
  const base = {
    invoiceAmount: 85,
    createInvoiceOnComplete: false,
    hasVisitPrice: true,
    serviceType: 'Quarterly Pest Control',
    isCallback: false,
    visitPerformed: true,
    perApplicationBilling: false,
    explicitPerVisitLane: false,
    annualPrepayBilling: false,
    typedOneTimeBilling: false,
    waveguardTier: null,
    explicitMembership: false,
    autoInvoicePricedVisits: false,
  };

  test('per_application and explicit per_visit auto-invoice performed work with create_invoice_on_complete=false while blocking callbacks and unperformed visits', () => {
    expect(shouldAutoInvoiceCompletion({ ...base, perApplicationBilling: true })).toBe(true);
    expect(shouldAutoInvoiceCompletion({ ...base, explicitPerVisitLane: true })).toBe(true);
    // Safety guards that create_invoice_on_complete=true would bypass:
    expect(shouldAutoInvoiceCompletion({ ...base, perApplicationBilling: true, isCallback: true })).toBe(false);
    expect(shouldAutoInvoiceCompletion({ ...base, perApplicationBilling: true, visitPerformed: false })).toBe(false);
    expect(shouldAutoInvoiceCompletion({ ...base, perApplicationBilling: true, serviceType: 'Pest Control Re-Service' })).toBe(false);
    expect(shouldAutoInvoiceCompletion({ ...base, explicitPerVisitLane: true, isCallback: true })).toBe(false);
    expect(shouldAutoInvoiceCompletion({ ...base, explicitPerVisitLane: true, visitPerformed: false })).toBe(false);
    // Proves why #38 must NOT stamp create_invoice_on_complete=true on recurring visits:
    expect(shouldAutoInvoiceCompletion({ ...base, perApplicationBilling: true, createInvoiceOnComplete: true, isCallback: true })).toBe(true);
    expect(shouldAutoInvoiceCompletion({ ...base, perApplicationBilling: true, createInvoiceOnComplete: true, visitPerformed: false })).toBe(true);
  });

  test('Bronze null-mode recurring visits auto-invoice safely with create_invoice_on_complete=false', () => {
    expect(shouldAutoInvoiceCompletion({ ...base, waveguardTier: 'Bronze' })).toBe(true);
  });
});
