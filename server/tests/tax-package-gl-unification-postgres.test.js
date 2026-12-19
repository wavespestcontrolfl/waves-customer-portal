'use strict';

// Real PostgreSQL transaction (rolled back): verifies Tax Package GL unification
// against live PostgreSQL SQL semantics:
//  1. Multi-level closing reversal chain (closing -> reversal -> reversal-of-reversal)
//     is excluded consistently by statements.getProfitAndLoss, queryGlCoverageInWindow,
//     and GL_REVENUE_BRIDGE_SQL.
//  2. getSalesTaxLiabilitySummary (Account 2100) filters out cash_only entries in both
//     opening and period queries so it reconciles penny-for-penny to the Accrual
//     Balance Sheet.
//  3. loadTaxPackageGlBundle executes cleanly inside a REPEATABLE READ, READ ONLY
//     snapshot when given a non-transaction connection.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { ensureSystemAccounts } = require('../services/accounting/coa-seed');
const { postJournalEntry, reverseJournalEntry } = require('../services/accounting/ledger');
const statements = require('../services/accounting/statements');
const { loadTaxPackageGlBundle, loadTaxPackagePnlAndGl } = require('../services/accounting/tax-package-gl');

jest.setTimeout(60000);
const OLD_GATE = process.env.GATE_ACCOUNTING_GL;

postgres('tax-package-gl real PostgreSQL invariants', () => {
  let database;
  let trx;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    trx = await database.transaction();
    await ensureSystemAccounts(trx);
  });

  afterEach(async () => {
    if (trx) await trx.rollback();
    if (OLD_GATE === undefined) delete process.env.GATE_ACCOUNTING_GL;
    else process.env.GATE_ACCOUNTING_GL = OLD_GATE;
  });

  afterAll(async () => {
    if (database) await database.destroy();
  });

  test('excludes multi-level closing reversal chains across P&L, coverage, and revenue bridge', async () => {
    // Use an isolated future year so any pre-existing seed rows cannot interfere.
    const { entry: revEntry } = await postJournalEntry({
      entryDate: '2032-06-15',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'import',
      reference: 'SQ-2032-06',
      memo: 'Prior-processor monthly summary (synthetic)',
      lines: [
        { accountCode: '1010', debitCents: 50000, creditCents: 0 },
        { accountCode: '4000', debitCents: 0, creditCents: 50000 },
      ],
    }, { conn: trx });
    expect(revEntry.id).toBeTruthy();

    // Closing entry zeroes out 4000 -> 3200 Retained Earnings.
    const { entry: closingEntry } = await postJournalEntry({
      entryDate: '2032-12-31',
      entryType: 'closing',
      basisScope: 'both',
      sourceType: 'period_close',
      memo: 'Synthetic year-end close',
      lines: [
        { accountCode: '4000', debitCents: 50000, creditCents: 0 },
        { accountCode: '3200', debitCents: 0, creditCents: 50000 },
      ],
    }, { conn: trx });

    // Depth-1 reversal of closing entry, then depth-2 reversal of that reversal.
    const { reversal: rev1 } = await reverseJournalEntry(closingEntry.id, {
      reversalDate: '2032-12-31',
      reason: 'Reopen synthetic year-end close',
      conn: trx,
    });
    const { reversal: rev2 } = await reverseJournalEntry(rev1.id, {
      reversalDate: '2032-12-31',
      reason: 'Re-apply synthetic year-end close',
      conn: trx,
    });
    expect(rev2.reverses_entry_id).toBe(rev1.id);

    const bundle = await loadTaxPackageGlBundle({
      conn: trx,
      from: '2032-01-01',
      to: '2032-12-31',
      legacyPnlData: { revenue: { total: 0 }, deductions: { total: 0 } },
      now: new Date('2032-12-31T17:00:00Z'),
    });

    // Without recursive closing-chain exclusion, rev2 would subtract $500 from revenue
    // and inflate cash_entry_count / latest_cash_date to 2032-12-31.
    expect(bundle.pnlCash.totals.revenue_cents).toBe(50000);
    expect(bundle.revenueBridge.prior_processor_cents).toBe(50000);
    expect(bundle.revenueBridge.unexplained_variance_cents).toBe(0);
    expect(bundle.coverage.cash_entry_count).toBe(1);
    expect(bundle.coverage.latest_cash_date).toBe('2032-06-15');
  });

  test('excludes cash_only entries from accrual sales-tax summary so it reconciles to Balance Sheet 2100', async () => {
    const baselineSt = await statements.getSalesTaxLiabilitySummary({
      from: '2033-01-01',
      to: '2033-12-31',
      conn: trx,
    });
    const baselineBs = await statements.getBalanceSheet({ asOf: '2033-12-31', conn: trx });
    const bs2100Before = (baselineBs.sections.current_liabilities || []).find((a) => a.code === '2100')?.amount_cents || 0;

    // Opening cash_only 2100 adjustment (must be excluded from accrual sales tax & accrual BS).
    await postJournalEntry({
      entryDate: '2032-12-20',
      entryType: 'adjusting',
      basisScope: 'cash_only',
      sourceType: 'manual',
      memo: 'Synthetic cash-only opening sales tax adjustment',
      lines: [
        { accountCode: '1010', debitCents: 1000, creditCents: 0 },
        { accountCode: '2100', debitCents: 0, creditCents: 1000 },
      ],
    }, { conn: trx });

    // Opening accrual ('both') taxable invoice.
    await postJournalEntry({
      entryDate: '2032-12-21',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'invoice',
      memo: 'Synthetic prior-year taxable invoice',
      lines: [
        { accountCode: '1100', debitCents: 10700, creditCents: 0 },
        { accountCode: '4000', debitCents: 0, creditCents: 10000 },
        { accountCode: '2100', debitCents: 0, creditCents: 700 },
      ],
    }, { conn: trx });

    // In-period accrual ('both') taxable invoice.
    await postJournalEntry({
      entryDate: '2033-06-10',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'invoice',
      memo: 'Synthetic in-period taxable invoice',
      lines: [
        { accountCode: '1100', debitCents: 21400, creditCents: 0 },
        { accountCode: '4000', debitCents: 0, creditCents: 20000 },
        { accountCode: '2100', debitCents: 0, creditCents: 1400 },
      ],
    }, { conn: trx });

    // In-period cash_only 2100 adjustment (must NOT affect DR-15 accrual liability).
    await postJournalEntry({
      entryDate: '2033-06-11',
      entryType: 'adjusting',
      basisScope: 'cash_only',
      sourceType: 'manual',
      memo: 'Synthetic cash-only in-period sales tax adjustment',
      lines: [
        { accountCode: '1010', debitCents: 2500, creditCents: 0 },
        { accountCode: '2100', debitCents: 0, creditCents: 2500 },
      ],
    }, { conn: trx });

    const bundle = await loadTaxPackageGlBundle({
      conn: trx,
      from: '2033-01-01',
      to: '2033-12-31',
      legacyPnlData: { revenue: { total: 0 }, deductions: { total: 0 } },
      now: new Date('2033-12-31T17:00:00Z'),
    });

    expect(bundle.salesTax.opening_payable_cents - baselineSt.opening_payable_cents).toBe(700);
    expect(bundle.salesTax.tax_accrued_cents - baselineSt.tax_accrued_cents).toBe(1400);
    expect(bundle.salesTax.ending_payable_cents - baselineSt.ending_payable_cents).toBe(2100);

    const bs2100After = (bundle.balanceSheet.sections.current_liabilities || []).find((a) => a.code === '2100')?.amount_cents || 0;
    expect(bs2100After - bs2100Before).toBe(2100);
    expect(bundle.salesTax.ending_payable_cents).toBe(bs2100After);
  });

  test('preserves reinstated payment revenue and DR-15 remittance classification across depth-2 reversals', async () => {
    // 1. Reinstated payment (payment -> reversal -> reversal-of-reversal) must keep $100 cash revenue.
    const { entry: pay } = await postJournalEntry({
      entryDate: '2034-04-10',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'payment',
      memo: 'Synthetic customer check payment',
      lines: [
        { accountCode: '1010', debitCents: 10000, creditCents: 0 },
        { accountCode: '1100', debitCents: 0, creditCents: 10000 },
      ],
    }, { conn: trx });
    const { reversal: payRev1 } = await reverseJournalEntry(pay.id, {
      reversalDate: '2034-04-11',
      reason: 'Synthetic payment reversal',
      conn: trx,
    });
    await reverseJournalEntry(payRev1.id, {
      reversalDate: '2034-04-12',
      reason: 'Synthetic payment reinstatement',
      conn: trx,
    });

    // 2. Accrued $100 sales tax + $100 DR-15 remittance reversed twice must report $100 accrued & $100 remitted.
    await postJournalEntry({
      entryDate: '2034-05-01',
      entryType: 'operational',
      basisScope: 'accrual_only',
      sourceType: 'invoice',
      memo: 'Synthetic taxable commercial invoice',
      lines: [
        { accountCode: '1100', debitCents: 110000, creditCents: 0 },
        { accountCode: '4000', debitCents: 0, creditCents: 100000 },
        { accountCode: '2100', debitCents: 0, creditCents: 10000 },
      ],
    }, { conn: trx });
    const { entry: remit } = await postJournalEntry({
      entryDate: '2034-05-20',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'sales_tax_remittance',
      idempotencyKey: 'tax-remit:synthetic-2034-05',
      memo: 'Synthetic FL DR-15 remittance',
      lines: [
        { accountCode: '2100', debitCents: 10000, creditCents: 0 },
        { accountCode: '1010', debitCents: 0, creditCents: 10000 },
      ],
    }, { conn: trx });
    const { reversal: remitRev1 } = await reverseJournalEntry(remit.id, {
      reversalDate: '2034-05-21',
      reason: 'Synthetic remittance reversal',
      conn: trx,
    });
    await reverseJournalEntry(remitRev1.id, {
      reversalDate: '2034-05-22',
      reason: 'Synthetic remittance reinstatement',
      conn: trx,
    });

    const bundle = await loadTaxPackageGlBundle({
      conn: trx,
      from: '2034-01-01',
      to: '2034-12-31',
      legacyPnlData: { revenue: { total: 100 }, deductions: { total: 0 } },
      now: new Date('2034-12-31T17:00:00Z'),
    });

    expect(bundle.pnlCash.totals.revenue_cents).toBe(10000);
    expect(bundle.salesTax.tax_accrued_cents).toBe(10000);
    expect(bundle.salesTax.tax_remitted_cents).toBe(10000);
    expect(bundle.salesTax.ending_payable_cents).toBe(bundle.salesTax.opening_payable_cents);
  });

  test('strips sales tax on reinstated taxable invoices and keeps reinstated payroll disbursements in cash P&L', async () => {
    const invRef = '00000000-0000-4000-8000-000000002035';
    const { entry: inv } = await postJournalEntry({
      entryDate: '2035-03-01',
      entryType: 'operational',
      basisScope: 'accrual_only',
      sourceType: 'invoice',
      sourceId: invRef,
      memo: 'Synthetic taxable invoice ($100 + $7 FL tax)',
      lines: [
        { accountCode: '1100', debitCents: 10700, creditCents: 0, invoiceRef: invRef },
        { accountCode: '4000', debitCents: 0, creditCents: 10000, invoiceRef: invRef },
        { accountCode: '2100', debitCents: 0, creditCents: 700, invoiceRef: invRef },
      ],
    }, { conn: trx });
    const { reversal: invRev1 } = await reverseJournalEntry(inv.id, {
      reversalDate: '2035-03-02',
      reason: 'Synthetic invoice reversal',
      conn: trx,
    });
    await reverseJournalEntry(invRev1.id, {
      reversalDate: '2035-03-03',
      reason: 'Synthetic invoice reinstatement',
      conn: trx,
    });
    await postJournalEntry({
      entryDate: '2035-03-05',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'payment',
      memo: 'Synthetic payment of reinstated taxable invoice',
      lines: [
        { accountCode: '1010', debitCents: 10700, creditCents: 0 },
        { accountCode: '1100', debitCents: 0, creditCents: 10700, invoiceRef: invRef },
      ],
    }, { conn: trx });

    // Reinstated payroll remittance ($100 net pay) must still count as $100 cash expense.
    await postJournalEntry({
      entryDate: '2035-03-10',
      entryType: 'operational',
      basisScope: 'accrual_only',
      sourceType: 'payroll_run',
      memo: 'Synthetic payroll run',
      lines: [
        { accountCode: '5100', debitCents: 10000, creditCents: 0 },
        { accountCode: '2290', debitCents: 0, creditCents: 10000 },
      ],
    }, { conn: trx });
    const { entry: settle } = await postJournalEntry({
      entryDate: '2035-03-12',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'payroll_remittance',
      memo: 'Synthetic payroll disbursement',
      lines: [
        { accountCode: '2290', debitCents: 10000, creditCents: 0 },
        { accountCode: '1010', debitCents: 0, creditCents: 10000 },
      ],
    }, { conn: trx });
    const { reversal: settleRev1 } = await reverseJournalEntry(settle.id, {
      reversalDate: '2035-03-13',
      reason: 'Synthetic payroll settlement reversal',
      conn: trx,
    });
    await reverseJournalEntry(settleRev1.id, {
      reversalDate: '2035-03-14',
      reason: 'Synthetic payroll settlement reinstatement',
      conn: trx,
    });

    const bundle = await loadTaxPackageGlBundle({
      conn: trx,
      from: '2035-01-01',
      to: '2035-12-31',
      legacyPnlData: { revenue: { total: 100 }, deductions: { total: 0 } },
      now: new Date('2035-12-31T17:00:00Z'),
    });

    // Without recursive invoice/payroll root resolution, revenue would be $107 (tax miscounted)
    // and cash-basis COGS/payroll expense would be $0 instead of $100.
    expect(bundle.pnlCash.totals.revenue_cents).toBe(10000);
    expect(bundle.pnlCash.totals.cogs_cents + bundle.pnlCash.totals.operating_expenses_cents).toBe(10000);
    expect(bundle.pnlCash.totals.net_income_cents).toBe(0);
  });

  test('preserves optional-table 42P01 fallbacks inside loadTaxPackagePnlAndGl without aborting GL snapshot', async () => {
    await postJournalEntry({
      entryDate: '2036-06-01',
      entryType: 'operational',
      basisScope: 'both',
      sourceType: 'import',
      reference: 'SQ-2036-06',
      memo: 'Synthetic prior-processor entry',
      lines: [
        { accountCode: '1010', debitCents: 20000, creditCents: 0 },
        { accountCode: '4000', debitCents: 0, creditCents: 20000 },
      ],
    }, { conn: trx });

    // Simulate a partially migrated dev DB where buildPnlReport catches 42P01 on a missing table
    // and then runs a subsequent query (which hits 25P02 inside a transaction, forcing fallback).
    let calls = 0;
    const simulatedPartialDbBuilder = async (dbh) => {
      calls += 1;
      try {
        await dbh.raw('SELECT 1 FROM nonexistent_dev_optional_table_2036');
      } catch (e) {
        if (e?.code !== '42P01') throw e;
      }
      // Second query fails with 25P02 inside a transaction if not isolated, succeeding on fallback.
      await dbh.raw('SELECT 1');
      return { revenue: { total: 0 }, deductions: { total: 0 } };
    };

    // Case 1: builder hits 25P02 inside transaction -> savepoint rolls back and outer fallback succeeds.
    const res = await loadTaxPackagePnlAndGl({
      conn: trx,
      from: '2036-01-01',
      to: '2036-12-31',
      buildPnlReport: async (dbh) => {
        if (dbh === trx && calls === 0) return simulatedPartialDbBuilder(dbh);
        return { revenue: { total: 50 }, deductions: { total: 0 } };
      },
      now: new Date('2036-12-31T17:00:00Z'),
    });
    expect(res.pnlData.revenue.total).toBe(50);
    expect(res.glBundle.pnlCash.totals.revenue_cents).toBe(20000);

    // Case 2: verify trx is STILL healthy (not aborted 25P02) after savepoint rollback!
    const alive = await trx.raw('SELECT 1 AS ok');
    expect(Number(alive.rows[0].ok)).toBe(1);
  });

  test('executes repeatable-read read-only transaction cleanly against a pool connection', async () => {
    const out = await loadTaxPackageGlBundle({
      conn: database,
      from: '2039-01-01',
      to: '2039-12-31',
      legacyPnlData: { revenue: { total: 0 }, deductions: { total: 0 } },
    });
    expect(out).toBeNull();
  });
});
