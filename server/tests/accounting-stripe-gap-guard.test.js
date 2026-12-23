'use strict';

/**
 * Stripe Gap-Payment Guard & A/R Integrity Monitoring Tests (PR 1A):
 *  1. Shared `stripe-gap-guard` excludes off-Stripe manual final tenders (check, cash,
 *     Zelle, Venmo, PayPal, other) while NEVER dropping valid Stripe methods (card,
 *     card_present Tap to Pay, us_bank_account, apple_pay) or Stripe balance settlements
 *     following a manual partial payment (`payment_recorded_by` non-null).
 *  2. Sibling payment checks ignore earlier disputed Stripe charges (different PI) and
 *     deduct partial non-Stripe payments so only the remaining Stripe balance is recovered.
 *  3. `getArIntegritySummary` accounts for dispute / dispute_reversal lines when checking
 *     overpaid invoices, and Monthly Close Packet fails loud if the A/R check errors.
 */

const {
  isOffStripeSettledInvoice,
  applyGenuineStripeGapFilter,
  gapRemainingDueSql,
  inspectGapInvoiceUnderLock,
} = require('../services/accounting/stripe-gap-guard');
const { computeGapReceiptAmounts } = require('../services/accounting/sync-bridge');
const { getArIntegritySummary } = require('../services/accounting/statements');
const { _private: nightlyPrivate } = require('../services/accounting/nightly-sync-and-packet');

describe('stripe-gap-guard: off-Stripe settlement exclusions, partial payments, and disputes', () => {
  test('excludes check/zelle/cash/venmo/paypal/other final tenders while keeping Stripe Tap to Pay, ACH, and partial-manual + Stripe balance settlements', () => {
    expect(isOffStripeSettledInvoice({ payment_method: 'check', payment_recorded_by: null })).toBe(true);
    expect(isOffStripeSettledInvoice({ payment_method: 'zelle', payment_recorded_by: 'Adam' })).toBe(true);
    expect(isOffStripeSettledInvoice({ payment_method: 'paypal', payment_recorded_by: null })).toBe(true);
    expect(isOffStripeSettledInvoice({ payment_method: 'other', payment_recorded_by: null })).toBe(true);
    expect(isOffStripeSettledInvoice({ payment_method: 'card', archived_at: '2026-08-01T00:00:00Z' })).toBe(true);

    // Partial manual payment leaves payment_recorded_by stamped, then Stripe settles remaining balance with card: MUST NOT exclude!
    expect(isOffStripeSettledInvoice({ payment_method: 'card', payment_recorded_by: 'Adam' })).toBe(false);
    expect(isOffStripeSettledInvoice({ payment_method: 'card_present', payment_recorded_by: null })).toBe(false);
    expect(isOffStripeSettledInvoice({ payment_method: 'us_bank_account', payment_recorded_by: null })).toBe(false);
    expect(isOffStripeSettledInvoice({ payment_method: 'apple_pay', payment_recorded_by: null })).toBe(false);
    expect(isOffStripeSettledInvoice({ payment_method: null, payment_recorded_by: 'Adam' })).toBe(false);
  });

  test('applyGenuineStripeGapFilter emits NULL-safe IS DISTINCT FROM, non-Stripe-only sibling sum (ignoring disputed Stripe rows), and invoice_number boundary checks', () => {
    const rawClauses = [];
    const makeChain = () => {
      const c = {
        where: (...args) => {
          if (typeof args[0] === 'function') args[0].call(c, c);
          return c;
        },
        orWhere: (...args) => {
          if (typeof args[0] === 'function') args[0].call(c, c);
          return c;
        },
        whereIn: () => c,
        whereNull: () => c,
        whereNotNull: () => c,
        whereRaw: (sql, bindings) => { rawClauses.push({ sql, bindings }); return c; },
        orWhereRaw: (sql, bindings) => { rawClauses.push({ sql, bindings }); return c; },
        whereNotExists: (fn) => { fn.call(c); return c; },
        select: () => c,
        from: () => c,
      };
      return c;
    };
    const fakeConn = { raw: (sql) => sql };
    applyGenuineStripeGapFilter(makeChain(), fakeConn, { alias: 'i', hasPayments: true });

    const allSql = rawClauses.map((r) => r.sql).join('\n');
    expect(allSql).toMatch(/payment_method.*NOT IN/i);
    expect(allSql).not.toMatch(/payment_recorded_by.*IS NULL/i);
    expect(allSql).toMatch(/p\.stripe_payment_intent_id = i\.stripe_payment_intent_id/i);
    expect(allSql).toMatch(/p\.stripe_charge_id = i\.stripe_charge_id/i);
    // Exact PI/charge existence check must NOT exclude invoice_refund markers (prevents
    // bounced full-refund double counting across dashboard, P&L, tax export, and GL sync).
    const existsClauses = rawClauses.filter((r) => /p\.stripe_payment_intent_id|p\.stripe_charge_id/i.test(r.sql));
    expect(existsClauses.length).toBeGreaterThan(0);
    expect(rawClauses.some((r) => /p\.metadata->>'source'.*invoice_refund/i.test(r.sql))).toBe(false);
    expect(allSql).toMatch(/p_ns\.status IN \('paid', 'refunded'\)/i);
    expect(allSql).toMatch(/COALESCE\(p_ns\.processor,\s*''\)\s*IS DISTINCT FROM 'stripe'/i);
    expect(allSql).toMatch(/p_ns\.description = \('Invoice ' \|\| i\.invoice_number\)/i);
    expect(gapRemainingDueSql('i', { hasPayments: true })).toMatch(/GREATEST\(GREATEST\(i\.total - COALESCE\(i\.credit_applied, 0\), 0\) - COALESCE/i);
  });

  test('inspectGapInvoiceUnderLock skips off-Stripe final tenders & same-PI rows, and deducts partial non-Stripe payments from remaining balance', async () => {
    const mockConn = jest.fn();
    expect(await inspectGapInvoiceUnderLock(mockConn, {
      id: 'inv-1',
      payment_method: 'paypal',
      stripe_payment_intent_id: 'pi_abandoned',
    }, true)).toEqual({ skip: true, nonStripePaidCents: 0 });
    expect(mockConn).not.toHaveBeenCalled();

    // Case 2: exact PI or reconciled stripe_charge_id already exists -> skip
    let step = 0;
    const matchedCols = [];
    const makeConn = ({ exactPiRow, nonStripeTotal }) => {
      const c = {
        where: (a, b) => {
          if (typeof a === 'function') a.call(c, c);
          else if (typeof a === 'string') matchedCols.push([a, b]);
          return c;
        },
        orWhere: (a, b) => {
          if (typeof a === 'function') a.call(c, c);
          else if (typeof a === 'string') matchedCols.push([a, b]);
          return c;
        },
        whereIn: () => c,
        whereRaw: () => c,
        select: () => c,
        first: async () => {
          step += 1;
          return step === 1 ? exactPiRow : { total: nonStripeTotal };
        },
      };
      const conn = jest.fn(() => c);
      conn.raw = (sql) => sql;
      return conn;
    };

    step = 0;
    expect(await inspectGapInvoiceUnderLock(makeConn({ exactPiRow: { id: 'pmt-pi' }, nonStripeTotal: '0' }), {
      id: 'inv-2',
      payment_method: 'card',
      stripe_payment_intent_id: 'pi_real',
    }, true)).toEqual({ skip: true, nonStripePaidCents: 0 });

    // Case 2b: admin-payments-reconcile charge-only row (stripe_charge_id matches even when payment row has no PI) -> skip
    // Also proves bounced invoice_refund markers are NOT filtered out on the lock-time Stripe check.
    step = 0;
    matchedCols.length = 0;
    const rawFilters = [];
    const chargeConn = makeConn({ exactPiRow: { id: 'pmt-ch' }, nonStripeTotal: '0' });
    const origFn = chargeConn.getMockImplementation();
    chargeConn.mockImplementation(() => {
      const c = origFn();
      const origRaw = c.whereRaw;
      c.whereRaw = (sql) => { rawFilters.push(sql); return origRaw(sql); };
      return c;
    });
    expect(await inspectGapInvoiceUnderLock(chargeConn, {
      id: 'inv-2b',
      payment_method: 'card',
      stripe_payment_intent_id: 'pi_old',
      stripe_charge_id: 'ch_reconciled_123',
    }, true)).toEqual({ skip: true, nonStripePaidCents: 0 });
    expect(matchedCols).toContainEqual(['p.stripe_charge_id', 'ch_reconciled_123']);
    expect(rawFilters.some((s) => /invoice_refund/i.test(s))).toBe(false);

    // Case 3: $50 partial manual check payment + $150 Stripe balance on $200 invoice -> recover $150 only!
    step = 0;
    const partialRes = await inspectGapInvoiceUnderLock(makeConn({ exactPiRow: null, nonStripeTotal: '50.00' }), {
      id: 'inv-3',
      invoice_number: 'WPC-2026-0888',
      customer_id: 'cust-1',
      payment_method: 'card',
      payment_recorded_by: 'Adam',
      stripe_payment_intent_id: 'pi_remaining',
    }, true);
    expect(partialRes).toEqual({ skip: false, nonStripePaidCents: 5000 });
    expect(computeGapReceiptAmounts({ subtotal: '200.00', total: '200.00', credit_applied: '0' }, partialRes.nonStripePaidCents))
      .toEqual({ grossCents: 15000, surchargeCents: 0 });

    // Case 4: full $200 manual check already recorded -> remaining = $0 (skipped by buildEntry)
    expect(computeGapReceiptAmounts({ subtotal: '200.00', total: '200.00', credit_applied: '0' }, 20000))
      .toEqual({ grossCents: 0, surchargeCents: 0 });
  });
});

describe('A/R integrity monitoring (dispute-aware overpayment, recursive reversal chain & fail-loud unavailable check)', () => {
  test('getArIntegritySummary resolves recursive reversal chains, checks invoice posting across all accounts, and flags negative A/R & overpayments', async () => {
    const rawSqls = [];
    const makeChain = (table) => {
      const c = {
        join: () => c, leftJoin: () => c, where: () => c, whereNotNull: () => c,
        groupBy: () => c, havingRaw: () => c, orderByRaw: () => c,
        first: () => Promise.resolve(table === 'gl_accounts' ? { id: 'acct-1100' } : null),
        select: () => Promise.resolve([{ customer_id: 'cust-neg-1', balance_cents: '-11700' }]),
      };
      return c;
    };
    const fakeConn = (table) => makeChain(table);
    fakeConn.raw = (sql) => {
      rawSqls.push(String(sql));
      if (String(sql).includes('WITH RECURSIVE entry_roots')) {
        return Promise.resolve({
          rows: [
            { invoice_ref: 'inv-overpaid', billed_cents: '11700', credited_cents: '23400', has_invoice_posting: true },
            { invoice_ref: 'inv-fully-credited-unexpected-receipt', billed_cents: '0', credited_cents: '9500', has_invoice_posting: true },
            { invoice_ref: 'inv-ok-after-reinstatement', billed_cents: '11700', credited_cents: '11700', has_invoice_posting: true },
          ],
        });
      }
      return sql;
    };

    const summary = await getArIntegritySummary({ asOf: '2026-12-19', conn: fakeConn });
    const joined = rawSqls.join('\n');
    expect(joined).toMatch(/WITH RECURSIVE entry_roots/i);
    expect(joined).toMatch(/re\.root_source_type IN \('payment', 'dispute', 'dispute_reversal'\)/);
    expect(joined).toMatch(/EXISTS \(\s*SELECT 1 FROM gl_journal_entries ie/i);
    expect(summary.negative_customer_ar).toEqual([{ customer_id: 'cust-neg-1', balance_cents: -11700 }]);
    expect(summary.overpaid_invoices).toEqual([
      { invoice_ref: 'inv-overpaid', billed_cents: 11700, credited_cents: 23400, overpayment_cents: 11700 },
      { invoice_ref: 'inv-fully-credited-unexpected-receipt', billed_cents: 0, credited_cents: 9500, overpayment_cents: 9500 },
    ]);

    const exceptions = nightlyPrivate.collectCloseExceptions({
      ledgerGaps: { accounts: [], unposted_expenses: 0, stripe_gap_cents: 0 },
      unreviewedBankCount: 0,
      salesTax: { ending_payable_cents: 0 },
      arIntegrity: summary,
    });
    expect(exceptions).toEqual([
      '1 customer shows negative Accounts Receivable totaling -$117.00',
      '2 invoices have receipts exceeding billed total by $212.00',
    ]);
  });

  test('getArIntegritySummary reports unavailable when account 1100 is missing so close packet fails loud', async () => {
    const missingConn = () => ({ where: () => ({ first: async () => null }) });
    const summary = await getArIntegritySummary({ asOf: '2026-12-19', conn: missingConn });
    expect(summary.unavailable).toBe(true);
    expect(summary.error).toMatch(/1100/);
    const exceptions = nightlyPrivate.collectCloseExceptions({
      ledgerGaps: { accounts: [], unposted_expenses: 0, stripe_gap_cents: 0 },
      unreviewedBankCount: 0,
      salesTax: { ending_payable_cents: 0 },
      arIntegrity: summary,
    });
    expect(exceptions).toEqual([
      'Accounts Receivable integrity check failed — verify negative customer A/R and overpaid invoices manually before close',
    ]);
  });

  test('collectCloseExceptions never produces a clean close packet when the A/R integrity check fails', () => {
    const exceptions = nightlyPrivate.collectCloseExceptions({
      ledgerGaps: { accounts: [], unposted_expenses: 0, stripe_gap_cents: 0 },
      unreviewedBankCount: 0,
      salesTax: { ending_payable_cents: 0 },
      arIntegrity: { unavailable: true, error: 'db timeout', negative_customer_ar: [], overpaid_invoices: [] },
    });
    expect(exceptions).toEqual([
      'Accounts Receivable integrity check failed — verify negative customer A/R and overpaid invoices manually before close',
    ]);
  });
});
