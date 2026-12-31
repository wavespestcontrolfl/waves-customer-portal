'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockMsgHold = jest.fn(async () => ({ held: false }));
jest.mock('../services/collections/collection-hold', () => ({
  messagingHeldByCollectionHold: (...args) => mockMsgHold(...args),
}));

const mockResolvePayer = jest.fn(async () => ({ payerId: null }));
jest.mock('../services/payer', () => ({
  resolveForInvoice: (...args) => mockResolvePayer(...args),
}));

const mockAssertNotPacketOwned = jest.fn(async () => {});
jest.mock('../services/scheduled-invoice-mint', () => ({
  assertScheduledInvoiceNotPacketOwned: (...args) => mockAssertNotPacketOwned(...args),
}));

const mockAnnualPrepayCoversVisit = jest.fn(async () => false);
jest.mock('../services/annual-prepay-renewals', () => ({
  annualPrepayCoversVisit: (...args) => mockAnnualPrepayCoversVisit(...args),
}));

const mockFreshEmail = jest.fn(async () => 'homeowner@example.com');
jest.mock('../services/invoice-email', () => ({
  freshInvoiceEmailAddress: (...args) => mockFreshEmail(...args),
}));

const {
  DEFAULT_MIN_AGE_HOURS,
  draftInvoiceAutoSendConfigFromEnv,
  draftInvoiceAutoSendEligibility,
  computeDailyInvoiceCapState,
  candidateDraftInvoices,
  buildClaimOwnerVerifier,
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
    line_items: [{ description: 'General Pest Control', amount: 95 }],
    email_message: null,
    notes: null,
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
    mockMsgHold.mockResolvedValue({ held: false });
    mockResolvePayer.mockResolvedValue({ payerId: null });
    mockAssertNotPacketOwned.mockResolvedValue(undefined);
    mockAnnualPrepayCoversVisit.mockResolvedValue(false);
    mockFreshEmail.mockResolvedValue('homeowner@example.com');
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

    const cfg = draftInvoiceAutoSendConfigFromEnv({ DRAFT_INVOICE_AUTO_SEND_CAP_MULTIPLIER: '20' });
    expect(cfg.minAgeHours).toBe(DEFAULT_MIN_AGE_HOURS);
    expect(cfg.dailyCapMultiplier).toBe(2);
    expect(cfg.createdAfter).toBeNull();
  });

  test('eligibility enforces exact cent match, positive residential evidence, holds, billing lanes, cutoff, and 3-day age', () => {
    const now = new Date('2026-12-05T15:00:00Z');
    const cfg = { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, now };

    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow(), cfg)).toEqual({
      eligible: true, reason: null, invoiceCents: 9500,
    });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ property_type: 'single_family' }), cfg).eligible).toBe(true);

    // Unknown / null / commercial property_type held (positive residential evidence required)
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ property_type: null }), cfg))
      .toEqual({ eligible: false, reason: 'residential_property_type_unverified' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ property_type: 'commercial' }), cfg))
      .toEqual({ eligible: false, reason: 'residential_property_type_unverified' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ property_type: 'warehouse' }), cfg))
      .toEqual({ eligible: false, reason: 'residential_property_type_unverified' });

    // Commercial secondary property on a residential customer is held (service property governs)
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      property_type: 'residential',
      visit_property_id: 'prop-comm-1',
      visit_property_type: 'commercial',
    }), cfg)).toEqual({ eligible: false, reason: 'residential_property_type_unverified' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      property_type: 'residential',
      visit_property_id: 'prop-res-1',
      visit_property_type: 'single_family',
    }), cfg).eligible).toBe(true);
    // Always-free / callback visit held even if estimated_price matches draft total
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ visit_is_callback: true }), cfg))
      .toEqual({ eligible: false, reason: 'free_or_callback_visit' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ visit_service_type: 'Callback Re-Service' }), cfg))
      .toEqual({ eligible: false, reason: 'free_or_callback_visit' });
    // Estimate deposit credit line item held
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      line_items: [
        { description: 'Service', amount: 145 },
        { description: 'Estimate Deposit', category: 'deposit_credit', amount: -50 },
      ],
    }), cfg)).toEqual({ eligible: false, reason: 'deposit_credit_invoice_requires_review' });

    // 1-cent mismatch goes to a person
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ total: '95.01', estimated_price: '95.00' }), cfg))
      .toEqual({ eligible: false, reason: 'price_mismatch_requires_person' });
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
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ visit_completion_packet_id: 'pkt-1' }), cfg))
      .toEqual({ eligible: false, reason: 'packet_invoice_requires_review' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ annual_prepay_term_id: 'term-1' }), cfg))
      .toEqual({ eligible: false, reason: 'annual_prepay_linked_invoice' });
    // Covered explicit & inferred billing lanes held
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ billing_mode: 'monthly_membership', monthly_rate: '49.00' }), cfg))
      .toEqual({ eligible: false, reason: 'covered_billing_lane' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ billing_mode: null, waveguard_tier: 'Silver', monthly_rate: '49.00' }), cfg))
      .toEqual({ eligible: false, reason: 'covered_billing_lane' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ billing_mode: 'annual_prepay' }), cfg))
      .toEqual({ eligible: false, reason: 'covered_billing_lane' });
    // Too young (< 72h since created_at or updated_at) skipped
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ updated_at: '2026-12-04T10:00:00Z' }), cfg))
      .toEqual({ eligible: false, reason: 'min_age_not_elapsed' });
    // Before launch cutoff skipped
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ created_at: '2026-12-01T08:00:00Z' }), cfg))
      .toEqual({ eligible: false, reason: 'created_before_cutoff' });
  });

  test('candidateDraftInvoices selects sr.structured_notes and computeDailyInvoiceCapState anchors 30-day baseline at Eastern midnight', async () => {
    const selectedCols = [];
    const whereCalls = [];
    const mockDb = Object.assign(
      jest.fn(() => {
        const chain = {
          join: jest.fn(() => chain),
          leftJoin: jest.fn(() => chain),
          where: jest.fn((a, b, c) => {
            if (typeof a === 'function') a(chain);
            else whereCalls.push([a, b, c]);
            return chain;
          }),
          whereRaw: jest.fn(() => chain),
          orWhereRaw: jest.fn(() => chain),
          orWhere: jest.fn((a) => {
            if (typeof a === 'function') a(chain);
            return chain;
          }),
          whereNotIn: jest.fn(() => chain),
          whereNotExists: jest.fn((fn) => { if (typeof fn === 'function') fn.call(chain, chain); return chain; }),
          from: jest.fn(() => chain),
          whereNotNull: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          whereNot: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          limit: jest.fn(() => chain),
          sum: jest.fn(() => chain),
          first: jest.fn(async () => ({ sum_total: 6000 })),
          select: jest.fn((cols) => {
            if (!Array.isArray(cols)) return chain;
            selectedCols.push(...cols);
            return Promise.resolve([]);
          }),
        };
        return chain;
      }),
      { raw: jest.fn((s) => s) },
    );

    await candidateDraftInvoices({
      database: mockDb,
      now: new Date('2026-12-05T15:15:00Z'),
      createdAfter: new Date('2026-12-01T09:00:00Z'),
    });
    expect(selectedCols).toContain('sr.structured_notes as record_notes');
    expect(selectedCols).not.toContain('sr.notes as record_notes');

    // 2026-12-05 10:15 AM ET → todayStart = 2026-12-05T05:00:00Z, baselineStart = 30 ET days earlier at midnight (2026-11-05T05:00:00Z)
    const cap = await computeDailyInvoiceCapState(mockDb, new Date('2026-12-05T15:15:00Z'), 2);
    expect(cap.todayStart.toISOString()).toBe('2026-12-05T05:00:00.000Z');
    expect(cap.baselineStart.toISOString()).toBe('2026-11-05T05:00:00.000Z');
    // Eligibility rejects payLinkOmitted and commercial customer even when linked property is residential
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ record_notes: { payLinkOmitted: true } }), {
      createdAfter: new Date('2026-12-01T09:00:00Z'), now: new Date('2026-12-05T15:15:00Z'),
    })).toEqual({ eligible: false, reason: 'special_completion_billing' });
    // "Don't charge saved card" (owner 2026-12-30): the customer pays at the visit, so no bill is texted by itself.
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({ record_notes: { cardChargeSkippedAtCloseout: { reason: 'other' } } }), {
      createdAfter: new Date('2026-12-01T09:00:00Z'), now: new Date('2026-12-05T15:15:00Z'),
    })).toEqual({ eligible: false, reason: 'special_completion_billing' });
    expect(draftInvoiceAutoSendEligibility(makeDraftInvoiceRow({
      property_type: 'commercial', visit_property_id: 'prop-1', visit_property_type: 'single_family',
    }), {
      createdAfter: new Date('2026-12-01T09:00:00Z'), now: new Date('2026-12-05T15:15:00Z'),
    })).toEqual({ eligible: false, reason: 'residential_property_type_unverified' });
  });

  test('buildClaimOwnerVerifier rechecks live payer, visit/record/lane, dispositions, holds, and daily cap inside claim transaction', async () => {
    const now = new Date('2026-12-05T15:00:00Z');
    const cfg = { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, dailyCapMultiplier: 2 };
    const makeTrx = ({ visitPrice = '95.00', billingMode = 'per_visit', todaySum = 0, visitDisposition = null, latestRecordId = 'rec-1', customerEmail = 'homeowner@example.com' } = {}) => {
      let invSumCall = 0;
      return Object.assign(
        jest.fn((table) => {
          let ordered = false;
          const chain = {
            where: jest.fn((a) => { if (typeof a === 'function') a(chain); return chain; }),
            orWhere: jest.fn((a) => { if (typeof a === 'function') a(chain); return chain; }),
            whereNotIn: jest.fn(() => chain),
            whereNotNull: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereNot: jest.fn(() => chain),
            orderBy: jest.fn(() => { ordered = true; return chain; }),
            sum: jest.fn(() => chain),
            first: jest.fn(async () => {
              if (table === 'scheduled_services') return { status: 'completed', estimated_price: visitPrice, prepaid_method: null, prepaid_amount: null, annual_prepay_term_id: null };
              if (table === 'service_records') {
                return ordered
                  ? { id: latestRecordId, status: 'completed', structured_notes: {} }
                  : { id: 'rec-1', status: 'completed', structured_notes: {} };
              }
              if (table === 'customers') return { email: customerEmail, property_type: 'residential', billing_mode: billingMode, waveguard_tier: null, monthly_rate: null, deleted_at: null };
              if (table === 'annual_prepay_terms') return null;
              if (table === 'visit_billing_dispositions') return visitDisposition;
              if (table === 'invoices') {
                invSumCall += 1;
                return { sum_total: invSumCall === 1 ? 6000 : todaySum };
              }
              return null;
            }),
          };
          return chain;
        }),
        { raw: jest.fn(async () => ({ rows: [] })) },
      );
    };

    const verifier = buildClaimOwnerVerifier({ config: cfg, now, preClaimUpdatedAt: '2026-12-01T10:00:00Z' });
    // Clean row passes BOTH at claim time (draft) AND at email provider handoff (sending)
    expect(await verifier(makeDraftInvoiceRow({ updated_at: now.toISOString() }), makeTrx())).toBeNull();
    expect(await verifier(makeDraftInvoiceRow({ status: 'sending', updated_at: now.toISOString() }), makeTrx())).toBeNull();
    // Customer with blank primary email still passes when resolved billing_email is valid
    mockFreshEmail.mockResolvedValueOnce('billing-only@example.com');
    expect(await verifier(makeDraftInvoiceRow({ customer_email: null }), makeTrx({ customerEmail: null }))).toBeNull();
    // Newer closeout record on a reopened visit supersedes the draft → refused under lock
    expect(await verifier(makeDraftInvoiceRow(), makeTrx({ latestRecordId: 'rec-newer-declined' }))).toMatch(/newer closeout/i);
    // Visit disposition pointing to THIS exact invoice ('billed') is allowed; intentionally_free or billed_elsewhere is refused
    expect(await verifier(makeDraftInvoiceRow(), makeTrx({ visitDisposition: { disposition: 'billed', invoice_id: 'inv-1' } }))).toBeNull();
    expect(await verifier(makeDraftInvoiceRow(), makeTrx({ visitDisposition: { disposition: 'intentionally_free', invoice_id: null } }))).toMatch(/intentionally_free/);
    expect(await verifier(makeDraftInvoiceRow(), makeTrx({ visitDisposition: { disposition: 'billed', invoice_id: 'inv-other' } }))).toMatch(/blocking billing disposition/i);
    // Live payer assigned after scan → refused under lock
    mockResolvePayer.mockResolvedValueOnce({ payerId: 'payer-42' });
    expect(await verifier(makeDraftInvoiceRow(), makeTrx())).toMatch(/third-party payer/i);
    // Visit price edited after scan → refused under lock
    expect(await verifier(makeDraftInvoiceRow(), makeTrx({ visitPrice: '125.00' }))).toMatch(/price_mismatch_requires_person/);
    // Customer switched to monthly_membership after scan → refused under lock
    expect(await verifier(makeDraftInvoiceRow(), makeTrx({ billingMode: 'monthly_membership' }))).toMatch(/covered_billing_lane/);
    // Saved visit closeout packet owns the visit → throws VISIT_PACKET_OWNS_BILLING under lock
    mockAssertNotPacketOwned.mockRejectedValueOnce(Object.assign(new Error('Visit packet owns billing'), { code: 'VISIT_PACKET_OWNS_BILLING' }));
    await expect(verifier(makeDraftInvoiceRow(), makeTrx())).rejects.toThrow(/Visit packet owns billing/);
    // Pending / active annual prepay term covers the visit → refused under lock
    mockAnnualPrepayCoversVisit.mockResolvedValueOnce(true);
    expect(await verifier(makeDraftInvoiceRow(), makeTrx())).toMatch(/annual prepay/i);
    // Concurrent manual send filled today's cap → refused under lock
    let capHit = false;
    const capVerifier = buildClaimOwnerVerifier({ config: cfg, now, preClaimUpdatedAt: '2026-12-01T10:00:00Z', onCapExceeded: () => { capHit = true; } });
    expect(await capVerifier(makeDraftInvoiceRow(), makeTrx({ todaySum: 350 }))).toMatch(/cap reached/i);
    expect(capHit).toBe(true);
  });

  test('processDraftInvoiceAutoSendBatch pages past permanently ineligible rows, rechecks live daily cap, and skips payer/holds', async () => {
    const now = new Date('2026-12-05T15:00:00Z');
    const makeBatchDb = ({ trailing30dSum, todayTotalRef, pages, prepayTerm = null }) => {
      let pageIdx = 0;
      let sumCalls = 0;
      return Object.assign(
        jest.fn((table) => {
          const chain = {
            join: jest.fn(() => chain),
            leftJoin: jest.fn(() => chain),
            where: jest.fn((arg) => { if (typeof arg === 'function') arg(chain); return chain; }),
            whereRaw: jest.fn(() => chain),
            orWhereRaw: jest.fn(() => chain),
            orWhere: jest.fn((arg) => { if (typeof arg === 'function') arg(chain); return chain; }),
            whereNotIn: jest.fn(() => chain),
            whereNotExists: jest.fn((fn) => { if (typeof fn === 'function') fn.call(chain, chain); return chain; }),
            from: jest.fn(() => chain),
            whereNotNull: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereNot: jest.fn(() => chain),
            orderBy: jest.fn(() => chain),
            limit: jest.fn(() => chain),
            sum: jest.fn(() => chain),
            first: jest.fn(async () => {
              if (table === 'annual_prepay_terms') return prepayTerm;
              if (table === 'visit_billing_dispositions') return null;
              if (table === 'service_records') return { id: 'rec-1' };
              sumCalls += 1;
              return { sum_total: sumCalls % 2 === 1 ? trailing30dSum : todayTotalRef.value };
            }),
            select: jest.fn((arg) => {
              if (!Array.isArray(arg)) return chain;
              const out = pages[pageIdx] || [];
              pageIdx += 1;
              return Promise.resolve(out);
            }),
          };
          return chain;
        }),
        { raw: jest.fn((s) => s) },
      );
    };

    // Page 1 has 50 mismatched drafts (all skipped), Page 2 has 2 eligible $150 drafts + 1 that trips 2x $400 cap
    const mismatchedPage = Array.from({ length: 50 }, (_, idx) => makeDraftInvoiceRow({
      id: `bad-${idx}`,
      total: '110.00',
      estimated_price: '95.00',
    }));
    const goodPage = [
      makeDraftInvoiceRow({ id: 'inv-1', total: '150.00', estimated_price: '150.00' }),
      makeDraftInvoiceRow({ id: 'inv-2', total: '150.00', estimated_price: '150.00', customer_id: 'cust-2' }),
      makeDraftInvoiceRow({ id: 'inv-3', total: '150.00', estimated_price: '150.00', customer_id: 'cust-3' }),
    ];
    const todayTotalRef = { value: 0 };
    const sendInvoice = jest.fn(async (id, opts) => {
      todayTotalRef.value += Number(opts.expectedTotal || 0);
      return { email: { ok: true } };
    });

    const res = await processDraftInvoiceAutoSendBatch({
      database: makeBatchDb({ trailing30dSum: 6000, todayTotalRef, pages: [mismatchedPage, goodPage] }),
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, limit: 10, dailyCapMultiplier: 2 },
      sendInvoice,
    });

    expect(res).toMatchObject({ scanned: 53, sent: 2, skipped: 50, pausedByDailyCap: true, capCents: 40000 });
    expect(sendInvoice).toHaveBeenCalledTimes(2);
    expect(sendInvoice).toHaveBeenCalledWith('inv-1', expect.objectContaining({
      firstDeliveryOnly: true,
      operatorInitiated: false,
      skipAccountCreditAutoApply: true,
      adoptsQueuedInvoiceSend: false,
      channels: ['email'],
      expectedRecipients: { email: 'homeowner@example.com' },
      expectedTotal: 150,
      refusalOnly: true,
      expectedVersion: expect.objectContaining({
        updatedAtMs: Date.parse('2026-12-01T10:00:00Z'),
        digest: expect.any(String),
        verifyOwner: expect.any(Function),
      }),
    }));
    expect(sendInvoice.mock.calls[0][1]).not.toHaveProperty('holdExempt');

    // Oversized self-pay draft ($500 > $400 full cap) is skipped without pausing smaller drafts behind it
    sendInvoice.mockClear();
    const oversizedRes = await processDraftInvoiceAutoSendBatch({
      database: makeBatchDb({
        trailing30dSum: 6000,
        todayTotalRef: { value: 0 },
        pages: [[
          makeDraftInvoiceRow({ id: 'inv-oversized', total: '500.00', estimated_price: '500.00' }),
          makeDraftInvoiceRow({ id: 'inv-small', total: '150.00', estimated_price: '150.00', customer_id: 'cust-2' }),
        ]],
      }),
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, limit: 10, dailyCapMultiplier: 2 },
      sendInvoice,
    });
    expect(oversizedRes).toMatchObject({ scanned: 2, sent: 1, skipped: 1, pausedByDailyCap: false });
    expect(sendInvoice).toHaveBeenCalledWith('inv-small', expect.any(Object));

    // Oversized third-party payer draft ($999 > $400 cap) is excluded BEFORE daily cap check,
    // so the following $150 self-pay draft still sends cleanly.
    sendInvoice.mockClear();
    mockResolvePayer.mockResolvedValueOnce({ payerId: 'payer-1' }).mockResolvedValueOnce({ payerId: null });
    const payerRes = await processDraftInvoiceAutoSendBatch({
      database: makeBatchDb({
        trailing30dSum: 6000,
        todayTotalRef: { value: 0 },
        pages: [[
          makeDraftInvoiceRow({ id: 'inv-big-payer', total: '999.00', estimated_price: '999.00' }),
          makeDraftInvoiceRow({ id: 'inv-self-pay', total: '150.00', estimated_price: '150.00', customer_id: 'cust-2' }),
        ]],
      }),
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, limit: 10, dailyCapMultiplier: 2 },
      sendInvoice,
    });
    expect(payerRes).toMatchObject({ scanned: 2, sent: 1, skipped: 1, pausedByDailyCap: false });
    expect(sendInvoice).toHaveBeenCalledTimes(1);
    expect(sendInvoice).toHaveBeenCalledWith('inv-self-pay', expect.any(Object));

    // COLLECTION_HOLD_DEFER from InvoiceService is treated as a wait (skipped), never a failure.
    const holdSendInvoice = jest.fn(async () => ({ email: { ok: false, code: 'COLLECTION_HOLD_DEFER' } }));
    const holdRes = await processDraftInvoiceAutoSendBatch({
      database: makeBatchDb({
        trailing30dSum: 6000,
        todayTotalRef: { value: 0 },
        pages: [[makeDraftInvoiceRow({ id: 'inv-hold', total: '150.00', estimated_price: '150.00' })]],
      }),
      now,
      config: { createdAfter: new Date('2026-12-01T09:00:00Z'), minAgeHours: 72, limit: 10, dailyCapMultiplier: 2 },
      sendInvoice: holdSendInvoice,
    });
    expect(holdRes).toMatchObject({ scanned: 1, sent: 0, skipped: 1, failed: 0 });
  });
});
