/**
 * Plaid Auto-Reconciliation & Non-Expense Bank Flow Bridge tests.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockReadCashBalances = jest.fn();
const mockAdminAuth = (req, _res, next) => {
  req.technicianId = 'tech-owner-1';
  req.techRole = 'admin';
  next();
};

jest.mock('../services/plaid-sync', () => ({
  readCashBalances: (...args) => mockReadCashBalances(...args),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: mockAdminAuth,
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/intelligence-bar/ib-access', () => ({
  requireFullAccess: (_req, _res, next) => next(),
}));

const express = require('express');
const plaidReconcile = require('../services/accounting/plaid-reconcile');
const { syncSubledgersToGl } = require('../services/accounting/sync-bridge');
const reconciliation = require('../services/accounting/reconciliation');
const { SYSTEM_CODES } = require('../services/accounting/coa-seed');
const accountingRouter = require('../routes/admin-accounting');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/accounting', accountingRouter);
  const server = app.listen(0);
  try {
    const port = server.address().port;
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('plaid-reconcile pure classifiers & entry builders', () => {
  test('classifies checking card payoffs while rejecting internal bank transfers and card-side credits', () => {
    expect(plaidReconcile.isInternalBankTransferDescription('TRANSFER WITHDRAWAL To ....3098')).toBe(true);
    expect(plaidReconcile.isInternalBankTransferDescription('Capital One Bank')).toBe(true);
    expect(plaidReconcile.isCardPayoffDescription('TRANSFER WITHDRAWAL To ....3098')).toBe(false);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE')).toBe(true);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE CAFE')).toBe(false);
    expect(plaidReconcile.isCardPayoffDescription('AMEX EPAYMENT ACH PMT')).toBe(true);

    const cardPayoff = plaidReconcile.classifyBankFlowRow({
      id: 'bt-1',
      status: 'ignored',
      direction: 'debit',
      account_type: 'bank',
      amount: '552.44',
      description: 'CAPITAL ONE',
      suggestion: {},
    });
    expect(cardPayoff).toEqual({
      kind: 'card_payoff',
      amountCents: 55244,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.CREDIT_CARD_PRIMARY,
      creditBank: true,
    });

    // Card-side payment credit must NOT double-post
    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-2',
      status: 'ignored',
      direction: 'credit',
      account_type: 'card',
      amount: '552.44',
      description: 'CAPITAL ONE MOBILE PYMT',
      suggestion: {},
    })).toBeNull();
  });

  test('classifies personal draws, personal refunds, and Line 30 Home Office draws while skipping unmatched/non-personal', () => {
    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-3',
      status: 'ignored',
      direction: 'debit',
      account_type: 'bank',
      amount: '53.21',
      description: 'Publix',
      suggestion: { decision: 'personal' },
    })).toEqual({
      kind: 'owner_draw',
      amountCents: 5321,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      creditBank: true,
    });

    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-4',
      status: 'ignored',
      direction: 'credit',
      account_type: 'card',
      amount: '29.96',
      description: 'Walmart',
      suggestion: { personal: true },
    })).toEqual({
      kind: 'owner_draw_refund',
      amountCents: 2996,
      entryType: 'transfer',
      creditAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      debitBank: true,
    });

    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-5',
      status: 'created_expense',
      direction: 'debit',
      account_type: 'bank',
      amount: '2008.64',
      description: 'MA 043581 Luxe',
    }, { irs_line: '30' })).toEqual({
      kind: 'home_office_draw',
      amountCents: 200864,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      creditBank: true,
    });

    // Unmatched rows and non-personal ignored rows (e.g. already-receipted Anthropic) stay null
    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-6',
      status: 'unmatched',
      direction: 'debit',
      account_type: 'bank',
      amount: '100.00',
      description: 'CAPITAL ONE',
      suggestion: {},
    })).toBeNull();

    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-7',
      status: 'ignored',
      direction: 'debit',
      account_type: 'bank',
      amount: '10.11',
      description: 'ANTHROPIC',
      suggestion: { ignore: true, reason: 'Already counted via email receipts' },
    })).toBeNull();
  });

  test('buildBankFlowEntry builds balanced double-entry lines with bankTransactionId', () => {
    const bt = { id: 'bt-10', description: 'CAPITAL ONE', account_label: 'capital-one-checking-3965' };
    const cls = {
      kind: 'card_payoff',
      amountCents: 15000,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.CREDIT_CARD_PRIMARY,
      creditBank: true,
    };
    const entry = plaidReconcile.buildBankFlowEntry({ bt, classification: cls, entryDate: '2026-12-03' });
    expect(entry.sourceType).toBe('bank_flow');
    expect(entry.entryType).toBe('transfer');
    expect(entry.lines).toEqual([
      { accountCode: '2000', debitCents: 15000, creditCents: 0, memo: 'Credit card payoff — CAPITAL ONE' },
      { accountCode: '1010', debitCents: 0, creditCents: 15000, bankTransactionId: 'bt-10', memo: 'Credit card payoff — CAPITAL ONE' },
    ]);
  });
});

describe('getPlaidReconciliationSnapshots', () => {
  test('aggregates free Plaid balances onto linked and grouped GL accounts and detects partial card feeds', async () => {
    const glAccounts = [
      { id: 'acc-1010', code: '1010', name: 'Capital One Operating Checking', account_type: 'asset', sub_type: 'checking', normal_balance: 'debit', plaid_account_id: null, plaid_account_label: null, total_debit_cents: '2000000', total_credit_cents: '302597' },
      { id: 'acc-2000', code: '2000', name: 'Business Credit Cards', account_type: 'liability', sub_type: 'credit_card', normal_balance: 'credit', plaid_account_id: null, plaid_account_label: null, total_debit_cents: '0', total_credit_cents: '257836' },
      { id: 'acc-1050', code: '1050', name: 'Stripe Clearing', account_type: 'asset', sub_type: 'stripe_clearing', normal_balance: 'debit', plaid_account_id: null, plaid_account_label: null, total_debit_cents: '10000', total_credit_cents: '10000' },
    ];
    const conn = (table) => {
      const chain = {
        leftJoin: () => chain,
        where: () => chain,
        whereIn: () => chain,
        whereNotNull: () => chain,
        groupBy: () => chain,
        orderBy: () => chain,
        distinct: () => Promise.resolve([
          { account_label: 'capital-one-checking-3965', account_type: 'bank' },
          { account_label: 'capital-one-checking-3098', account_type: 'bank' },
          { account_label: 'capital-one-card-6646', account_type: 'card' },
          { account_label: 'capital-one-card-9731', account_type: 'card' },
        ]),
        select: () => Promise.resolve(table === 'gl_accounts as a' ? glAccounts : []),
      };
      return chain;
    };
    conn.raw = (s) => s;
    conn.schema = { hasTable: () => Promise.resolve(true) };

    const snap = await plaidReconcile.getPlaidReconciliationSnapshots({
      conn,
      readCashBalancesFn: async () => ({
        accounts: [
          { name: 'Business Basic Checking', mask: '3965', account_label: 'capital-one-checking-3965', account_type: 'bank', available: null, current: 15641.26 },
          { name: '360 Checking', mask: '3098', account_label: 'capital-one-checking-3098', account_type: 'bank', available: null, current: 1332.77 },
        ],
        cards: [
          { name: 'Spark Classic', mask: '6646', account_label: 'capital-one-card-6646', account_type: 'card', available: null, current: 1400.16 },
        ],
        unavailable: [],
      }),
    });

    const checking = snap.accounts.find((a) => a.code === '1010');
    expect(checking.plaid_balance_cents).toBe(1697403);
    expect(checking.gl_balance_cents).toBe(1697403);
    expect(checking.drift_cents).toBe(0);
    expect(checking.matched).toBe(true);
    expect(checking.partial_feed).toBe(false);
    expect(checking.masks).toEqual(['3965', '3098']);

    const cards = snap.accounts.find((a) => a.code === '2000');
    expect(cards.plaid_balance_cents).toBe(140016);
    expect(cards.partial_feed).toBe(true);

    const stripe = snap.accounts.find((a) => a.code === '1050');
    expect(stripe.plaid_balance_cents).toBeNull();
    expect(stripe.scope).toBe('unlinked');
  });

  test('degrades cleanly if Plaid read fails', async () => {
    const conn = (table) => {
      const chain = {
        leftJoin: () => chain,
        where: () => chain,
        whereIn: () => chain,
        whereNotNull: () => chain,
        groupBy: () => chain,
        orderBy: () => chain,
        distinct: () => Promise.resolve([]),
        select: () => Promise.resolve(table === 'gl_accounts as a' ? [] : []),
      };
      return chain;
    };
    conn.raw = (s) => s;
    conn.schema = { hasTable: () => Promise.resolve(true) };

    const snap = await plaidReconcile.getPlaidReconciliationSnapshots({
      conn,
      readCashBalancesFn: async () => { throw new Error('Plaid down'); },
    });
    expect(snap.accounts).toEqual([]);
    expect(snap.unavailable).toEqual([{ institution_name: null, reason: 'error' }]);
  });
});

describe('syncBankFlows cutover & reversal behavior', () => {
  test('skips rows on or before cutoverDate, previews post-cutover flows, and reverses removed flows', async () => {
    const accounts = [
      { id: 'acc-1010', code: '1010', active: true },
      { id: 'acc-2000', code: '2000', active: true },
      { id: 'acc-3100', code: '3100', active: true },
    ];
    const btPreId = '00000000-0000-4000-8000-000000000201';
    const btPostId = '00000000-0000-4000-8000-000000000202';
    const btDrawId = '00000000-0000-4000-8000-000000000203';
    const btReclassId = '00000000-0000-4000-8000-000000000204';
    const bankRows = [
      { id: btPreId, txn_date: '2026-12-01', amount: '100.00', direction: 'debit', description: 'CAPITAL ONE', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'ignored', matched_expense_id: null, suggestion: {} },
      { id: btPostId, txn_date: '2026-12-03', amount: '250.00', direction: 'debit', description: 'CAPITAL ONE', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'ignored', matched_expense_id: null, suggestion: {} },
      { id: btDrawId, txn_date: '2026-12-04', amount: '45.00', direction: 'debit', description: 'Publix', account_label: 'capital-one-card-6646', account_type: 'card', status: 'ignored', matched_expense_id: null, suggestion: { decision: 'personal' } },
    ];
    const bookedForReversal = [
      { id: '00000000-0000-4000-8000-000000000301', reversed_by_entry_id: null, entry_date: '2026-12-02', bt_id: btReclassId, bt_status: 'created_expense', bt_direction: 'debit', bt_account_type: 'bank', bt_amount: '40.00', bt_description: 'Wawa', bt_suggestion: {}, bt_updated_at: '2026-12-02T14:00:00Z', irs_line: '9' },
    ];

    const makeBuilder = (table) => {
      const state = { whereObj: null, hasJoin: false };
      const chain = {
        leftJoin: () => { state.hasJoin = true; return chain; },
        join: () => { state.hasJoin = true; return chain; },
        where: (a) => { if (a && typeof a === 'object') state.whereObj = a; return chain; },
        whereIn: () => chain,
        whereNotIn: () => chain,
        whereNull: () => chain,
        whereNotNull: () => chain,
        whereBetween: () => chain,
        whereRaw: () => chain,
        whereNot: () => chain,
        whereExists: () => chain,
        whereNotExists: () => chain,
        orWhere: () => chain,
        orWhereIn: () => chain,
        orWhereRaw: () => chain,
        orderBy: () => chain,
        select: () => {
          if (table === 'gl_accounts') return Promise.resolve(accounts);
          if (table === 'gl_reconciliations') return Promise.resolve([{ account_id: 'acc-1010', cutover_date: '2026-12-01' }]);
          if (table === 'bank_transactions as bt' && !state.hasJoin) return Promise.resolve([]);
          if (table === 'bank_transactions as bt' && state.hasJoin) return Promise.resolve(bankRows);
          if (table === 'gl_journal_entries as e' && state.whereObj?.['e.source_type'] === 'bank_flow') return Promise.resolve(bookedForReversal);
          return Promise.resolve([]);
        },
        first: () => Promise.resolve(null),
      };
      return chain;
    };
    const conn = (t) => makeBuilder(t);
    conn.raw = (s) => s;
    conn.schema = { hasTable: () => Promise.resolve(true), hasColumn: () => Promise.resolve(true) };

    const preview = await syncSubledgersToGl({ fromDate: '2026-12-01', toDate: '2026-12-05', dryRun: true, conn });
    expect(preview.bank_flows.skipped).toBe(1);
    expect(preview.bank_flows.would_post).toBe(2);
    expect(preview.bank_flows.would_reverse).toBe(1);
    expect(preview.bank_flows.errors).toEqual([]);
  });
});

describe('reconciliation plaid_backed marker and /reconciliations/plaid-balances route', () => {
  test('getReconciliationWorkspace marks bank_transaction_id and stripe_payout lines as plaid_backed', async () => {
    const recId = '00000000-0000-4000-8000-000000000101';
    const acctId = '00000000-0000-4000-8000-000000000102';
    const conn = (table) => {
      const chain = {
        join: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        first: () => Promise.resolve(
          table === 'gl_reconciliations'
            ? { id: recId, account_id: acctId, status: 'in_progress', statement_start_date: '2026-11-01', statement_end_date: '2026-11-30', opening_balance_cents: 0, ending_balance_cents: 5000 }
            : { id: acctId, code: '1010', name: 'Checking', account_type: 'asset', sub_type: 'checking', normal_balance: 'debit' },
        ),
        select: () => (table === 'gl_reconciliations' ? chain : Promise.resolve([
          { id: 'l1', entry_id: 'e1', entry_number: 1, entry_date: '2026-11-10', entry_type: 'operational', source_type: 'expense', entry_memo: 'Wawa', reference: null, debit_cents: 0, credit_cents: 3000, bank_transaction_id: 'bt-1', reconciliation_id: null },
          { id: 'l2', entry_id: 'e2', entry_number: 2, entry_date: '2026-11-11', entry_type: 'operational', source_type: 'stripe_payout', entry_memo: 'Stripe payout', reference: null, debit_cents: 8000, credit_cents: 0, bank_transaction_id: null, reconciliation_id: null },
          { id: 'l3', entry_id: 'e3', entry_number: 3, entry_date: '2026-11-12', entry_type: 'transfer', source_type: 'manual', entry_memo: 'Manual check', reference: null, debit_cents: 0, credit_cents: 1000, bank_transaction_id: null, reconciliation_id: null },
        ])),
      };
      return chain;
    };
    conn.raw = (s) => s;

    const ws = await reconciliation.getReconciliationWorkspace(recId, { conn });
    expect(ws.lines[0].plaid_backed).toBe(true);
    expect(ws.lines[1].plaid_backed).toBe(true);
    expect(ws.lines[2].plaid_backed).toBe(false);
  });

  test('GET /api/admin/accounting/reconciliations/plaid-balances obeys GATE_ACCOUNTING_GL dark gate', async () => {
    process.env.GATE_ACCOUNTING_GL = '0';
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/admin/accounting/reconciliations/plaid-balances`);
      expect(res.status).toBe(404);
    });
  });
});
