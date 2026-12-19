/**
 * Nightly GL sync + monthly close packet & GET /api/admin/accounting/reports/monthly-packet.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockSyncSubledgers = jest.fn();
const mockGetProfitAndLoss = jest.fn();
const mockGetSalesTax = jest.fn();
const mockGetTrialBalance = jest.fn();
const mockGetArIntegrity = jest.fn().mockResolvedValue({ negative_customer_ar: [], overpaid_invoices: [] });
const mockRaiseAdminAlert = jest.fn();
const mockGetPlaidSnapshots = jest.fn().mockResolvedValue({ as_of: '2026-12-01', accounts: [], unavailable: [] });
const mockHasTable = jest.fn().mockResolvedValue(true);
let mockUnreviewedCount = 3;
let bankWhereRawCalls = [];

const mockDb = jest.fn((table) => {
  if (table === 'bank_transactions') {
    const chain = {
      where: jest.fn(() => chain),
      whereRaw: jest.fn((sql) => { bankWhereRawCalls.push(sql); return chain; }),
      count: jest.fn(() => chain),
      first: jest.fn(async () => ({ n: String(mockUnreviewedCount) })),
    };
    return chain;
  }
  throw new Error(`Unexpected table ${table}`);
});
mockDb.schema = { hasTable: mockHasTable };

jest.mock('../models/db', () => mockDb);
jest.mock('../services/accounting/sync-bridge', () => ({
  syncSubledgersToGl: (...args) => mockSyncSubledgers(...args),
}));
jest.mock('../services/accounting/statements', () => ({
  getProfitAndLoss: (...args) => mockGetProfitAndLoss(...args),
  getSalesTaxLiabilitySummary: (...args) => mockGetSalesTax(...args),
  getTrialBalance: (...args) => mockGetTrialBalance(...args),
  getArIntegritySummary: (...args) => mockGetArIntegrity(...args),
}));
jest.mock('../services/accounting/plaid-reconcile', () => ({
  getPlaidReconciliationSnapshots: (...args) => mockGetPlaidSnapshots(...args),
}));
jest.mock('../services/admin-alert-compose', () => ({
  raiseAdminAlert: (...args) => mockRaiseAdminAlert(...args),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'tech-admin-1'; req.techRole = 'admin'; next(); },
  requireAdmin: (_req, _res, next) => next(),
}));

const express = require('express');
const {
  runNightlyGlSync,
  buildMonthlyClosePacket,
  runMonthlyClosePacket,
  _private,
} = require('../services/accounting/nightly-sync-and-packet');
const accountingRouter = require('../routes/admin-accounting');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/accounting', accountingRouter);
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_ACCOUNTING_GL;
  mockUnreviewedCount = 3;
  bankWhereRawCalls = [];
  mockHasTable.mockResolvedValue(true);
  mockSyncSubledgers.mockResolvedValue({ posted: 12 });
  mockGetProfitAndLoss.mockResolvedValue({ netIncomeCents: 250000 });
  mockGetSalesTax.mockResolvedValue({ ending_payable_cents: 42000 });
  mockGetTrialBalance.mockResolvedValue({
    rows: [{ code: '1050', debit_balance_cents: 1500, credit_balance_cents: 0 }],
  });
  mockGetArIntegrity.mockResolvedValue({ negative_customer_ar: [], overpaid_invoices: [] });
  mockRaiseAdminAlert.mockResolvedValue({ id: 'alert-1' });
});

describe('runNightlyGlSync', () => {
  test('skips cleanly when GATE_ACCOUNTING_GL is off', async () => {
    process.env.GATE_ACCOUNTING_GL = '0';
    expect(await runNightlyGlSync({ now: new Date('2026-11-29T07:35:00Z') })).toEqual({ skipped: true, reason: 'gate_off' });
    expect(mockSyncSubledgers).not.toHaveBeenCalled();
  });

  test('syncs rolling 45-day window ending today ET when gate is live', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    const res = await runNightlyGlSync({ now: new Date('2026-11-29T07:35:00Z') });
    expect(res).toEqual({
      skipped: false,
      fromDate: '2026-10-15',
      toDate: '2026-11-29',
      sync: { posted: 12 },
    });
    expect(mockSyncSubledgers).toHaveBeenCalledWith({
      fromDate: '2026-10-15',
      toDate: '2026-11-29',
      dryRun: false,
      actorId: null,
      conn: mockDb,
    });
  });

  test('throws when any GL sync bucket returns posting errors so job health does not record success', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    mockSyncSubledgers.mockResolvedValueOnce({
      invoices: { posted: 1, errors: [{ idempotencyKey: 'inv-1', message: 'constraint error' }] },
      payments: { posted: 0, errors: [] },
    });
    await expect(runNightlyGlSync({ now: new Date('2026-11-29T07:35:00Z') }))
      .rejects.toThrow('Nightly GL sync failed with 1 posting error(s): invoices: constraint error');
  });
});

describe('buildMonthlyClosePacket & runMonthlyClosePacket', () => {
  test('previousMonthRange handles January wraparound', () => {
    expect(_private.previousMonthRange(new Date('2026-01-01T12:22:00Z'))).toEqual({
      month: '2025-12',
      from: '2025-12-01',
      to: '2025-12-31',
    });
  });

  test('builds pure-SQL close packet with accrual/cash P&L, DR-15, Stripe clearing check, Plaid drift check, and unreviewed bank count', async () => {
    mockGetSalesTax.mockResolvedValueOnce({ ending_payable_cents: -500 });
    mockGetPlaidSnapshots.mockResolvedValueOnce({
      as_of: '2026-12-01',
      accounts: [
        { code: '1010', name: 'Capital One Operating Checking', plaid_balance_cents: 1697403, drift_cents: 2500, partial_feed: false },
        { code: '2000', name: 'Business Credit Cards', plaid_balance_cents: 140016, drift_cents: 117820, partial_feed: true },
      ],
      unavailable: [],
    });
    const packet = await buildMonthlyClosePacket({ now: new Date('2026-12-01T12:22:00Z') });
    expect(packet.month).toBe('2026-11');
    expect(packet.from).toBe('2026-11-01');
    expect(packet.to).toBe('2026-11-30');
    expect(packet.stripeClearing).toEqual({ code: '1050', balanceCents: 1500, cleared: false });
    expect(packet.unreviewedBankCount).toBe(3);
    expect(packet.exceptions).toEqual([
      'Stripe Clearing (1050) has an open balance of $15.00',
      '3 bank transactions still unreviewed in Tax Inbox',
      'Florida sales tax payable shows a negative ending balance',
      'Capital One Operating Checking (1010) differs from live Plaid balance by $25.00',
    ]);
    expect(mockGetProfitAndLoss).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30', basis: 'accrual', conn: mockDb });
    expect(mockGetProfitAndLoss).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30', basis: 'cash', conn: mockDb });
    expect(mockGetSalesTax).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30', conn: mockDb });
    expect(mockGetTrialBalance).toHaveBeenCalledWith({ asOf: '2026-11-30', conn: mockDb });
    expect(bankWhereRawCalls.some((sql) => sql.includes('later'))).toBe(true);
    expect(bankWhereRawCalls.some((sql) => sql.includes('income'))).toBe(true);
  });

  test('runMonthlyClosePacket raises one idempotent monthly-close-packet bell when live', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    mockUnreviewedCount = 0;
    mockGetTrialBalance.mockResolvedValue({ rows: [] });

    const out = await runMonthlyClosePacket({ month: '2026-11', now: new Date('2026-12-01T12:22:00Z') });
    expect(out.skipped).toBe(false);
    expect(out.packet.exceptions).toEqual([]);
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'tax',
      expect.objectContaining({
        area: 'Billing',
        action: 'review Nov 2026 close packet',
        link: '/admin/accounting?tab=reports&report=monthly-packet&month=2026-11',
      }),
      expect.objectContaining({
        dedupeKey: 'monthly-close-packet:2026-11',
        dedupeOpenOnly: false,
        bellDefault: true,
      }),
    );
    const [cat, spec] = mockRaiseAdminAlert.mock.calls[0];
    expect(require('../services/admin-alert-retention').KEEP_UNTIL_SETTLED_CATEGORIES).toContain(cat);
    expect(() => jest.requireActual('../services/admin-alert-compose').composeAdminAlert(spec)).not.toThrow();
  });

  test('runNightlyGlSync raises an admin alert when late entries shift out of closed/reconciled periods', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    mockSyncSubledgers.mockResolvedValueOnce({
      invoices: { posted: 1, errors: [] },
      shifted_entries: [
        { bucket: 'expenses', idempotencyKey: 'expense:e1', originalDate: '2026-11-29', postedDate: '2026-12-02', reason: 'soft_closed_and_reconciled' },
      ],
    });
    const out = await runNightlyGlSync({ now: new Date('2026-12-19T12:00:00Z'), conn: {} });
    expect(out.skipped).toBe(false);
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'tax',
      expect.objectContaining({
        area: 'Billing',
        action: 'review 1 late GL entry shifted into open period',
        link: '/admin/accounting?tab=journal',
      }),
      expect.objectContaining({
        dedupeKey: 'gl-sync-shifted:2026-12-19',
        bellDefault: true,
      }),
    );
    const [cat, spec] = mockRaiseAdminAlert.mock.calls[0];
    expect(require('../services/admin-alert-retention').KEEP_UNTIL_SETTLED_CATEGORIES).toContain(cat);
    expect(() => jest.requireActual('../services/admin-alert-compose').composeAdminAlert(spec)).not.toThrow();

    // Still alerts on committed shifted entries even when an unrelated bucket reports a posting error
    mockRaiseAdminAlert.mockClear();
    mockSyncSubledgers.mockResolvedValueOnce({
      invoices: { posted: 0, errors: [{ idempotencyKey: 'invoice:i1', message: 'period locked' }] },
      shifted_entries: [
        { bucket: 'expenses', idempotencyKey: 'expense:e2', originalDate: '2026-11-30', postedDate: '2026-12-02', reason: 'soft_closed_period' },
      ],
    });
    await expect(runNightlyGlSync({ now: new Date('2026-12-19T12:00:00Z'), conn: {} }))
      .rejects.toThrow(/Nightly GL sync failed/);
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('GET /api/admin/accounting/reports/monthly-packet returns packet or 400 on invalid month', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    await withServer(async (baseUrl) => {
      const bad = await fetch(`${baseUrl}/api/admin/accounting/reports/monthly-packet?month=bad`);
      expect(bad.status).toBe(400);

      const good = await fetch(`${baseUrl}/api/admin/accounting/reports/monthly-packet?month=2026-10`);
      expect(good.status).toBe(200);
      const body = await good.json();
      expect(body.month).toBe('2026-10');
      expect(body.to).toBe('2026-10-31');
    });
  });
});
