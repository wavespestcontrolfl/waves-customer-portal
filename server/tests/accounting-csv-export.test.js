'use strict';

/**
 * General Ledger CSV export serializers & route tests (PR 2A):
 *  - Formula-injection escaping (`= + - @`) via shared `csvRow`.
 *  - Masked TIN (`***-**-XXXX`) on 1099 CSV exports (never raw TINs).
 *  - Supported report types (`pnl`, `balance-sheet`, `trial-balance`, `cash-flow`,
 *    `sales-tax`, `1099`, `journal-entries`) and 400 rejection on unsupported types.
 */

const {
  maskTinLast4,
  glPnlToCsv,
  glBalanceSheetToCsv,
  glTrialBalanceToCsv,
  glCashFlowToCsv,
  glSalesTaxToCsv,
  gl1099ToCsv,
  glDetailLinesToCsv,
  queryGlDetailLines,
  exportAccountingReportCsv,
} = require('../services/accounting/csv-export');

describe('accounting/csv-export serializers', () => {
  test('glPnlToCsv formats cash/accrual statements and escapes spreadsheet formulas', () => {
    const csv = glPnlToCsv({
      basis: 'cash',
      from: '2026-01-01',
      to: '2026-12-31',
      sections: {
        revenue: [{ code: '4000', name: '=HYPERLINK("bad")', schedule_c_line: '1', deductible_pct: 100, amount_cents: 125000 }],
        cogs: [{ code: '5200', name: 'Chemicals', schedule_c_line: '22', deductible_pct: 100, amount_cents: 25000 }],
        expenses: [{ code: '6350', name: 'Software', schedule_c_line: '27a', deductible_pct: 100, amount_cents: 10000 }],
      },
      totals: {
        revenue_cents: 125000,
        cogs_cents: 25000,
        gross_profit_cents: 100000,
        gross_margin_pct: 80,
        operating_expenses_cents: 10000,
        ebitda_cents: 90000,
        net_income_cents: 90000,
        net_margin_pct: 72,
      },
    });
    expect(csv).toContain('Cash Basis,2026-01-01 to 2026-12-31');
    expect(csv).toContain('"\'=HYPERLINK(""bad"")"');
    expect(csv).toContain('Net Income,,,,72%,900.00');
  });

  test('gl1099ToCsv masks TINs strictly to ***-**-XXXX', () => {
    expect(maskTinLast4('1234')).toBe('***-**-1234');
    expect(maskTinLast4('99-1124472')).toBe('***-**-4472');
    expect(maskTinLast4('')).toBe('');

    const csv = gl1099ToCsv({
      year: 2026,
      threshold_cents: 200000,
      vendors: [{
        display_name: 'Sample Vendor LLC',
        legal_name: 'Sample Vendor Legal LLC',
        entity_type: 'llc',
        tin_last4: '5678',
        w9_on_file: true,
        payment_count: 4,
        total_paid_cents: 350000,
        excluded_1099k_cents: 0,
        filing_required: true,
      }],
    });
    expect(csv).toContain('***-**-5678');
    expect(csv).toContain('Sample Vendor LLC,Sample Vendor Legal LLC,llc,***-**-5678,Yes,4,3500.00,0.00,Yes');
  });

  test('glBalanceSheetToCsv, glTrialBalanceToCsv, glCashFlowToCsv, glSalesTaxToCsv, and glDetailLinesToCsv emit expected totals', () => {
    const bs = glBalanceSheetToCsv({
      as_of: '2026-12-19',
      sections: {
        current_assets: [{ code: '1010', name: 'Checking', amount_cents: 100000 }],
        fixed_assets: [],
        other_assets: [],
        current_liabilities: [{ code: '2100', name: 'FL Sales Tax Payable', amount_cents: 5000 }],
        long_term_liabilities: [],
        equity: [{ code: '3000', name: 'Owner Equity', amount_cents: 95000 }],
      },
      totals: {
        balanced: true,
        current_assets_cents: 100000,
        fixed_assets_net_cents: 0,
        total_assets_cents: 100000,
        current_liabilities_cents: 5000,
        total_liabilities_cents: 5000,
        net_income_cents: 0,
        total_equity_cents: 95000,
        liabilities_and_equity_cents: 100000,
      },
    });
    expect(bs).toContain('TOTAL ASSETS,,,1000.00');
    expect(bs).toContain('TOTAL LIABILITIES & EQUITY,,,1000.00');

    const tb = glTrialBalanceToCsv({
      as_of: '2026-12-19',
      balanced: true,
      rows: [{ code: '1010', name: 'Checking', account_type: 'asset', debit_balance_cents: 10000, credit_balance_cents: 0 }],
      total_debit_cents: 10000,
      total_credit_cents: 10000,
    });
    expect(tb).toContain('TOTALS,,,100.00,100.00');

    const cf = glCashFlowToCsv({
      from: '2026-01-01',
      to: '2026-12-19',
      operating: { net_income_cents: 50000, depreciation_addback_cents: 0, working_capital: [], total_cents: 50000 },
      investing: { items: [], total_cents: 0 },
      financing: { items: [], total_cents: 0 },
      summary: { reconciles_to_cash: true, net_cash_change_cents: 50000, beginning_cash_cents: 10000, ending_cash_cents: 60000 },
    });
    expect(cf).toContain('Summary,,Ending Cash & Clearing,600.00');

    const st = glSalesTaxToCsv({
      from: '2026-10-01',
      to: '2026-12-31',
      opening_payable_cents: 0,
      tax_accrued_cents: 1337,
      tax_reversed_on_refunds_cents: 1000,
      net_tax_due_for_period_cents: 337,
      tax_remitted_cents: 250,
      ending_payable_cents: 87,
    });
    expect(st).toContain('Less: Sales Tax Reversed on Refunds,-10.00');
    expect(st).toContain('Less: FL DOR Remittances Paid,-2.50');
    expect(st).not.toContain("'-10.00");
    expect(st).toContain('Ending Sales Tax Payable (2100),0.87');

    const lossPnl = glPnlToCsv({
      basis: 'cash',
      from: '2026-01-01',
      to: '2026-01-31',
      sections: { revenue: [], cogs: [], expenses: [{ code: '6350', name: '-DangerousLabel', schedule_c_line: '27a', deductible_pct: 100, amount_cents: 25000 }] },
      totals: { revenue_cents: 0, cogs_cents: 0, gross_profit_cents: 0, gross_margin_pct: 0, operating_expenses_cents: 25000, ebitda_cents: -25000, net_income_cents: -25000, net_margin_pct: -100 },
    });
    expect(lossPnl).toContain("Operating Expenses,6350,'-DangerousLabel,27a,100%,250.00");
    expect(lossPnl).toContain('Net Income,,,,-100%,-250.00');

    const unlinked1099 = gl1099ToCsv({
      year: 2026,
      threshold_cents: 200000,
      ready_for_filing: false,
      vendors: [],
      unlinked_contractor_count: 1,
      unlinked_contractor_cents: 300000,
      unlinked_contractor_entries: [
        { entry_number: 99, entry_date: '2026-06-15', memo: 'Subcontractor check', amount_cents: 300000 },
      ],
    });
    expect(unlinked1099).toContain('INCOMPLETE');
    expect(unlinked1099).toContain('WARNING: Unlinked Contractor Payments (Missing Vendor),1 entry(s),Total Unlinked,3000.00');
    expect(unlinked1099).toContain('99,2026-06-15,Subcontractor check,3000.00');

    const detail = glDetailLinesToCsv([
      { entry_number: 42, entry_date: '2026-12-01', entry_type: 'operational', source_type: 'payment', reference: 'ref-1', account_code: '1010', account_name: 'Checking', debit_cents: 11700, credit_cents: 0, entry_memo: '+Formula', line_memo: '' },
    ], { from: '2026-12-01', to: '2026-12-19' });
    expect(detail).toContain('42,2026-12-01,operational,payment,ref-1,1010,Checking,117.00,,\'+Formula,');
  });

  test('exportAccountingReportCsv rejects unsupported report types with 400', async () => {
    await expect(exportAccountingReportCsv({ reportType: 'unknown-type' }))
      .rejects.toMatchObject({ status: 400 });
  });

  test('queryGlDetailLines rejects inverted date range (from > to) and over-limit exports (>25,000 rows)', async () => {
    await expect(queryGlDetailLines({ from: '2026-12-31', to: '2026-01-01', conn: jest.fn() }))
      .rejects.toMatchObject({ status: 400 });

    const chain = {
      join: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue(new Array(25001).fill({})),
    };
    const fakeConn = jest.fn(() => chain);
    fakeConn.raw = jest.fn((sql) => sql);

    await expect(queryGlDetailLines({ from: '2026-01-01', to: '2026-12-31', conn: fakeConn }))
      .rejects.toMatchObject({ status: 400 });
  });
});
