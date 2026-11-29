'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockColHold = jest.fn(async () => false);
const mockMsgHold = jest.fn(async () => false);
jest.mock('../services/collections/collection-hold', () => ({
  customerHasActiveCollectionHoldChecked: (...args) => mockColHold(...args),
  customerHasActiveMessagingHoldChecked: (...args) => mockMsgHold(...args),
}));

const {
  DEFAULT_MIN_AGE_HOURS,
  draftInvoiceAutoSendConfigFromEnv,
  draftInvoiceAutoSendEligibility,
  processDraftInvoiceAutoSendBatch,
} = require('../services/draft-invoice-auto-send');
const { draftInvoiceAutoSendLive } = require('../config/feature-gates');
const { APPLICATION_REQUIRED_CODE } = require('../services/area-addon-governed-rate');

function makeDraftInvoiceRow(overrides = {}) {
  return {
    id: 'inv-1',
    invoice_number: 'WPC-2026-9001',
    status: 'draft',
    total: '95.00',
    subtotal: '95.00',
    tax_amount: '0.00',
    tax_rate: '0',
    credit_applied: '0.00',
    amount_paid: '0.00',
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
    sent_at: null,
    paid_at: null,
    archived_at: null,
    scheduled_send_at: null,
    scheduled_send_error: null,
    payer_id: null,
    payer_statement_id: null,
    visit_completion_packet_id: null,
    annual_prepay_term_id: null,
    visit_annual_prepay_term_id: null,
    customer_id: 'cust-1',
    scheduled_service_id: 'visit-1',
    service_record_id: 'rec-1',
    visit_status: 'completed',
    estimated_price: '95.00',
    prepaid_method: null,
    prepaid_amount: null,
    record_status: 'completed',
    record_notes: {},
    customer_email: 'homeowner@example.com',
    property_type: 'residential',
    billing_mode: 'per_visit',
    waveguard_tier: null,
    monthly_rate: null,
    customer_deleted_at: null,
    ...overrides,
  };
}

describe('Wave 2A exact-match draft invoice auto-send (dark switch)', () => {
  const savedEnv = {};
  const ENV_KEYS = [
    'GATE_DRAFT_INVOICE_AUTO_SEND',
    'DRAFT_INVOICE_AUTO_SEND_CREATED_AFTER',
    'DRAFT_INVOICE_AUTO_SEND_MIN_AGE_HOURS',
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockColHold.mockResolvedValue(false);
    mockMsgHold.mockResolvedValue(false);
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

  test('gate defaults dark with strict "true" and config defaults to 72h age with fail-closed cutoff', () => {
    expect(draftInvoiceAutoSendLive()).toBe(false);
    process.env.GATE_DRAFT_INVOICE_AUTO_SEND = '1';
    expect(draftInvoiceAutoSendLive()).toBe(false);
    process.env.GATE_DRAFT_INVOICE_AUTO_SEND = 'true';
    expect(draftInvoiceAutoSendLive()).toBe(true);

    const cfg = draftInvoiceAutoSendConfigFromEnv({});
    expect(cfg.minAgeHours).toBe(DEFAULT_MIN_AGE_HOURS);
    expect(cfg.createdAfter).toBeNull();
  });

  test('eligibility enforces exact cent match, completed visit/record, holds, billing lanes, strict cutoff, and 3-day age', () => {
    const now = new Date('2026-12-05T15:00:00Z'); // 4+ days after created_at
    const cfg = { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, now };

    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow(), cfg)).toEqual({
      eligible: true, reason: null, invoiceCents: 9500,
    });

    // 1-cent mismatch goes to a person
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ total: '95.01', estimated_price: '95.00' }), cfg))
      .toEqual({ eligible: false, reason: 'price_mismatch_requires_person' });
    // Uncompleted visit held
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ visit_status: 'on_site' }), cfg))
      .toEqual({ eligible: false, reason: 'visit_not_completed' });
    // Unrecorded chemical add-on & canonical chemical hold stamp
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      record_notes: { lawnWarningFindings: [{ code: APPLICATION_REQUIRED_CODE }] },
    }), cfg)).toEqual({ eligible: false, reason: 'unrecorded_chemical_addon' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      scheduled_send_error: 'chemical_addon_review:visit-1',
    }), cfg)).toEqual({ eligible: false, reason: 'chemical_review_hold' });
    // Payer-withdrawn, packet, and annual-prepay linked invoices held
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      scheduled_send_error: 'payer_billed:payer-9',
    }), cfg)).toEqual({ eligible: false, reason: 'payer_billed_invoice' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      visit_completion_packet_id: 'pkt-1',
    }), cfg)).toEqual({ eligible: false, reason: 'packet_invoice_requires_review' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      annual_prepay_term_id: 'term-1',
    }), cfg)).toEqual({ eligible: false, reason: 'annual_prepay_linked_invoice' });
    // Commercial / taxed held
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ property_type: 'commercial' }), cfg))
      .toEqual({ eligible: false, reason: 'commercial_customer_hold' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ tax_amount: '6.65' }), cfg))
      .toEqual({ eligible: false, reason: 'taxed_invoice_requires_review' });
    // Explicit & inferred covered monthly/annual_prepay lanes held
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ billing_mode: 'monthly_membership', monthly_rate: '49.00' }), cfg))
      .toEqual({ eligible: false, reason: 'covered_billing_lane' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ billing_mode: null, waveguard_tier: 'Silver', monthly_rate: '49.00' }), cfg))
      .toEqual({ eligible: false, reason: 'covered_billing_lane' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ billing_mode: 'annual_prepay' }), cfg))
      .toEqual({ eligible: false, reason: 'covered_billing_lane' });
    // Too young (< 72h since created_at or staff edit updated_at) skipped
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ created_at: '2026-12-04T10:00:00Z', updated_at: '2026-12-04T10:00:00Z' }), cfg))
      .toEqual({ eligible: false, reason: 'min_age_not_elapsed' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ updated_at: '2026-12-04T10:00:00Z' }), cfg))
      .toEqual({ eligible: false, reason: 'min_age_not_elapsed' });
    // Before launch cutoff skipped
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ created_at: '2026-12-01T08:00:00Z' }), cfg))
      .toEqual({ eligible: false, reason: 'created_before_cutoff' });
  });

  test('processDraftInvoiceAutoSendBatch sends exact-match email-only without auto-credit, enforces 2x daily cap, and skips dispute holds', async () => {
    const now = new Date('2026-12-05T15:00:00Z');
    const makeBatchDb = ({ trailing30dSum, todaySum, rows, prepayTerm = null }) => {
      let sumCalls = 0;
      return jest.fn((table) => {
        const chain = {
          join: jest.fn(() => chain),
          leftJoin: jest.fn(() => chain),
          where: jest.fn((arg) => {
            if (typeof arg === 'function') arg(chain);
            return chain;
          }),
          orWhere: jest.fn(() => chain),
          whereNotIn: jest.fn(() => chain),
          whereNotNull: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          limit: jest.fn(() => chain),
          sum: jest.fn(() => chain),
          first: jest.fn(async () => {
            if (table === 'annual_prepay_terms') return prepayTerm;
            sumCalls += 1;
            return { sum_total: sumCalls === 1 ? trailing30dSum : todaySum };
          }),
          select: jest.fn(async () => rows),
        };
        return chain;
      });
    };

    // 30d sum = $6,000 → $200/day avg → 2x cap = $400/day.
    // Two $150 drafts + one $150 draft: first 2 fit ($300 <= $400), 3rd trips 2x cap ($450 > $400).
    const rows = [
      makeDraftInvoiceRow({ id: 'inv-1', total: '150.00', estimated_price: '150.00' }),
      makeDraftInvoiceRow({ id: 'inv-2', total: '150.00', estimated_price: '150.00', customer_id: 'cust-2' }),
      makeDraftInvoiceRow({ id: 'inv-3', total: '150.00', estimated_price: '150.00', customer_id: 'cust-3' }),
    ];
    const sendInvoice = jest.fn(async () => ({ email: { ok: true } }));
    const res = await processDraftInvoiceAutoSendBatch({
      database: makeBatchDb({ trailing30dSum: 6000, todaySum: 0, rows }),
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, limit: 20, dailyCapMultiplier: 2 },
      sendInvoice,
    });

    expect(res).toMatchObject({ scanned: 3, sent: 2, pausedByDailyCap: true, capCents: 40000, todaySentCents: 30000 });
    expect(sendInvoice).toHaveBeenCalledTimes(2);
    expect(sendInvoice).toHaveBeenCalledWith('inv-1', {
      firstDeliveryOnly: true,
      operatorInitiated: false,
      holdExempt: null,
      skipAccountCreditAutoApply: true,
      channels: ['email'],
      expectedTotal: 150,
      refusalOnly: true,
    });

    // Active dispute/collection hold skips without sending
    sendInvoice.mockClear();
    mockColHold.mockResolvedValueOnce(true);
    const heldRes = await processDraftInvoiceAutoSendBatch({
      database: makeBatchDb({ trailing30dSum: 6000, todaySum: 0, rows: [makeDraftInvoiceRow()] }),
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, limit: 20, dailyCapMultiplier: 2 },
      sendInvoice,
    });
    expect(heldRes).toMatchObject({ scanned: 1, sent: 0, skipped: 1 });
    expect(sendInvoice).not.toHaveBeenCalled();

    // Annual-prepay owning term row (even when denormalized column is NULL) skips without sending
    const prepayRes = await processDraftInvoiceAutoSendBatch({
      database: makeBatchDb({ trailing30dSum: 6000, todaySum: 0, rows: [makeDraftInvoiceRow()], prepayTerm: { id: 'term-9' } }),
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, limit: 20, dailyCapMultiplier: 2 },
      sendInvoice,
    });
    expect(prepayRes).toMatchObject({ scanned: 1, sent: 0, skipped: 1 });
    expect(sendInvoice).not.toHaveBeenCalled();
  });
});
