'use strict';

/**
 * Closed/Reconciled Period Guard & Bounded Invoice Sync Anti-Join Tests (PR 1B):
 *  1. Direct `postJournalEntry` refuses soft-closed and reconciled periods (409) unless
 *     `allowSoftClosed: true` + non-empty `softClosedReason` are supplied.
 *  2. Automated sync (`autoShiftClosedPeriod: true`) shifts forward within the same tax
 *     year with `[Orig date YYYY-MM-DD]` memo, stays idempotent on repeat sync runs,
 *     refuses cross-year shifts (409 PERIOD_CLOSED_CROSS_YEAR), and NEVER overrides or
 *     shifts `locked` periods (409 PERIOD_LOCKED).
 *  3. `syncSubledgersToGl` dryRun reports `shifted_entries` for soft-closed/reconciled hits.
 *  4. `applySyncInvoicesWindow` includes the bounded portal-era anti-join (`>= 2026-04-15`)
 *     so unbooked invoices transitioning to sent/paid after their service_date ages out
 *     of the rolling 45-day window are caught without touching Square-era rows.
 */

const {
  appendOrigDateMemo,
  computeSameYearOpenDate,
  postJournalEntry,
} = require('../services/accounting/ledger');
const { applySyncInvoicesWindow } = require('../services/accounting/period-guard');
const { syncSubledgersToGl } = require('../services/accounting/sync-bridge');

const ACCT_CHECKING = '00000000-0000-4000-8000-000000001010';
const ACCT_EXPENSE = '00000000-0000-4000-8000-000000006350';

const BASE_ACCOUNTS = [
  { id: ACCT_CHECKING, code: '1010', name: 'Checking', account_type: 'asset', active: true },
  { id: ACCT_EXPENSE, code: '6350', name: 'Software', account_type: 'expense', active: true },
];

function makeFakeLedgerTrx({ periods = [], reconciliations = [], existingEntries = [] } = {}) {
  const insertedHeaders = [];
  const entries = [...existingEntries];
  const makeChain = (table) => {
    const state = { filters: [], eq: {} };
    const c = {
      where: (a, b, val) => {
        if (a && typeof a === 'object') Object.assign(state.eq, a);
        else if (typeof a === 'string' && val === undefined) state.eq[a] = b;
        else if (typeof a === 'string') state.filters.push([a, b, val]);
        return c;
      },
      whereIn: () => c,
      orWhereIn: () => c,
      join: () => c,
      leftJoin: () => c,
      orderBy: () => c,
      forUpdate: () => c,
      select: () => {
        const resolveRows = () => {
          if (table === 'gl_accounts') return BASE_ACCOUNTS;
          if (table === 'gl_periods') return periods;
          if (table === 'gl_reconciliations') return reconciliations;
          if (table === 'gl_journal_lines as l') {
            const target = entries.find((e) => e.id === state.eq['l.entry_id']);
            return target ? target.lines : [];
          }
          if (table === 'gl_journal_entries' && state.eq.id) {
            const hit = entries.find((e) => e.id === state.eq.id);
            return hit ? [hit] : [];
          }
          return [];
        };
        const p = Promise.resolve(resolveRows());
        p.first = () => Promise.resolve(resolveRows()[0] || null);
        return p;
      },
      first: () => {
        if (table === 'gl_periods') {
          const p = periods.find((r) => r.period_month === state.eq.period_month);
          return Promise.resolve(p || null);
        }
        if (table === 'gl_journal_entries') {
          if (state.eq.idempotency_key) {
            const hit = entries.find((e) => e.idempotency_key === state.eq.idempotency_key);
            return Promise.resolve(hit ? { id: hit.id } : null);
          }
          if (state.eq.id) {
            return Promise.resolve(entries.find((e) => e.id === state.eq.id) || null);
          }
        }
        return Promise.resolve(null);
      },
      insert: (payload) => {
        if (table === 'gl_journal_entries') {
          const row = { id: `00000000-0000-4000-8000-0000000099${insertedHeaders.length + 1}`, entry_number: 5000 + insertedHeaders.length, ...payload };
          insertedHeaders.push(row);
          entries.push({ ...row, lines: [] });
          return { returning: () => Promise.resolve([row]) };
        }
        if (table === 'gl_journal_lines') {
          const last = entries[entries.length - 1];
          if (last) last.lines = payload;
          return Promise.resolve(payload);
        }
        return { returning: () => Promise.resolve([{ id: 'audit-1' }]) };
      },
    };
    return c;
  };
  const trx = (table) => makeChain(table);
  trx.raw = (sql) => sql;
  trx.fn = { now: () => new Date() };
  trx.schema = { hasTable: async () => true };
  trx.isTransaction = true;
  trx.transaction = (cb) => cb(trx);
  return { trx, insertedHeaders, entries };
}

describe('closed/reconciled period guard and same-year auto-shift', () => {
  test('computeSameYearOpenDate advances past soft-closed months and reconciled statement end dates within the same tax year only', () => {
    expect(computeSameYearOpenDate('2026-11-15', {
      closedOrLockedMonths: new Set(['2026-11']),
      maxReconciledEndDate: '2026-12-01',
    })).toBe('2026-12-02');

    expect(computeSameYearOpenDate('2026-12-15', {
      closedOrLockedMonths: new Set(['2026-11', '2026-12']),
      maxReconciledEndDate: '2026-12-31',
    })).toBeNull();
  });

  test('direct postJournalEntry refuses soft-closed and reconciled periods unless allowSoftClosed + softClosedReason are supplied', async () => {
    const sample = {
      entryDate: '2026-11-28',
      memo: 'Late Nov expense',
      lines: [
        { accountCode: '6350', debitCents: 19999, creditCents: 0 },
        { accountCode: '1010', debitCents: 0, creditCents: 19999 },
      ],
    };

    const { trx: softTrx } = makeFakeLedgerTrx({
      periods: [{ period_month: '2026-11', status: 'soft_closed' }],
    });
    await expect(postJournalEntry(sample, { conn: softTrx })).rejects.toMatchObject({
      status: 409,
      code: 'PERIOD_SOFT_CLOSED',
    });

    await expect(postJournalEntry(sample, { conn: softTrx, allowSoftClosed: true, softClosedReason: '   ' }))
      .rejects.toMatchObject({ status: 400 });

    const { trx: okTrx, insertedHeaders } = makeFakeLedgerTrx({
      periods: [{ period_month: '2026-11', status: 'soft_closed' }],
    });
    const res = await postJournalEntry(sample, {
      conn: okTrx,
      allowSoftClosed: true,
      softClosedReason: 'Year-end CPA adjustment',
    });
    expect(res.created).toBe(true);
    expect(insertedHeaders[0].entry_date).toBe('2026-11-28');

    const { trx: recTrx } = makeFakeLedgerTrx({
      periods: [],
      reconciliations: [{ account_id: ACCT_CHECKING, statement_end_date: '2026-12-01' }],
    });
    await expect(postJournalEntry({ ...sample, entryDate: '2026-12-01' }, { conn: recTrx }))
      .rejects.toMatchObject({ status: 409, code: 'PERIOD_RECONCILED' });
  });

  test('autoShiftClosedPeriod shifts late entries within the same tax year, stays idempotent on repeat runs, and refuses cross-year or locked periods', async () => {
    const { trx, insertedHeaders } = makeFakeLedgerTrx({
      periods: [{ period_month: '2026-11', status: 'soft_closed' }],
      reconciliations: [{ account_id: ACCT_CHECKING, statement_end_date: '2026-12-01' }],
    });
    const payload = {
      entryDate: '2026-11-29',
      sourceType: 'expense',
      sourceId: 'exp-late-1',
      idempotencyKey: 'expense:exp-late-1',
      memo: 'Late card purchase',
      lines: [
        { accountCode: '6350', debitCents: 5000, creditCents: 0 },
        { accountCode: '1010', debitCents: 0, creditCents: 5000 },
      ],
    };

    const first = await postJournalEntry(payload, { conn: trx, autoShiftClosedPeriod: true });
    expect(first.created).toBe(true);
    expect(first.shiftedFromDate).toBe('2026-11-29');
    expect(insertedHeaders[0].entry_date).toBe('2026-12-02');
    expect(insertedHeaders[0].memo).toBe(appendOrigDateMemo('Late card purchase', '2026-11-29'));

    const second = await postJournalEntry(payload, { conn: trx, autoShiftClosedPeriod: true });
    expect(second.created).toBe(false);
    expect(insertedHeaders).toHaveLength(1);

    const { trx: crossYearTrx } = makeFakeLedgerTrx({
      periods: [{ period_month: '2026-12', status: 'soft_closed' }],
    });
    await expect(postJournalEntry({
      ...payload,
      entryDate: '2026-12-20',
      idempotencyKey: 'expense:exp-cross-year',
    }, { conn: crossYearTrx, autoShiftClosedPeriod: true })).rejects.toMatchObject({
      status: 409,
      code: 'PERIOD_CLOSED_CROSS_YEAR',
    });

    const { trx: lockedTrx } = makeFakeLedgerTrx({
      periods: [{ period_month: '2026-10', status: 'locked' }],
    });
    await expect(postJournalEntry({
      ...payload,
      entryDate: '2026-10-15',
      idempotencyKey: 'expense:exp-locked',
    }, { conn: lockedTrx, autoShiftClosedPeriod: true })).rejects.toMatchObject({
      status: 409,
      code: 'PERIOD_LOCKED',
    });
  });

  test('syncSubledgersToGl dryRun reports shifted_entries when hitting soft-closed or reconciled periods', async () => {
    const accounts = [
      { id: ACCT_CHECKING, code: '1010', active: true },
      { id: ACCT_EXPENSE, code: '6350', active: true },
      { id: '00000000-0000-4000-8000-000000006990', code: '6990', active: true },
      { id: '00000000-0000-4000-8000-000000002000', code: '2000', active: true },
    ];
    const makeBuilder = (table) => {
      const c = {
        leftJoin: () => c, join: () => c, where: () => c, whereIn: () => c, whereNotIn: () => c,
        whereNull: () => c, whereNotNull: () => c, whereBetween: () => c, whereRaw: () => c,
        whereNot: () => c, whereExists: () => c, whereNotExists: () => c, orWhere: () => c,
        orWhereIn: () => c, orWhereRaw: () => c, orderBy: () => c,
        first: () => Promise.resolve(null),
        select: () => {
          if (table === 'gl_accounts') return Promise.resolve(accounts);
          if (table === 'gl_periods') return Promise.resolve([{ period_month: '2026-11', status: 'soft_closed' }]);
          if (table === 'gl_reconciliations') return Promise.resolve([{ account_id: ACCT_CHECKING, statement_end_date: '2026-12-01' }]);
          if (table === 'expenses as e') {
            return Promise.resolve([{
              id: 'exp-nov-late',
              category_id: null,
              description: 'Late Nov supply',
              amount: '45.00',
              tax_deductible_amount: null,
              expense_date: '2026-11-30',
              vendor_name: 'Vendor A',
              payment_method: 'ach',
              category_name: 'Software & Technology',
            }]);
          }
          return Promise.resolve([]);
        },
      };
      return c;
    };
    const fakeConn = (table) => makeBuilder(table);
    fakeConn.raw = (sql) => sql;
    fakeConn.schema = { hasTable: async () => true };

    const preview = await syncSubledgersToGl({ fromDate: '2026-11-01', toDate: '2026-12-19', dryRun: true, conn: fakeConn });
    expect(preview.expenses.would_post).toBe(1);
    expect(preview.shifted_entries).toEqual([
      expect.objectContaining({
        bucket: 'expenses',
        idempotencyKey: 'expense:exp-nov-late',
        originalDate: '2026-11-30',
        postedDate: '2026-12-02',
        reason: 'soft_closed_and_reconciled',
      }),
    ]);
  });

  test('applySyncInvoicesWindow includes bounded >= 2026-04-15 anti-join for late-settled unbooked portal invoices', () => {
    const raws = [];
    let sawNotExists = false;
    const makeChain = () => {
      const c = {
        where: (a) => { if (typeof a === 'function') a.call(c, c); return c; },
        orWhere: (a) => { if (typeof a === 'function') a.call(c, c); return c; },
        whereIn: () => c,
        whereNotNull: () => c,
        whereRaw: (sql) => { raws.push(sql); return c; },
        orWhereRaw: (sql) => { raws.push(sql); return c; },
        whereExists: (fn) => { fn.call(c); return c; },
        whereNotExists: (fn) => { sawNotExists = true; fn.call(c); return c; },
        select: () => c,
        from: () => c,
      };
      return c;
    };
    applySyncInvoicesWindow(makeChain(), { raw: (s) => s }, {
      from: '2026-11-04',
      to: '2026-12-19',
      hasPayerStatements: true,
      issuedStatementStatuses: ['sent', 'paid'],
    });
    expect(sawNotExists).toBe(true);
    expect(raws.join('\n')).toMatch(/>= '2026-04-15'::date/);
    expect(raws.join('\n')).toMatch(/COALESCE\(i\.paid_at, i\.sent_at\)/);
  });
});
