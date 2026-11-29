'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockCustomerOnAutopay = jest.fn(async () => true);
const mockGetChargeableMethod = jest.fn(async () => ({ id: 'pm-1', method_type: 'card' }));
jest.mock('../services/autopay-eligibility', () => ({
  customerOnAutopay: (...args) => mockCustomerOnAutopay(...args),
  getChargeableAutopayMethod: (...args) => mockGetChargeableMethod(...args),
  isBankMethodType: (t) => ['ach', 'us_bank_account', 'bank', 'bank_account'].includes(String(t || '').toLowerCase()),
}));

const mockBillByInvoice = jest.fn(async () => false);
jest.mock('../services/bill-by-invoice', () => ({
  billByInvoiceInvoice: (...args) => mockBillByInvoice(...args),
}));

const mockMsgHold = jest.fn(async () => ({ held: false }));
jest.mock('../services/collections/collection-hold', () => ({
  messagingHeldByCollectionHold: (...args) => mockMsgHold(...args),
}));

const mockResolvePayer = jest.fn(async () => ({ payerId: null }));
jest.mock('../services/payer', () => ({
  resolveForInvoice: (...args) => mockResolvePayer(...args),
}));

const mockInvoiceRecipientFor = jest.fn(() => ({ recipient: { email: 'homeowner@example.com' } }));
jest.mock('../services/invoice-email', () => ({
  invoiceRecipientFor: (...args) => mockInvoiceRecipientFor(...args),
}));

const mockAssertReconciliationPending = jest.fn(async () => {});
jest.mock('../services/stripe', () => ({
  assertNoInvoiceChargeReconciliationPending: (...args) => mockAssertReconciliationPending(...args),
}));

const {
  SMART_RETRY_OFFSETS_DAYS,
  AUDIT_ACTION_RUNG,
  AUDIT_ACTION_PAY_LINK,
  failedCardSmartRetryConfigFromEnv,
  classifyFailedCardDecline,
  evaluateFailedInvoiceRetryState,
  supersedePaidInvoiceFailedCardAttempts,
  reconcilePaidInvoiceFailedCardAttempts,
  buildPayLinkOwnerVerifier,
  processFailedCardSmartRetryBatch,
} = require('../services/invoice-card-smart-retry');
const { failedCardSmartRetryLive } = require('../config/feature-gates');

function makeInvoice(overrides = {}) {
  return {
    id: 'inv-100',
    invoice_number: 'WPC-2026-1001',
    customer_id: 'cust-100',
    scheduled_service_id: 'svc-100',
    service_record_id: null,
    annual_prepay_term_id: null,
    status: 'sent',
    total: '125.00',
    credit_applied: '0.00',
    amount_paid: '0.00',
    paid_at: null,
    archived_at: null,
    payer_id: null,
    payer_statement_id: null,
    updated_at: '2026-12-01T10:00:00Z',
    line_items: [{ description: 'Quarterly Pest Control', amount: 125 }],
    ...overrides,
  };
}

function makeFailedRow(overrides = {}) {
  return {
    id: 'pay-fail-1',
    customer_id: 'cust-100',
    payment_method_id: 'pm-1',
    amount: '128.63',
    base_amount_cents: 12500,
    created_at: '2026-12-01T15:00:00Z',
    metadata: {
      invoice_id: 'inv-100',
      source: 'card_on_file_failed_attempt',
      ambiguous_outcome: false,
      payment_method_type: 'card',
      base_amount_cents: 12500,
      decline_code: 'insufficient_funds',
    },
    ...overrides,
  };
}

describe('Wave 2B invoice failed-card smart retry + free email pay-link (dark switch)', () => {
  const savedEnv = {};
  const ENV_KEYS = [
    'GATE_FAILED_CARD_SMART_RETRY',
    'FAILED_CARD_SMART_RETRY_CREATED_AFTER',
    'FAILED_CARD_SMART_RETRY_LIMIT',
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockCustomerOnAutopay.mockResolvedValue(true);
    mockGetChargeableMethod.mockResolvedValue({ id: 'pm-1', method_type: 'card' });
    mockBillByInvoice.mockResolvedValue(false);
    mockMsgHold.mockResolvedValue({ held: false });
    mockResolvePayer.mockResolvedValue({ payerId: null });
    mockInvoiceRecipientFor.mockReturnValue({ recipient: { email: 'homeowner@example.com' } });
    mockAssertReconciliationPending.mockResolvedValue(undefined);
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test('gate is strictly dark by default and config requires strict ISO-with-zone cutoff', () => {
    expect(failedCardSmartRetryLive()).toBe(false);
    process.env.GATE_FAILED_CARD_SMART_RETRY = '1';
    expect(failedCardSmartRetryLive()).toBe(false);
    process.env.GATE_FAILED_CARD_SMART_RETRY = 'true';
    expect(failedCardSmartRetryLive()).toBe(true);

    expect(failedCardSmartRetryConfigFromEnv({}).createdAfter).toBeNull();
    expect(failedCardSmartRetryConfigFromEnv({ FAILED_CARD_SMART_RETRY_CREATED_AFTER: '2026-12-01' }).createdAfter).toBeNull();
    const cfg = failedCardSmartRetryConfigFromEnv({
      FAILED_CARD_SMART_RETRY_CREATED_AFTER: '2026-12-01T00:00:00-05:00',
      FAILED_CARD_SMART_RETRY_LIMIT: '25',
    });
    expect(cfg.createdAfter.toISOString()).toBe('2026-12-01T05:00:00.000Z');
    expect(cfg.limit).toBe(25);
  });

  test('classifyFailedCardDecline separates soft, hard, and parks SCA authentication_required as unknown', () => {
    for (const code of ['insufficient_funds', 'generic_decline', 'try_again_later', 'processing_error', 'do_not_honor']) {
      expect(classifyFailedCardDecline(code)).toBe('soft');
    }
    for (const code of ['expired_card', 'lost_card', 'stolen_card', 'fraudulent', 'incorrect_cvc']) {
      expect(classifyFailedCardDecline(code)).toBe('hard');
    }
    expect(classifyFailedCardDecline('authentication_required')).toBe('unknown');
    expect(classifyFailedCardDecline(null)).toBe('unknown');
    expect(classifyFailedCardDecline('')).toBe('unknown');
    expect(classifyFailedCardDecline('resource_missing')).toBe('unknown');
  });

  test('evaluateFailedInvoiceRetryState enforces Day +2/+5/+9 schedule, independent base+total caps, episode-wide SCA park, and fallback dedupe', () => {
    const cutoff = new Date('2026-12-01T12:00:00Z');
    const invoice = makeInvoice();
    const firstFail = makeFailedRow({ created_at: '2026-12-01T15:00:00Z', amount: '128.63', base_amount_cents: 12500 });

    // Before Day +2 ET (Day +1 ET) → not due yet
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail],
      createdAfter: cutoff,
      now: new Date('2026-12-02T20:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'not_due_yet' });

    // Afternoon decline on Dec 1 (4 PM ET) IS due on Dec 3 10:25 AM ET (Day +2 ET, > 20h min gap)
    const afternoonFail = makeFailedRow({ created_at: '2026-12-01T21:00:00Z', amount: '128.63', base_amount_cents: 12500 });
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [afternoonFail],
      hasDeliveredFallbackEmail: true,
      createdAfter: cutoff,
      now: new Date('2026-12-03T15:25:00Z'),
    })).toEqual({
      action: 'retry_charge',
      rung: 1,
      declineCode: 'insufficient_funds',
      dueCents: 12500,
      originalBaseCents: 12500,
      originalAttemptTotalCents: 12863,
    });

    // Missing base_amount_cents on original attempt → fail closed
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [makeFailedRow({ base_amount_cents: null, metadata: { invoice_id: 'inv-100', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', decline_code: 'insufficient_funds' } })],
      createdAfter: cutoff,
      now: new Date('2026-12-04T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'missing_original_base_amount' });

    // Non-card (ACH/bank) original attempt → excluded from card recovery
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [makeFailedRow({ metadata: { invoice_id: 'inv-100', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'us_bank_account', base_amount_cents: 12500, decline_code: 'insufficient_funds' } })],
      createdAfter: cutoff,
      now: new Date('2026-12-04T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'non_card_payment_attempt' });

    // Durable chargeAttempts SCA attempt without a failed payment row still parks the whole episode
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail],
      chargeAttempts: [{ id: 'att-sca-orphan', decline_code: 'authentication_required' }],
      createdAfter: cutoff,
      now: new Date('2026-12-04T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'sca_intent_present' });

    // Older authentication_required attempt followed by a soft/hard decline still parks the whole episode
    const scaFirst = makeFailedRow({
      id: 'pay-sca',
      created_at: '2026-12-01T15:00:00Z',
      metadata: { invoice_id: 'inv-100', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', decline_code: 'authentication_required' },
    });
    const laterHard = makeFailedRow({
      id: 'pay-hard',
      created_at: '2026-12-02T15:00:00Z',
      metadata: { invoice_id: 'inv-100', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', decline_code: 'expired_card' },
    });
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [scaFirst, laterHard],
      createdAfter: cutoff,
      now: new Date('2026-12-04T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'sca_intent_present' });

    // Crash after 3 failed retries before audit insert → still recognized as retries_exhausted via failedRows.length
    expect(SMART_RETRY_OFFSETS_DAYS).toEqual([2, 5, 9]);
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [
        firstFail,
        makeFailedRow({ id: 'pay-fail-2', created_at: '2026-12-03T15:05:00Z' }),
        makeFailedRow({ id: 'pay-fail-3', created_at: '2026-12-06T15:05:00Z' }),
        makeFailedRow({ id: 'pay-fail-4', created_at: '2026-12-10T15:05:00Z' }),
      ],
      auditRows: [],
      createdAfter: cutoff,
      now: new Date('2026-12-11T15:00:00Z'),
    })).toMatchObject({ action: 'send_pay_link', reason: 'retries_exhausted', retriesDone: 3 });

    // Hard decline (via charge_attempts fallback) → immediate email pay-link, deduped if already delivered since latestAt
    const hardFail = makeFailedRow({
      metadata: {
        invoice_id: 'inv-100',
        source: 'card_on_file_failed_attempt',
        ambiguous_outcome: false,
        payment_method_type: 'card',
        saved_card_attempt_id: 'att-hard',
      },
    });
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [hardFail],
      chargeAttemptsById: new Map([['att-hard', { decline_code: 'expired_card' }]]),
      createdAfter: cutoff,
      now: new Date('2026-12-01T16:00:00Z'),
    })).toMatchObject({ action: 'send_pay_link', reason: 'hard_decline', declineCode: 'expired_card' });

    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [hardFail],
      hasDeliveredFallbackEmail: true,
      chargeAttemptsById: new Map([['att-hard', { decline_code: 'expired_card' }]]),
      createdAfter: cutoff,
      now: new Date('2026-12-02T16:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'pay_link_already_sent' });

    // Annual prepay / ambiguous / unresolved fence / pre-cutoff → skip
    expect(evaluateFailedInvoiceRetryState({
      invoice: makeInvoice({ annual_prepay_term_id: 'term-1' }),
      failedRows: [firstFail],
      createdAfter: cutoff,
      now: new Date('2026-12-05T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'invoice_not_collectible' });

    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail],
      hasUnresolvedFence: true,
      createdAfter: cutoff,
      now: new Date('2026-12-05T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'unresolved_stripe_fence' });

    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [makeFailedRow({ created_at: '2026-12-01T11:00:00Z' })],
      createdAfter: cutoff,
      now: new Date('2026-12-05T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'predates_cutoff' });
  });

  test('supersedePaidInvoiceFailedCardAttempts and reconcilePaidInvoiceFailedCardAttempts clear settled ghost rows only', async () => {
    const updates = [];
    const mockDb = Object.assign(
      jest.fn((table) => {
        const chain = {
          join: jest.fn(() => chain),
          where: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          whereRaw: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          first: jest.fn(async () => ({ id: 'pay-paid-99' })),
          select: jest.fn(async () => [
            { failed_payment_id: 'pay-fail-1', invoice_id: 'inv-paid-1', customer_id: 'cust-1' },
            { failed_payment_id: 'pay-fail-2', invoice_id: 'inv-paid-1', customer_id: 'cust-1' },
          ]),
          update: jest.fn(async (patch) => { updates.push({ table, patch }); return 1; }),
        };
        return chain;
      }),
      { raw: jest.fn((s) => s) },
    );

    const directCount = await supersedePaidInvoiceFailedCardAttempts({
      database: mockDb, invoiceId: 'inv-paid-1', customerId: 'cust-1', paidPaymentId: 'pay-paid-99',
    });
    expect(directCount).toBe(1);

    const recon = await reconcilePaidInvoiceFailedCardAttempts(mockDb);
    expect(recon).toEqual({ scanned: 2, superseded: 2 });
    expect(updates.every((u) => u.patch.superseded_by_payment_id === 'pay-paid-99')).toBe(true);
  });

  test('processFailedCardSmartRetryBatch enforces original base+total caps, skips Net-terms & service-record-only invoices, and emails pay-links', async () => {
    const auditsInserted = [];
    const invoiceCommercial = makeInvoice({ id: 'inv-net', customer_id: 'cust-net', scheduled_service_id: 'svc-net' });
    const invoiceSrOnly = makeInvoice({ id: 'inv-sr-only', customer_id: 'cust-sr', scheduled_service_id: null, service_record_id: 'sr-only' });
    const invoiceSoft = makeInvoice({ id: 'inv-soft', customer_id: 'cust-soft', scheduled_service_id: 'svc-soft', total: '150.00' });
    const invoiceHard = makeInvoice({ id: 'inv-hard', customer_id: 'cust-hard', scheduled_service_id: null });
    const invoiceNetHard = makeInvoice({ id: 'inv-net-hard', customer_id: 'cust-net2', scheduled_service_id: 'svc-net2' });
    const invoiceHold = makeInvoice({ id: 'inv-hold', customer_id: 'cust-hold', scheduled_service_id: null });

    mockBillByInvoice.mockImplementation(async (_, inv) => ['inv-net', 'inv-net-hard'].includes(inv?.id));

    const invoicesById = {
      'inv-net': invoiceCommercial,
      'inv-sr-only': invoiceSrOnly,
      'inv-soft': invoiceSoft,
      'inv-hard': invoiceHard,
      'inv-net-hard': invoiceNetHard,
      'inv-hold': invoiceHold,
    };
    const failedByInv = {
      'inv-net': [makeFailedRow({ metadata: { invoice_id: 'inv-net', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', base_amount_cents: 12500, decline_code: 'insufficient_funds' } })],
      'inv-sr-only': [makeFailedRow({ metadata: { invoice_id: 'inv-sr-only', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', base_amount_cents: 12500, decline_code: 'insufficient_funds' } })],
      'inv-soft': [makeFailedRow({ amount: '102.90', base_amount_cents: 10000, metadata: { invoice_id: 'inv-soft', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', base_amount_cents: 10000, decline_code: 'insufficient_funds' } })],
      'inv-hard': [makeFailedRow({ metadata: { invoice_id: 'inv-hard', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', decline_code: 'expired_card' } })],
      'inv-net-hard': [makeFailedRow({ metadata: { invoice_id: 'inv-net-hard', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', decline_code: 'expired_card' } })],
      'inv-hold': [makeFailedRow({ metadata: { invoice_id: 'inv-hold', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card', decline_code: 'lost_card' } })],
    };

    const mockDb = Object.assign(
      jest.fn((table) => {
        let invoiceFilter = null;
        const chain = {
          join: jest.fn(() => chain),
          where: jest.fn((a) => {
            if (typeof a === 'function') { a.call(chain, chain); return chain; }
            if (a && typeof a === 'object') {
              if (a.id) invoiceFilter = a.id;
              if (a.invoice_id) invoiceFilter = a.invoice_id;
              if (a.resource_id) invoiceFilter = a.resource_id;
              if (a.prepay_invoice_id) invoiceFilter = a.prepay_invoice_id;
            }
            return chain;
          }),
          whereIn: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          orWhereColumn: jest.fn(() => chain),
          whereRaw: jest.fn((sql, bindings) => {
            if (String(sql || '').includes('invoice_id') && Array.isArray(bindings) && bindings[0]) {
              invoiceFilter = bindings[0];
            }
            return chain;
          }),
          whereNotExists: jest.fn((fn) => { if (typeof fn === 'function') fn.call(chain, chain); return chain; }),
          from: jest.fn(() => chain),
          groupBy: jest.fn(() => chain),
          havingRaw: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          orderByRaw: jest.fn(() => chain),
          limit: jest.fn(() => chain),
          insert: jest.fn(async (row) => { auditsInserted.push(row); return [row]; }),
          first: jest.fn(async () => {
            if (table === 'invoices') return invoicesById[invoiceFilter] || null;
            if (table === 'customers') return { id: 'cust-1', email: 'homeowner@example.com', autopay_enabled: true };
            return null;
          }),
          select: jest.fn((arg) => {
            if (arg === '1') return chain;
            if (table === 'payments as fp') return Promise.resolve([]);
            if (table === 'payments as p') {
              return Promise.resolve([
                { invoice_id: 'inv-net', first_failed_at_exact: '2026-12-01T15:00:00Z' },
                { invoice_id: 'inv-sr-only', first_failed_at_exact: '2026-12-01T15:00:30Z' },
                { invoice_id: 'inv-soft', first_failed_at_exact: '2026-12-01T15:01:00Z' },
                { invoice_id: 'inv-hard', first_failed_at_exact: '2026-12-01T15:02:00Z' },
                { invoice_id: 'inv-net-hard', first_failed_at_exact: '2026-12-01T15:02:30Z' },
                { invoice_id: 'inv-hold', first_failed_at_exact: '2026-12-01T15:03:00Z' },
              ]);
            }
            if (table === 'payments') return Promise.resolve(failedByInv[invoiceFilter] || []);
            return Promise.resolve([]);
          }),
        };
        return chain;
      }),
      { raw: jest.fn((s) => s) },
    );

    const chargeSavedCard = jest.fn(async () => ({ status: 'paid', paymentId: 'pay-new-1' }));
    const sendInvoice = jest.fn()
      .mockResolvedValueOnce({ email: { ok: true } })
      .mockResolvedValueOnce({ email: { ok: false, code: 'COLLECTION_HOLD_DEFER' } });

    const res = await processFailedCardSmartRetryBatch({
      database: mockDb,
      now: new Date('2026-12-04T15:00:00Z'),
      config: { createdAfter: new Date('2026-12-01T12:00:00Z'), limit: 15 },
      chargeSavedCard,
      sendInvoice,
    });

    expect(res).toMatchObject({
      scanned: 6,
      retried: 1,
      succeeded: 1,
      declined: 0,
      payLinksSent: 1,
      skipped: 4,
      failed: 0,
    });
    // inv-soft originally attempted $100 base / $102.90 total; BOTH ceilings enforced independently!
    expect(chargeSavedCard).toHaveBeenCalledTimes(1);
    expect(chargeSavedCard).toHaveBeenCalledWith('inv-soft', 'pm-1', expect.objectContaining({
      customerInitiated: false,
      skipAccountCreditAutoApply: true,
      requireCardMethod: true,
      maxAuthorizedChargeCents: 10000,
      maxAuthorizedTotalCents: 10290,
      requireAutopayForCustomerId: 'cust-soft',
      requireSelfPayScheduledServiceId: 'svc-soft',
      requireInvoiceScheduledServiceBinding: true,
      requireCompletedVisit: true,
      requirePerformedVisit: true,
      allowIssuedInvoiceCloseoutFor: 'inv-soft',
      requireNoUnappliedVisitPrepayment: true,
      refuseWhenDunningStopped: true,
      refuseWhenActivePaymentPlan: true,
      refuseWhenAutopayOptedOut: true,
      assertBeforeMoneyMoves: expect.any(Function),
    }));
    // Commercial Net-terms inv-net-hard was skipped on email fallback; inv-hard sent; inv-hold waited
    expect(sendInvoice).toHaveBeenCalledTimes(2);
    expect(sendInvoice).toHaveBeenCalledWith('inv-hard', expect.objectContaining({
      channels: ['email'],
      operatorInitiated: false,
      skipAccountCreditAutoApply: true,
      adoptsQueuedInvoiceSend: false,
      expectedRecipients: { email: 'homeowner@example.com' },
      expectedTotal: 125,
      refusalOnly: true,
    }));
    expect(sendInvoice.mock.calls[0][1]).not.toHaveProperty('holdExempt');
    expect(mockAssertReconciliationPending).toHaveBeenCalledWith('inv-soft', expect.any(Function), { readOnly: false });
    expect(auditsInserted.map((a) => [a.action, a.resource_id])).toEqual([
      [AUDIT_ACTION_RUNG, 'inv-soft'],
      [AUDIT_ACTION_PAY_LINK, 'inv-hard'],
    ]);
  });

  test('buildPayLinkOwnerVerifier refuses paid, ambiguous-payment fenced, SCA, Net-terms, payer-billed, holds, and duplicate pay-links', async () => {
    const verifier = buildPayLinkOwnerVerifier(new Date('2026-12-01T15:00:00Z'));
    const makeTrx = ({ priorLink = null, priorEmail = null, ambiguousPayment = null, scaAttempt = null } = {}) => jest.fn((table) => {
      let sawScaFilter = false;
      const chain = {
        where: jest.fn((a) => { if (typeof a === 'function') a.call(chain, chain); return chain; }),
        whereIn: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        orWhereColumn: jest.fn(() => chain),
        whereRaw: jest.fn((sql) => { if (String(sql).includes('authentication_required')) sawScaFilter = true; return chain; }),
        first: jest.fn(async () => {
          if (table === 'audit_log') return priorLink;
          if (table === 'email_messages') return priorEmail;
          if (table === 'stripe_invoice_charge_attempts') return sawScaFilter ? scaAttempt : null;
          if (table === 'payments') return sawScaFilter ? null : ambiguousPayment;
          return null;
        }),
      };
      return chain;
    });
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toBeNull();
    expect(mockAssertReconciliationPending).toHaveBeenCalledWith('inv-100', expect.any(Function), { readOnly: true });
    expect(await verifier(makeInvoice({ status: 'paid', paid_at: '2026-12-03T00:00:00Z' }), makeTrx())).toMatch(/no longer collectible/i);
    mockAssertReconciliationPending.mockRejectedValueOnce(Object.assign(new Error('ambiguous'), { code: 'STRIPE_AMBIGUOUS_OUTCOME' }));
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toMatch(/unresolved Stripe/i);
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx({ scaAttempt: { id: 'att-sca' } }))).toMatch(/authentication|SCA/i);
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx({ priorLink: { id: 'al-1' } }))).toMatch(/already sent/i);
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx({ priorEmail: { id: 'em-1' } }))).toMatch(/already sent/i);
    mockBillByInvoice.mockResolvedValueOnce(true);
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toMatch(/Net-terms/i);
    mockMsgHold.mockResolvedValueOnce({ held: true, reason: 'hold' });
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toMatch(/hold/i);
    mockResolvePayer.mockResolvedValueOnce({ payerId: 'payer-1' });
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toMatch(/third-party payer/i);
  });

  test('stripe.js and invoice.js honor skipAccountCreditAutoApply, base_amount_cents + decline_code persistence, and gated paid-attempt supersede', () => {
    const stripeSrc = fs.readFileSync(path.join(__dirname, '../services/stripe.js'), 'utf8');
    expect(stripeSrc).toMatch(/skipAccountCreditAutoApply = false/);
    expect(stripeSrc).toMatch(/if \(!skipAccountCreditAutoApply\s*\n\s*&& require\('\.\.\/config\/feature-gates'\)\.gates\.autoApplyAccountCredit/);
    expect(stripeSrc).toMatch(/base_amount_cents: Number\.isFinite\(base\) \? Math\.round\(base \* 100\) : null/);
    expect(stripeSrc).toMatch(/source: 'card_on_file_failed_attempt',[\s\S]{0,280}saved_card_attempt_id: chargeAttempt\.id,[\s\S]{0,260}customer_decline: customerDecline,[\s\S]{0,60}decline_code: declineCode/);
    expect(stripeSrc).toMatch(/maybeSupersedeFailedCardAttemptsAfterPaid/);
    expect(stripeSrc).toMatch(/failedCardSmartRetryLive\(\)/);

    const invoiceSrc = fs.readFileSync(path.join(__dirname, '../services/invoice.js'), 'utf8');
    expect(invoiceSrc).toMatch(/withRenewalSendGate\([\s\S]{0,400}skipAccountCreditAutoApply, expectedTotal/);

    const retrySrc = fs.readFileSync(path.join(__dirname, '../services/invoice-card-smart-retry.js'), 'utf8');
    expect(retrySrc).not.toMatch(/database\(['"]email_messages['"]\)[\s\S]{0,220}metadata->>/);
  });
});
