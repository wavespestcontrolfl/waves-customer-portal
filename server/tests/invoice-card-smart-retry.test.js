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
    amount: '125.00',
    created_at: '2026-12-01T15:00:00Z',
    metadata: {
      invoice_id: 'inv-100',
      source: 'card_on_file_failed_attempt',
      ambiguous_outcome: false,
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
    mockMsgHold.mockResolvedValue({ held: false });
    mockResolvePayer.mockResolvedValue({ payerId: null });
    mockInvoiceRecipientFor.mockReturnValue({ recipient: { email: 'homeowner@example.com' } });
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

  test('classifyFailedCardDecline cleanly separates soft, hard, and unknown decline codes', () => {
    for (const code of ['insufficient_funds', 'generic_decline', 'try_again_later', 'processing_error', 'do_not_honor']) {
      expect(classifyFailedCardDecline(code)).toBe('soft');
    }
    for (const code of ['expired_card', 'lost_card', 'stolen_card', 'fraudulent', 'authentication_required', 'incorrect_cvc']) {
      expect(classifyFailedCardDecline(code)).toBe('hard');
    }
    expect(classifyFailedCardDecline(null)).toBe('unknown');
    expect(classifyFailedCardDecline('')).toBe('unknown');
    expect(classifyFailedCardDecline('resource_missing')).toBe('unknown');
  });

  test('evaluateFailedInvoiceRetryState enforces Day +2/+5/+9 schedule, 20h gap, hard decline fallback, and fences', () => {
    const cutoff = new Date('2026-12-01T12:00:00Z');
    const invoice = makeInvoice();
    const firstFail = makeFailedRow({ created_at: '2026-12-01T15:00:00Z' });

    // Before Day +2 → not due yet
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail],
      createdAfter: cutoff,
      now: new Date('2026-12-03T14:59:00Z'),
    })).toEqual({ action: 'skip', reason: 'not_due_yet' });

    // Exactly Day +2 → rung 1
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail],
      createdAfter: cutoff,
      now: new Date('2026-12-03T15:00:00Z'),
    })).toEqual({ action: 'retry_charge', rung: 1, declineCode: 'insufficient_funds', dueCents: 12500 });

    // Day +5 after 1 retry rung → rung 2 (unless latest attempt was <20h ago)
    const audit1 = { action: AUDIT_ACTION_RUNG, created_at: '2026-12-03T15:05:00Z' };
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail, makeFailedRow({ id: 'pay-fail-2', created_at: '2026-12-06T10:00:00Z' })],
      auditRows: [audit1],
      createdAfter: cutoff,
      now: new Date('2026-12-06T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'not_due_yet' });

    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail, makeFailedRow({ id: 'pay-fail-2', created_at: '2026-12-03T15:05:00Z' })],
      auditRows: [audit1],
      createdAfter: cutoff,
      now: new Date('2026-12-06T15:00:00Z'),
    })).toEqual({ action: 'retry_charge', rung: 2, declineCode: 'insufficient_funds', dueCents: 12500 });

    // After 3 retries exhausted → single free email pay-link fallback
    const threeAudits = [
      { action: AUDIT_ACTION_RUNG, created_at: '2026-12-03T15:05:00Z' },
      { action: AUDIT_ACTION_RUNG, created_at: '2026-12-06T15:05:00Z' },
      { action: AUDIT_ACTION_RUNG, created_at: '2026-12-10T15:05:00Z' },
    ];
    expect(SMART_RETRY_OFFSETS_DAYS).toEqual([2, 5, 9]);
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [firstFail],
      auditRows: threeAudits,
      createdAfter: cutoff,
      now: new Date('2026-12-11T15:00:00Z'),
    })).toEqual({ action: 'send_pay_link', reason: 'retries_exhausted', declineCode: 'insufficient_funds', retriesDone: 3 });

    // Hard decline (via charge_attempts fallback when payment metadata lacks decline_code) → immediate email pay-link
    const hardFail = makeFailedRow({
      metadata: {
        invoice_id: 'inv-100',
        source: 'card_on_file_failed_attempt',
        ambiguous_outcome: false,
        saved_card_attempt_id: 'att-hard',
      },
    });
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [hardFail],
      chargeAttemptsById: new Map([['att-hard', { decline_code: 'expired_card' }]]),
      createdAfter: cutoff,
      now: new Date('2026-12-01T16:00:00Z'),
    })).toEqual({ action: 'send_pay_link', reason: 'hard_decline', declineCode: 'expired_card' });

    // Already sent pay-link → skip forever
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [hardFail],
      auditRows: [{ action: AUDIT_ACTION_PAY_LINK, created_at: '2026-12-01T16:05:00Z' }],
      chargeAttemptsById: new Map([['att-hard', { decline_code: 'expired_card' }]]),
      createdAfter: cutoff,
      now: new Date('2026-12-02T16:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'pay_link_already_sent' });

    // Ambiguous outcome or unresolved fence or pre-cutoff → skip
    expect(evaluateFailedInvoiceRetryState({
      invoice,
      failedRows: [makeFailedRow({ metadata: { invoice_id: 'inv-100', source: 'card_on_file_failed_attempt', ambiguous_outcome: true, decline_code: 'insufficient_funds' } })],
      createdAfter: cutoff,
      now: new Date('2026-12-05T15:00:00Z'),
    })).toEqual({ action: 'skip', reason: 'unresolved_stripe_fence' });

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

  test('processFailedCardSmartRetryBatch retries soft declines with skipAccountCreditAutoApply:true and emails pay-links on hard declines', async () => {
    const auditsInserted = [];
    const invoiceSoft = makeInvoice({ id: 'inv-soft', customer_id: 'cust-soft', scheduled_service_id: 'svc-soft' });
    const invoiceHard = makeInvoice({ id: 'inv-hard', customer_id: 'cust-hard', scheduled_service_id: null });
    const invoiceHold = makeInvoice({ id: 'inv-hold', customer_id: 'cust-hold', scheduled_service_id: null });

    let paymentQueryCall = 0;
    const mockDb = Object.assign(
      jest.fn((table) => {
        let invoiceFilter = null;
        const chain = {
          join: jest.fn(() => chain),
          where: jest.fn((a) => {
            if (a && typeof a === 'object') {
              if (a.id) invoiceFilter = a.id;
              if (a.invoice_id) invoiceFilter = a.invoice_id;
              if (a.resource_id) invoiceFilter = a.resource_id;
            }
            return chain;
          }),
          whereIn: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          whereRaw: jest.fn((_, bindings) => {
            if (Array.isArray(bindings) && bindings[0]) invoiceFilter = bindings[0];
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
            if (table === 'invoices') {
              if (invoiceFilter === 'inv-soft') return invoiceSoft;
              if (invoiceFilter === 'inv-hard') return invoiceHard;
              if (invoiceFilter === 'inv-hold') return invoiceHold;
            }
            if (table === 'customers') return { id: 'cust-1', email: 'homeowner@example.com', autopay_enabled: true };
            return null;
          }),
          select: jest.fn((arg) => {
            if (arg === '1') return chain;
            if (table === 'payments as fp') return Promise.resolve([]);
            if (table === 'payments as p') {
              return Promise.resolve([
                { invoice_id: 'inv-soft' },
                { invoice_id: 'inv-hard' },
                { invoice_id: 'inv-hold' },
              ]);
            }
            if (table === 'payments') {
              paymentQueryCall += 1;
              if (paymentQueryCall === 1) return Promise.resolve([makeFailedRow({ metadata: { invoice_id: 'inv-soft', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, decline_code: 'insufficient_funds' } })]);
              if (paymentQueryCall === 2) return Promise.resolve([makeFailedRow({ metadata: { invoice_id: 'inv-hard', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, decline_code: 'expired_card' } })]);
              return Promise.resolve([makeFailedRow({ metadata: { invoice_id: 'inv-hold', source: 'card_on_file_failed_attempt', ambiguous_outcome: false, decline_code: 'lost_card' } })]);
            }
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
      scanned: 3,
      retried: 1,
      succeeded: 1,
      declined: 0,
      payLinksSent: 1,
      skipped: 1,
      failed: 0,
    });
    expect(chargeSavedCard).toHaveBeenCalledWith('inv-soft', 'pm-1', expect.objectContaining({
      customerInitiated: false,
      skipAccountCreditAutoApply: true,
      requireCardMethod: true,
      maxAuthorizedChargeCents: 12500,
      requireAutopayForCustomerId: 'cust-soft',
      requireSelfPayScheduledServiceId: 'svc-soft',
      requireInvoiceScheduledServiceBinding: true,
      refuseWhenDunningStopped: true,
      refuseWhenActivePaymentPlan: true,
      refuseWhenAutopayOptedOut: true,
    }));
    expect(sendInvoice).toHaveBeenCalledWith('inv-hard', expect.objectContaining({
      channels: ['email'],
      operatorInitiated: false,
      skipAccountCreditAutoApply: true,
      adoptsQueuedInvoiceSend: false,
      expectedTotal: 125,
      refusalOnly: true,
    }));
    expect(sendInvoice.mock.calls[0][1]).not.toHaveProperty('holdExempt');
    expect(auditsInserted.map((a) => [a.action, a.resource_id])).toEqual([
      [AUDIT_ACTION_RUNG, 'inv-soft'],
      [AUDIT_ACTION_PAY_LINK, 'inv-hard'],
    ]);
  });

  test('buildPayLinkOwnerVerifier refuses paid invoices, payer-billed, holds, and duplicate pay-links', async () => {
    const verifier = buildPayLinkOwnerVerifier();
    const makeTrx = ({ priorLink = null } = {}) => jest.fn((table) => {
      const chain = {
        where: jest.fn(() => chain),
        whereIn: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        first: jest.fn(async () => (table === 'audit_log' ? priorLink : null)),
      };
      return chain;
    });
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toBeNull();
    expect(await verifier(makeInvoice({ status: 'paid', paid_at: '2026-12-03T00:00:00Z' }), makeTrx())).toMatch(/no longer collectible/i);
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx({ priorLink: { id: 'al-1' } }))).toMatch(/already sent/i);
    mockMsgHold.mockResolvedValueOnce({ held: true, reason: 'hold' });
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toMatch(/hold/i);
    mockResolvePayer.mockResolvedValueOnce({ payerId: 'payer-1' });
    expect(await verifier(makeInvoice({ status: 'sending' }), makeTrx())).toMatch(/third-party payer/i);
  });

  test('stripe.js honors skipAccountCreditAutoApply, persists decline_code on failed attempts, and supersedes on payment', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/stripe.js'), 'utf8');
    expect(src).toMatch(/skipAccountCreditAutoApply = false/);
    expect(src).toMatch(/if \(!skipAccountCreditAutoApply\s*\n\s*&& require\('\.\.\/config\/feature-gates'\)\.gates\.autoApplyAccountCredit/);
    expect(src).toMatch(/source: 'card_on_file_failed_attempt',[\s\S]{0,220}saved_card_attempt_id: chargeAttempt\.id,[\s\S]{0,80}customer_decline: customerDecline,[\s\S]{0,60}decline_code: declineCode/);
    expect(src).toMatch(/supersedePaidInvoiceFailedCardAttempts\(/);
  });
});
