/**
 * Unit tests for server/services/zelle-parked-review.js — live candidate
 * filtering, recent unlinked Zelle-paid invoice hints (with strict uniqueness,
 * competing-notice warnings, open-balance checks, and ±7d ET day window), and
 * the Morning Ops audit summary export.
 */
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((sql) => sql);
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/open-balance', () => ({
  openSelfPayInvoicesByIds: jest.fn(async () => []),
  openBalanceSummary: jest.fn(async () => ({ total: 0, count: 0, complete: true })),
  openSelfPayInvoicesByAmountDue: jest.fn(async () => []),
  rowIsSelfPayDue: jest.fn(async () => true),
  MAX_AMOUNT_CANDIDATES: 25,
}));

const db = require('../models/db');
const logger = require('../services/logger');
const OpenBalance = require('../services/open-balance');
const ZelleReconciler = require('../services/zelle-notice-reconciler');
const {
  RECENT_PAID_ZELLE_WINDOW_DAYS,
  NEAR_AMOUNT_TOLERANCE_CENTS,
  parseStoredCandidates,
  filterLiveNoticeCandidates,
  attachRecentPaidZelleHints,
  enrichParkedNotices,
  listParkedZelleReviewSummary,
  _private,
} = require('../services/zelle-parked-review');

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

let selectsByTable;
function makeDbMock() {
  const fn = jest.fn((table) => {
    const queue = selectsByTable[table] || [];
    const chain = {};
    ['join', 'where', 'whereIn', 'whereRaw', 'whereNull', 'whereNotNull', 'whereNotExists', 'orderBy', 'limit'].forEach((m) => {
      chain[m] = jest.fn(() => chain);
    });
    chain.select = jest.fn(async () => (queue.length ? queue.shift() : []));
    return chain;
  });
  fn.raw = jest.fn((sql) => sql);
  return fn;
}

const parkedNotice = (over = {}) => ({
  id: 'notice-1',
  source: 'plaid_zelle',
  status: 'parked',
  park_reason: 'stale_notice',
  payer_name: 'Pat Doe',
  amount_cents: 35000,
  received_at: '2026-11-21T05:00:00.000Z',
  created_at: '2026-12-02T05:33:00.000Z',
  candidates: [],
  ...over,
});

const paidInvoiceRow = (over = {}) => ({
  id: UUID_1,
  invoice_number: 'WPC-2026-0042',
  customer_id: 'cust-pat',
  total: '250.00',
  credit_applied: '0.00',
  amount_paid: '0.00',
  paid_at: '2026-11-21T23:02:00.000Z',
  paid_et_day: '2026-11-21',
  customer_first_name: 'Pat',
  customer_last_name: 'Doe',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  selectsByTable = {};
  OpenBalance.openSelfPayInvoicesByIds.mockResolvedValue([]);
  OpenBalance.openBalanceSummary.mockResolvedValue({ total: 0, count: 0, complete: true });
});

describe('zelle-parked-review constants & candidate parsing', () => {
  test('aligns near-amount tolerance with zelle-notice-reconciler and handles malformed stored candidates', () => {
    expect(NEAR_AMOUNT_TOLERANCE_CENTS).toBe(ZelleReconciler.NEAR_AMOUNT_TOLERANCE_CENTS);
    expect(RECENT_PAID_ZELLE_WINDOW_DAYS).toBe(7);
    expect(parseStoredCandidates(null)).toEqual([]);
    expect(parseStoredCandidates('{bad json')).toEqual([]);
    expect(parseStoredCandidates(JSON.stringify([{ invoice_id: UUID_1 }, { missing: true }]))).toEqual([{ invoice_id: UUID_1 }]);
  });
});

describe('filterLiveNoticeCandidates (fail-closed)', () => {
  test('drops closed/voided/out-of-tolerance candidates, refreshes exact_amount from integer cents, and preserves non-parked audit snapshots', async () => {
    OpenBalance.openSelfPayInvoicesByIds.mockResolvedValueOnce([
      { id: UUID_1, invoice_number: 'WPC-2026-0001', status: 'viewed', customer_id: 'cust-mercer', customer_first_name: 'Alex', customer_last_name: 'Mercer', service_date: '2026-11-20', total: '350.00', credit_applied: '0.00', amount_paid: '0.00' },
      { id: UUID_3, invoice_number: 'WPC-2026-0003', status: 'sent', customer_id: 'cust-lee', customer_first_name: 'Jordan', customer_last_name: 'Lee', total: '360.00', credit_applied: '0.00', amount_paid: '0.00' },
    ]);
    const rows = [
      parkedNotice({
        payer_name: 'Pat Doe',
        candidates: [
          // Stored snapshot had stale customer_name + name_match=true from before a customer merge.
          { invoice_id: UUID_1, invoice_number: 'WPC-2026-0001', customer_id: 'cust-old', customer_name: 'Pat Doe', amount_due_cents: 35000, exact_amount: false, name_match: true, last_name_match: true },
          { invoice_id: UUID_2, invoice_number: 'WPC-2026-0002', customer_name: 'Sam Roe', amount_due_cents: 35000, exact_amount: true },
          { invoice_id: UUID_3, invoice_number: 'WPC-2026-0003', customer_name: 'Jordan Lee', amount_due_cents: 35000, exact_amount: true },
        ],
      }),
      parkedNotice({
        id: 'notice-applied',
        status: 'applied',
        candidates: [{ invoice_id: UUID_2, invoice_number: 'WPC-2026-0002', exact_amount: true }],
      }),
    ];

    const out = await filterLiveNoticeCandidates(rows, { database: db });
    expect(OpenBalance.openSelfPayInvoicesByIds).toHaveBeenCalledWith([UUID_1, UUID_2, UUID_3], { database: db });
    expect(out[0].candidates).toEqual([
      expect.objectContaining({
        invoice_id: UUID_1,
        customer_id: 'cust-mercer',
        customer_name: 'Alex Mercer',
        service_date: '2026-11-20',
        amount_due_cents: 35000,
        exact_amount: true,
        name_match: false,
        last_name_match: false,
        status: 'viewed',
      }),
    ]);
    expect(out[0].stale_candidates_filtered).toBe(2);
    // Applied historical notice is untouched.
    expect(out[1].candidates).toHaveLength(1);
  });

  test('propagates errors fail-closed instead of returning unverified stored candidates', async () => {
    OpenBalance.openSelfPayInvoicesByIds.mockRejectedValueOnce(new Error('db down'));
    await expect(filterLiveNoticeCandidates([
      parkedNotice({ candidates: [{ invoice_id: UUID_1, exact_amount: true }] }),
    ], { database: db })).rejects.toThrow('db down');
  });
});

describe('attachRecentPaidZelleHints', () => {
  test('surfaces factual single-invoice match with overage and live $0 open balance', async () => {
    selectsByTable['invoices as i'] = [[paidInvoiceRow()]];
    const [out] = await attachRecentPaidZelleHints([parkedNotice()], { database: makeDbMock() });
    expect(out.recent_paid_zelle).toEqual({
      ambiguous: false,
      match_kind: 'full_name',
      customer_id: 'cust-pat',
      customer_name: 'Pat Doe',
      invoice_count: 1,
      invoices: [{ invoice_id: UUID_1, invoice_number: 'WPC-2026-0042', paid_cents: 25000, paid_date: '2026-11-21' }],
      total_paid_cents: 25000,
      overage_cents: 10000,
      competing_parked_count: 1,
      multiple_parked_notices: false,
      open_balance_cents: 0,
      open_invoice_count: 0,
      open_balance_complete: true,
    });
  });

  test('tallies multiple unlinked paid invoices for one customer (e.g. $150 + $200 = $350) and nulls overage when paid total exceeds transfer', async () => {
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, invoice_number: 'WPC-2026-0041', total: '150.00' }),
      paidInvoiceRow({ id: UUID_2, invoice_number: 'WPC-2026-0042', total: '200.00' }),
    ]];
    const [exactSum] = await attachRecentPaidZelleHints([parkedNotice({ amount_cents: 35000 })], { database: makeDbMock() });
    expect(exactSum.recent_paid_zelle).toMatchObject({
      invoice_count: 2,
      total_paid_cents: 35000,
      overage_cents: 0,
    });

    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, invoice_number: 'WPC-2026-0041', total: '200.00' }),
      paidInvoiceRow({ id: UUID_2, invoice_number: 'WPC-2026-0042', total: '200.00' }),
    ]];
    const [exceeds] = await attachRecentPaidZelleHints([parkedNotice({ amount_cents: 35000 })], { database: makeDbMock() });
    expect(exceeds.recent_paid_zelle).toMatchObject({
      invoice_count: 2,
      total_paid_cents: 40000,
      overage_cents: null,
    });
  });

  test('enforces ±7 ET calendar days window and excludes underpayments', async () => {
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, paid_et_day: '2026-11-14', total: '250.00' }), // 7 days before Nov 21 -> included
    ]];
    const [edgeIn] = await attachRecentPaidZelleHints([parkedNotice()], { database: makeDbMock() });
    expect(edgeIn.recent_paid_zelle?.invoice_count).toBe(1);

    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, paid_et_day: '2026-11-13', total: '250.00' }), // 8 days before Nov 21 -> excluded
      paidInvoiceRow({ id: UUID_2, paid_et_day: '2026-11-21', total: '400.00' }), // paid > notice (underpayment) -> excluded
    ]];
    const [edgeOut] = await attachRecentPaidZelleHints([parkedNotice()], { database: makeDbMock() });
    expect(edgeOut.recent_paid_zelle).toBeNull();
  });

  test('flags competing parked transfers only when they overlap on the same paid invoice (not separate transfers months apart)', async () => {
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, invoice_number: 'WPC-2026-0041', paid_et_day: '2026-09-21' }),
      paidInvoiceRow({ id: UUID_2, invoice_number: 'WPC-2026-0042', paid_et_day: '2026-11-21' }),
    ]];
    const out = await attachRecentPaidZelleHints([
      parkedNotice({ id: 'notice-sep', received_at: '2026-09-21T05:00:00.000Z' }),
      parkedNotice({ id: 'notice-nov', received_at: '2026-11-21T05:00:00.000Z' }),
    ], { database: makeDbMock() });
    expect(out[0].recent_paid_zelle).toMatchObject({ multiple_parked_notices: false, competing_parked_count: 1 });
    expect(out[1].recent_paid_zelle).toMatchObject({ multiple_parked_notices: false, competing_parked_count: 1 });
  });

  test('loads paid invoices across off-page competing notices windows so an off-page full-name match does not falsely collide by surname', async () => {
    const dbMock = makeDbMock();
    // Displayed notice (Nov 21, Pat Vance) matches Pat Vance's Nov 14 invoice.
    // Off-page notice (Nov 8, Sam Vance) has its own full-name invoice on Nov 5.
    // Without widening the paid-invoice window to Nov 8 - 7d (Nov 1), Sam Vance
    // would miss Nov 5 and falsely surname-match Pat Vance's Nov 14 invoice.
    selectsByTable['inbound_payment_notices as cpn'] = [[
      parkedNotice({ id: 'n-sam', payer_name: 'Sam Vance', received_at: '2026-11-08T05:00:00.000Z' }),
    ]];
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, customer_id: 'cust-pat', customer_first_name: 'Pat', customer_last_name: 'Vance', paid_et_day: '2026-11-14' }),
      paidInvoiceRow({ id: UUID_2, customer_id: 'cust-sam', customer_first_name: 'Sam', customer_last_name: 'Vance', paid_et_day: '2026-11-05' }),
    ]];
    const [out] = await attachRecentPaidZelleHints([
      parkedNotice({ id: 'n-pat', payer_name: 'Pat Vance', received_at: '2026-11-21T05:00:00.000Z' }),
    ], { database: dbMock });
    expect(out.recent_paid_zelle).toMatchObject({
      customer_id: 'cust-pat',
      multiple_parked_notices: false,
      competing_parked_count: 1,
    });
  });

  test('flags competing parked transfers across pages even when only one notice is in the current display page', async () => {
    selectsByTable['invoices as i'] = [[paidInvoiceRow()]];
    selectsByTable['inbound_payment_notices as cpn'] = [[
      parkedNotice({ id: 'notice-1' }),
      parkedNotice({ id: 'notice-page2', received_at: '2026-11-22T05:00:00.000Z' }),
    ]];
    const [out] = await attachRecentPaidZelleHints([parkedNotice({ id: 'notice-1' })], { database: makeDbMock() });
    expect(out.recent_paid_zelle).toMatchObject({ multiple_parked_notices: true, competing_parked_count: 2 });
  });

  test('flags competing parked transfers for the same customer instead of reassuring both', async () => {
    selectsByTable['invoices as i'] = [[paidInvoiceRow()]];
    const out = await attachRecentPaidZelleHints([
      parkedNotice({ id: 'notice-1' }),
      parkedNotice({ id: 'notice-2', received_at: '2026-11-22T05:00:00.000Z' }),
    ], { database: makeDbMock() });
    expect(out[0].recent_paid_zelle).toMatchObject({ multiple_parked_notices: true, competing_parked_count: 2 });
    expect(out[1].recent_paid_zelle).toMatchObject({ multiple_parked_notices: true, competing_parked_count: 2 });
  });

  test('guards uniqueness for both full-name and last-name-only matches and omits overage on last-name matches', async () => {
    // Two distinct customers matching full name -> ambiguous warning
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, customer_id: 'cust-1' }),
      paidInvoiceRow({ id: UUID_2, customer_id: 'cust-2' }),
    ]];
    const [ambig] = await attachRecentPaidZelleHints([parkedNotice()], { database: makeDbMock() });
    expect(ambig.recent_paid_zelle).toMatchObject({ ambiguous: true, customer_count: 2 });

    // Unique household surname -> last_name match with overage_cents = null
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, customer_id: 'cust-sam', customer_first_name: 'Sam', customer_last_name: 'Vance' }),
    ]];
    const [household] = await attachRecentPaidZelleHints([parkedNotice({ payer_name: 'Pat Vance' })], { database: makeDbMock() });
    expect(household.recent_paid_zelle).toMatchObject({
      ambiguous: false,
      match_kind: 'last_name',
      customer_name: 'Sam Vance',
      overage_cents: null,
    });

    // Two distinct customers with the same surname -> ambiguous last_name warning
    // (never identifies a single customer, participates in competing-transfer checks,
    // and stays actionable in the review summary instead of disappearing as personal).
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, customer_id: 'cust-s1', customer_first_name: 'Pat', customer_last_name: 'Vance' }),
      paidInvoiceRow({ id: UUID_2, customer_id: 'cust-s2', customer_first_name: 'Kim', customer_last_name: 'Vance' }),
    ]];
    const [patOut, samOut] = await attachRecentPaidZelleHints([
      parkedNotice({ id: 'n-pat', payer_name: 'Pat Vance' }),
      parkedNotice({ id: 'n-sam', payer_name: 'Sam Vance' }),
    ], { database: makeDbMock() });
    expect(patOut.recent_paid_zelle).toMatchObject({
      ambiguous: false,
      customer_id: 'cust-s1',
      competing_parked_count: 2,
      multiple_parked_notices: true,
    });
    expect(samOut.recent_paid_zelle).toEqual({
      ambiguous: true,
      match_kind: 'last_name',
      customer_count: 2,
      competing_parked_count: 2,
      multiple_parked_notices: true,
    });
    expect(_private.isSilentPersonalParkedNotice({
      ...parkedNotice({ id: 'n-sam', park_reason: 'no_match', candidates: [], stale_candidates_filtered: 0 }),
      recent_paid_zelle: samOut.recent_paid_zelle,
    })).toBe(false);
  });

  test('reports live open balance > 0 and degrades to open_balance_complete=false if balance check is incomplete or throws', async () => {
    selectsByTable['invoices as i'] = [[paidInvoiceRow()]];
    OpenBalance.openBalanceSummary.mockResolvedValueOnce({ total: 120, count: 1, complete: true });
    const [owed] = await attachRecentPaidZelleHints([parkedNotice()], { database: makeDbMock() });
    expect(owed.recent_paid_zelle).toMatchObject({ open_balance_cents: 12000, open_invoice_count: 1, open_balance_complete: true });

    selectsByTable['invoices as i'] = [[paidInvoiceRow()]];
    OpenBalance.openBalanceSummary.mockResolvedValueOnce({ total: 0, count: 0, complete: false });
    const [incomplete] = await attachRecentPaidZelleHints([parkedNotice()], { database: makeDbMock() });
    expect(incomplete.recent_paid_zelle).toMatchObject({ open_balance_cents: null, open_balance_complete: false });

    selectsByTable['invoices as i'] = [[paidInvoiceRow()]];
    OpenBalance.openBalanceSummary.mockRejectedValueOnce(new Error('payer lookup error'));
    const [errored] = await attachRecentPaidZelleHints([parkedNotice()], { database: makeDbMock() });
    expect(errored.recent_paid_zelle).toMatchObject({ open_balance_cents: null, open_balance_complete: false });
  });
});

describe('enrichParkedNotices & listParkedZelleReviewSummary', () => {
  test('enrichParkedNotices degrades hint lookup errors cleanly while still filtering candidates fail-closed', async () => {
    const failingDb = makeDbMock();
    failingDb.mockImplementation((table) => {
      if (table === 'invoices as i') throw new Error('hint query error');
      return makeDbMock()(table);
    });
    const out = await enrichParkedNotices([parkedNotice()], { database: failingDb });
    expect(out[0].recent_paid_zelle).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('recent paid Zelle hint lookup failed'));
  });

  test('listParkedZelleReviewSummary classifies full parked set before applying display limit so older silent personal transfers never crowd out actionable rows', async () => {
    const now = new Date('2026-12-19T10:00:00.000Z').getTime();
    const mockDb = makeDbMock();
    selectsByTable.inbound_payment_notices = [[
      parkedNotice({ id: 'n-personal-1', park_reason: 'no_match', payer_name: 'Family One', amount_cents: 5000, candidates: [], created_at: '2026-12-01T10:00:00.000Z' }),
      parkedNotice({ id: 'n-personal-2', park_reason: 'no_match', payer_name: 'Family Two', amount_cents: 6000, candidates: [], created_at: '2026-12-01T11:00:00.000Z' }),
      parkedNotice({ id: 'n-stale', park_reason: 'stale_notice', payer_name: 'Pat Doe', amount_cents: 35000, candidates: [], created_at: '2026-12-02T10:00:00.000Z' }),
      parkedNotice({ id: 'n-tip-nomatch', park_reason: 'no_match', payer_name: 'Pat Doe', amount_cents: 35000, candidates: [], created_at: '2026-12-15T10:00:00.000Z' }),
    ]];
    selectsByTable['invoices as i'] = [[paidInvoiceRow()]];

    const summary = await listParkedZelleReviewSummary({ now, database: mockDb, limit: 1 });
    expect(summary.totalParked).toBe(4);
    expect(summary.silentUnlinkedCount).toBe(2);
    expect(summary.actionableTotal).toBe(2);
    expect(summary.actionableTruncated).toBe(true);
    expect(summary.scanTruncated).toBe(false);
    expect(summary.complete).toBe(true);
    expect(summary.actionable.map((a) => ({ id: a.id, daysParked: a.daysParked, hasHint: Boolean(a.recentPaidZelle) }))).toEqual([
      { id: 'n-stale', daysParked: 17, hasHint: true },
    ]);
  });

  test('ambiguous notice still contributes to competing-invoice count for another uniquely matched notice, and filtered stale no_match notices stay actionable', async () => {
    // Two Pat Smiths have unlinked invoices (UUID_1 on Nov 21, UUID_2 on Nov 20).
    // Notice A (Pat Smith, Nov 21) is ambiguous across both; Notice B (Sam Smith, Nov 21,
    // matching UUID_1 only because UUID_2 is a different surname) uniquely matches UUID_1
    // and must see competing_parked_count=2 because Notice A could also explain UUID_1.
    selectsByTable['invoices as i'] = [[
      paidInvoiceRow({ id: UUID_1, customer_id: 'cust-1', customer_first_name: 'Pat', customer_last_name: 'Smith', paid_et_day: '2026-11-21', total: '250.00' }),
      paidInvoiceRow({ id: UUID_2, customer_id: 'cust-2', customer_first_name: 'Pat', customer_last_name: 'Smith', paid_et_day: '2026-11-21', total: '300.00' }),
    ]];
    const out = await attachRecentPaidZelleHints([
      parkedNotice({ id: 'n-ambig', payer_name: 'Pat Smith', amount_cents: 35000 }),
      parkedNotice({ id: 'n-unique', payer_name: 'Pat Smith', amount_cents: 25000 }),
    ], { database: makeDbMock() });
    expect(out[0].recent_paid_zelle).toMatchObject({ ambiguous: true });
    expect(out[1].recent_paid_zelle).toMatchObject({ ambiguous: false, multiple_parked_notices: true, competing_parked_count: 2 });

    // A no_match notice whose saved near-amount candidate was filtered out stays actionable.
    selectsByTable.inbound_payment_notices = [[
      parkedNotice({
        id: 'n-had-lead', park_reason: 'no_match', payer_name: 'Unknown Sender', amount_cents: 25000,
        candidates: [{ invoice_id: UUID_1, invoice_number: 'WPC-2026-0042', exact_amount: false }],
      }),
    ]];
    const summary = await listParkedZelleReviewSummary({ database: makeDbMock() });
    expect(summary.silentUnlinkedCount).toBe(0);
    expect(summary.actionable.map((a) => a.id)).toEqual(['n-had-lead']);
  });

  test('listParkedZelleReviewSummary fails closed on hint lookup error and reports scanTruncated when page bound is hit', async () => {
    const failingDb = makeDbMock();
    selectsByTable.inbound_payment_notices = [[
      parkedNotice({ id: 'n-1', park_reason: 'no_match', payer_name: 'Pat Doe', amount_cents: 35000, candidates: [] }),
    ]];
    failingDb.mockImplementation((table) => {
      if (table === 'invoices as i') throw new Error('paid invoice query down');
      return makeDbMock()(table);
    });
    await expect(listParkedZelleReviewSummary({ database: failingDb })).rejects.toThrow('paid invoice query down');

    selectsByTable.inbound_payment_notices = [
      [parkedNotice({ id: 'n-p1', park_reason: 'no_match', payer_name: 'Personal A', amount_cents: 1000, candidates: [] })],
    ];
    const trunc = await listParkedZelleReviewSummary({ database: makeDbMock(), pageSize: 1, maxPages: 1 });
    expect(trunc.scanTruncated).toBe(true);
    expect(trunc.complete).toBe(false);
  });

  test('attaches newly opened exact-amount payer-matching invoices to no_match notices for both GET and summary, paginating full pages without exposing personal transfers', async () => {
    // 1. Paginated full first page (25 unrelated invoices) -> second page has Pat Doe's newly opened invoice.
    const unrelatedPage = Array.from({ length: 25 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      customer_id: `cust-other-${i}`,
      customer_first_name: 'Other',
      customer_last_name: `Person${i}`,
      total: '250.00',
      created_at: `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z`,
    }));
    const patInv = {
      id: UUID_1, invoice_number: 'WPC-2026-0099', status: 'sent',
      customer_id: 'cust-pat', customer_first_name: 'Pat', customer_last_name: 'Doe',
      total: '250.00', credit_applied: '0', amount_paid: '0', created_at: '2026-12-02T00:00:00.000Z',
    };
    OpenBalance.openSelfPayInvoicesByIds.mockResolvedValueOnce([
      { id: UUID_2, invoice_number: 'WPC-2026-0098', status: 'sent', customer_id: 'cust-other', customer_first_name: 'Near', customer_last_name: 'Lead', total: '249.00', credit_applied: '0', amount_paid: '0' },
    ]);
    OpenBalance.openSelfPayInvoicesByAmountDue
      .mockResolvedValueOnce(unrelatedPage)
      .mockResolvedValueOnce([patInv]);
    OpenBalance.rowIsSelfPayDue.mockResolvedValueOnce(true);

    const [getOut, personalOut] = await filterLiveNoticeCandidates([
      parkedNotice({ id: 'n-prepaid-later-inv', park_reason: 'no_match', payer_name: 'Pat Doe', amount_cents: 25000, candidates: [{ invoice_id: UUID_2, exact_amount: false }] }),
      parkedNotice({ id: 'n-unrelated-amt', park_reason: 'no_match', payer_name: 'Family Friend', amount_cents: 25000, candidates: [] }),
    ], { database: makeDbMock() });
    expect(getOut.candidates).toHaveLength(2);
    expect(getOut.candidates[1]).toMatchObject({ invoice_id: UUID_1, invoice_number: 'WPC-2026-0099', exact_amount: true, name_match: true });
    expect(personalOut.candidates).toEqual([]);

    // 2. Truncation propagates both per-notice (GET) and on summary without exposing personal transfers.
    for (let p = 0; p < 4; p += 1) OpenBalance.openSelfPayInvoicesByAmountDue.mockResolvedValueOnce(unrelatedPage);
    const [cappedGet] = await filterLiveNoticeCandidates([
      parkedNotice({ id: 'n-personal-capped-get', park_reason: 'no_match', payer_name: 'Family Friend', amount_cents: 25000, candidates: [] }),
    ], { database: makeDbMock() });
    expect(cappedGet.live_match_truncated).toBe(true);

    selectsByTable.inbound_payment_notices = [[
      parkedNotice({ id: 'n-personal-capped', park_reason: 'no_match', payer_name: 'Family Friend', amount_cents: 25000, candidates: [] }),
    ]];
    for (let p = 0; p < 4; p += 1) OpenBalance.openSelfPayInvoicesByAmountDue.mockResolvedValueOnce(unrelatedPage);
    const capped = await listParkedZelleReviewSummary({ database: makeDbMock() });
    expect(capped.actionable).toEqual([]);
    expect(capped.silentUnlinkedCount).toBe(1);
    expect(capped.scanTruncated).toBe(true);
    expect(capped.complete).toBe(false);

    // 3. Fails closed if openSelfPayInvoicesByAmountDue throws.
    selectsByTable.inbound_payment_notices = [[
      parkedNotice({ id: 'n-err', park_reason: 'no_match', payer_name: 'Pat Doe', amount_cents: 25000, candidates: [] }),
    ]];
    OpenBalance.openSelfPayInvoicesByAmountDue.mockRejectedValueOnce(new Error('open lookup down'));
    await expect(listParkedZelleReviewSummary({ database: makeDbMock() })).rejects.toThrow('open lookup down');
  });
});
