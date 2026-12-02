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
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE AUTOPAY PYMT')).toBe(true);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE ONLINE PYMT')).toBe(true);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE MOBILE PYMT')).toBe(true);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE CRCARDPMT AUTH')).toBe(true);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE CRCARDPMT')).toBe(true);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE CAFE')).toBe(false);
    expect(plaidReconcile.isCardPayoffDescription('CAPITAL ONE MEMBER FEE')).toBe(false);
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

    // Applied or released refunds against Line 30 expenses offset the Owner Draw
    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-5r',
      status: 'refund_applied',
      direction: 'credit',
      account_type: 'bank',
      amount: '20.00',
      description: 'ELECTRIC REFUND',
      suggestion: { refundAppliedTo: 'exp-30' },
    }, { irs_line: '30' })).toEqual({
      kind: 'home_office_refund',
      amountCents: 2000,
      entryType: 'transfer',
      creditAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      debitBank: true,
    });
    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-5rr',
      status: 'ignored',
      direction: 'credit',
      account_type: 'card',
      amount: '20.00',
      description: 'SUPPLIES REFUND',
      suggestion: { releasedRefundOf: 'exp-18', personal: true },
    }, { irs_line: '18' })).toBeNull();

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

    // Explicit transfer decision must override retained personal rule metadata
    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-8',
      status: 'ignored',
      direction: 'debit',
      account_type: 'bank',
      amount: '250.00',
      description: 'TRANSFER WITHDRAWAL To ....3098',
      suggestion: { decision: 'transfer', ignore: true, rule: { kind: 'personal' } },
    })).toBeNull();
    expect(plaidReconcile.classifyBankFlowRow({
      id: 'bt-9',
      status: 'ignored',
      direction: 'debit',
      account_type: 'bank',
      amount: '250.00',
      description: 'CAPITAL ONE AUTOPAY PYMT',
      suggestion: { decision: 'transfer', ignore: true, rule: { kind: 'personal' } },
    })).toMatchObject({ kind: 'card_payoff', debitAccountCode: SYSTEM_CODES.CREDIT_CARD_PRIMARY });
  });

  test('resolveCardPayoffTarget routes dedicated card payoffs and skips ambiguous targets', () => {
    const umbrellaOnly = [{ id: 'acc-2000', code: '2000', name: 'Business Credit Cards', plaid_account_id: null }];
    expect(plaidReconcile.resolveCardPayoffTarget({ description: 'CAPITAL ONE AUTOPAY PYMT' }, umbrellaOnly))
      .toEqual({ accountId: 'acc-2000', accountCode: '2000' });

    const withDedicatedAmex = [
      { id: 'acc-2000', code: '2000', name: 'Business Credit Cards', plaid_account_id: null },
      { id: 'acc-2001', code: '2000-1', name: 'Amex Gold Card', plaid_account_id: 'pa-amex', plaid_account_label: 'amex-card-1005', plaid_mask: '1005', plaid_institution_name: 'American Express' },
    ];
    expect(plaidReconcile.resolveCardPayoffTarget({ description: 'AMEX EPAYMENT ACH PMT' }, withDedicatedAmex))
      .toEqual({ accountId: 'acc-2001', accountCode: '2000-1' });
    expect(plaidReconcile.resolveCardPayoffTarget({ description: 'CAPITAL ONE AUTOPAY PYMT' }, withDedicatedAmex))
      .toEqual({ accountId: 'acc-2000', accountCode: '2000' });
    expect(plaidReconcile.resolveCardPayoffTarget({ description: 'CREDIT CARD PAYMENT' }, withDedicatedAmex))
      .toBeNull();

    const twoCapOneCards = [
      { id: 'acc-2001', code: '2000-1', name: 'Spark 6646', plaid_account_id: 'pa-1', plaid_account_label: 'capital-one-card-6646', plaid_mask: '6646' },
      { id: 'acc-2002', code: '2000-2', name: 'Spark 9731', plaid_account_id: 'pa-2', plaid_account_label: 'capital-one-card-9731', plaid_mask: '9731' },
    ];
    expect(plaidReconcile.resolveCardPayoffTarget({ description: 'CAPITAL ONE 6646' }, twoCapOneCards))
      .toEqual({ accountId: 'acc-2001', accountCode: '2000-1' });
    expect(plaidReconcile.resolveCardPayoffTarget({ description: 'CAPITAL ONE AUTOPAY PYMT' }, twoCapOneCards))
      .toBeNull();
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

  test('preserves null for missing Plaid balances and caps GL balances at as_of date', async () => {
    const joinConds = [];
    const glAccounts = [
      { id: 'acc-1010', code: '1010', name: 'Operating Checking', account_type: 'asset', sub_type: 'checking', normal_balance: 'debit', plaid_account_id: null, plaid_account_label: null, total_debit_cents: '10000', total_credit_cents: '0' },
      { id: 'acc-2000', code: '2000', name: 'Credit Card', account_type: 'liability', sub_type: 'credit_card', normal_balance: 'credit', plaid_account_id: null, plaid_account_label: null, total_debit_cents: '0', total_credit_cents: '5000' },
    ];
    const conn = (table) => {
      const chain = {
        leftJoin: (_tbl, fn) => {
          if (typeof fn === 'function') {
            const j = {
              on: (...a) => { joinConds.push(['on', ...a]); return j; },
              andOnVal: (...a) => { joinConds.push(['andOnVal', ...a]); return j; },
            };
            fn.call(j);
          }
          return chain;
        },
        where: () => chain,
        whereIn: () => chain,
        whereNotNull: () => chain,
        groupBy: () => chain,
        orderBy: () => chain,
        distinct: () => Promise.resolve([]),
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
          { name: 'Checking 1', mask: '3965', account_label: 'chk-1', account_type: 'bank', available: null, current: 100 },
          { name: 'Checking 2', mask: '3098', account_label: 'chk-2', account_type: 'bank', available: null, current: null },
        ],
        cards: [
          { name: 'Card 1', mask: '6646', account_label: 'card-1', account_type: 'card', available: null, current: null },
        ],
        unavailable: [],
      }),
    });

    const checking = snap.accounts.find((a) => a.code === '1010');
    expect(checking.plaid_balance_cents).toBeNull();
    expect(checking.drift_cents).toBeNull();
    expect(checking.matched).toBe(false);

    const card = snap.accounts.find((a) => a.code === '2000');
    expect(card.plaid_balance_cents).toBeNull();
    expect(card.drift_cents).toBeNull();

    expect(joinConds).toContainEqual(['andOnVal', 'e.entry_date', '<=', snap.as_of]);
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
    const acc1010Id = '00000000-0000-4000-8000-000000001010';
    const acc2000Id = '00000000-0000-4000-8000-000000002000';
    const acc2001Id = '00000000-0000-4000-8000-000000002001';
    const acc3100Id = '00000000-0000-4000-8000-000000003100';
    const paAmexId = '00000000-0000-4000-8000-000000004001';
    const piAmexId = '00000000-0000-4000-8000-000000005001';
    const accounts = [
      { id: acc1010Id, code: '1010', name: 'Operating Checking', sub_type: 'checking', active: true, plaid_account_id: null },
      { id: acc2000Id, code: '2000', name: 'Business Credit Cards', sub_type: 'credit_card', active: true, plaid_account_id: null },
      { id: acc2001Id, code: '2000-1', name: 'Amex Gold Card', sub_type: 'credit_card', active: true, plaid_account_id: paAmexId },
      { id: acc3100Id, code: '3100', name: 'Owner Draws', sub_type: 'equity', active: true, plaid_account_id: null },
    ];
    const btPreId = '00000000-0000-4000-8000-000000000201';
    const btPostId = '00000000-0000-4000-8000-000000000202';
    const btDrawId = '00000000-0000-4000-8000-000000000203';
    const btAmexPostId = '00000000-0000-4000-8000-000000000205';
    const btAmexPreId = '00000000-0000-4000-8000-000000000206';
    const btAmbiguousId = '00000000-0000-4000-8000-000000000207';
    const btHomeRefundId = '00000000-0000-4000-8000-000000000208';
    const btReclassId = '00000000-0000-4000-8000-000000000204';
    const bankRows = [
      { id: btPreId, txn_date: '2026-12-01', amount: '100.00', direction: 'debit', description: 'CAPITAL ONE', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'ignored', matched_expense_id: null, suggestion: {} },
      { id: btPostId, txn_date: '2026-12-03', amount: '250.00', direction: 'debit', description: 'CAPITAL ONE AUTOPAY PYMT', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'ignored', matched_expense_id: null, suggestion: {} },
      { id: btAmexPreId, txn_date: '2026-12-02', amount: '120.00', direction: 'debit', description: 'AMEX EPAYMENT ACH PMT', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'ignored', matched_expense_id: null, suggestion: {} },
      { id: btAmexPostId, txn_date: '2026-12-04', amount: '180.00', direction: 'debit', description: 'AMEX EPAYMENT ACH PMT', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'ignored', matched_expense_id: null, suggestion: {} },
      { id: btAmbiguousId, txn_date: '2026-12-04', amount: '90.00', direction: 'debit', description: 'CREDIT CARD PAYMENT', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'ignored', matched_expense_id: null, suggestion: {} },
      { id: btHomeRefundId, txn_date: '2026-12-04', amount: '20.00', direction: 'credit', description: 'UTILITY REFUND', account_label: 'capital-one-checking-3965', account_type: 'bank', status: 'refund_applied', matched_expense_id: null, suggestion: { refundAppliedTo: '00000000-0000-4000-8000-000000000930' }, irs_line: '30', exp_updated_at: '2026-12-05T14:00:00Z' },
      { id: btDrawId, txn_date: '2026-12-04', amount: '45.00', direction: 'debit', description: 'Publix', account_label: 'capital-one-card-6646', account_type: 'card', status: 'ignored', matched_expense_id: null, suggestion: { decision: 'personal' } },
    ];
    const bookedForReversal = [
      { id: '00000000-0000-4000-8000-000000000301', reversed_by_entry_id: null, entry_date: '2026-12-02', bt_id: btReclassId, bt_status: 'created_expense', bt_direction: 'debit', bt_account_type: 'bank', bt_amount: '40.00', bt_description: 'Wawa', bt_suggestion: {}, bt_updated_at: '2026-12-02T14:00:00Z', exp_updated_at: '2026-12-05T15:00:00Z', irs_line: '9' },
    ];

    const capturedWhereRaw = [];
    const makeBuilder = (table) => {
      const state = { whereObj: null, hasJoin: false };
      const captureRaw = (sql) => { capturedWhereRaw.push({ table, sql: String(sql) }); };
      const base = {
        leftJoin: () => { state.hasJoin = true; return chain; },
        join: () => { state.hasJoin = true; return chain; },
        where: (a) => {
          if (typeof a === 'function') { a.call(chain, chain); return chain; }
          if (a && typeof a === 'object') state.whereObj = a;
          return chain;
        },
        whereRaw: (sql) => { captureRaw(sql); return chain; },
        orWhereRaw: (sql) => { captureRaw(sql); return chain; },
        select: () => {
          if (table === 'gl_accounts') return Promise.resolve(accounts);
          if (table === 'plaid_accounts') {
            return Promise.resolve([{ id: paAmexId, account_label: 'amex-card-1005', name: 'Amex Gold', mask: '1005', plaid_item_id: piAmexId }]);
          }
          if (table === 'plaid_items') {
            return Promise.resolve([{ id: piAmexId, institution_name: 'American Express' }]);
          }
          if (table === 'gl_reconciliations') {
            return Promise.resolve([
              { account_id: acc1010Id, cutover_date: '2026-12-01' },
              { account_id: acc2001Id, cutover_date: '2026-12-03' },
            ]);
          }
          if (table === 'bank_transactions as bt' && !state.hasJoin) return Promise.resolve([]);
          if (table === 'bank_transactions as bt' && state.hasJoin) return Promise.resolve(bankRows);
          if (table === 'gl_journal_entries as e' && state.whereObj?.['e.source_type'] === 'bank_flow') return Promise.resolve(bookedForReversal);
          return Promise.resolve([]);
        },
        first: () => Promise.resolve(null),
      };
      const chain = new Proxy(base, {
        get(target, prop) {
          if (prop === 'then') return undefined;
          return prop in target ? target[prop] : () => chain;
        },
      });
      return chain;
    };
    const conn = (t) => makeBuilder(t);
    conn.raw = (s) => s;
    conn.schema = { hasTable: () => Promise.resolve(true), hasColumn: () => Promise.resolve(true) };

    const preview = await syncSubledgersToGl({ fromDate: '2026-12-01', toDate: '2026-12-05', dryRun: true, conn });
    expect(preview.bank_flows.skipped).toBe(2);
    expect(preview.bank_flows.would_post).toBe(4);
    expect(preview.bank_flows.would_reverse).toBe(1);
    expect(preview.bank_flows.errors).toEqual([]);
    expect(capturedWhereRaw.some((w) => w.table === 'bank_transactions as bt' && w.sql.includes('ex.updated_at'))).toBe(true);
    expect(capturedWhereRaw.some((w) => w.table === 'gl_journal_entries as e' && w.sql.includes('ex.updated_at'))).toBe(true);
  });

  test('posts post-cutover Line 30 draw replacement when a pre-cutover expense was reversed after cutover', async () => {
    const acc1010Id = '00000000-0000-4000-8000-000000001010';
    const acc3100Id = '00000000-0000-4000-8000-000000003100';
    const expPreId = '00000000-0000-4000-8000-000000000830';
    const btOldHomeId = '00000000-0000-4000-8000-000000000831';
    const accounts = [
      { id: acc1010Id, code: '1010', name: 'Checking', sub_type: 'checking', active: true, plaid_account_id: null },
      { id: acc3100Id, code: '3100', name: 'Owner Draws', sub_type: 'equity', active: true, plaid_account_id: null },
    ];
    const bankRows = [
      {
        id: btOldHomeId,
        txn_date: '2026-11-15',
        amount: '300.00',
        direction: 'debit',
        description: 'HOME INTERNET',
        account_label: 'capital-one-checking-3965',
        account_type: 'bank',
        status: 'matched_expense',
        matched_expense_id: expPreId,
        suggestion: {},
        irs_line: '30',
        exp_updated_at: '2026-12-06T12:00:00Z',
      },
    ];
    const makeBuilder = (table) => {
      const state = { hasJoin: false };
      const base = {
        leftJoin: () => { state.hasJoin = true; return chain; },
        join: () => { state.hasJoin = true; return chain; },
        where: (a) => { if (typeof a === 'function') a.call(chain, chain); return chain; },
        select: () => {
          if (table === 'gl_accounts') return Promise.resolve(accounts);
          if (table === 'gl_reconciliations') return Promise.resolve([{ account_id: acc1010Id, cutover_date: '2026-12-01' }]);
          if (table === 'gl_periods') return Promise.resolve([{ period_month: '2026-11' }]);
          if (table === 'bank_transactions as bt' && !state.hasJoin) return Promise.resolve([]);
          if (table === 'bank_transactions as bt' && state.hasJoin) return Promise.resolve(bankRows);
          return Promise.resolve([]);
        },
        first: () => {
          if (table === 'gl_journal_entries as orig' && state.hasJoin) {
            return Promise.resolve({ rev_date: '2026-12-06' });
          }
          return Promise.resolve(null);
        },
      };
      const chain = new Proxy(base, {
        get(target, prop) {
          if (prop === 'then') return undefined;
          return prop in target ? target[prop] : () => chain;
        },
      });
      return chain;
    };
    const conn = (t) => makeBuilder(t);
    conn.raw = (s) => s;
    conn.schema = { hasTable: () => Promise.resolve(true), hasColumn: () => Promise.resolve(true) };

    const preview = await syncSubledgersToGl({ fromDate: '2026-12-01', toDate: '2026-12-07', dryRun: true, conn });
    expect(preview.bank_flows.would_post).toBe(1);
    expect(preview.bank_flows.skipped).toBe(0);
    expect(preview.bank_flows.errors).toEqual([]);
  });

  test('guards cross-bridge handoffs: blocks duplicate home-office refunds, holds old draw reversal until replacement expense exists, and queries bank_flow edits in syncExpenses', async () => {
    const acc1010Id = '00000000-0000-4000-8000-000000001010';
    const acc3100Id = '00000000-0000-4000-8000-000000003100';
    const acc6000Id = '00000000-0000-4000-8000-000000006000';
    const expCatId = '00000000-0000-4000-8000-000000007001';
    const expReplId = '00000000-0000-4000-8000-000000000901';
    const btRefundId = '00000000-0000-4000-8000-000000000902';
    const btDrawWaitId = '00000000-0000-4000-8000-000000000903';
    const expWaitId = '00000000-0000-4000-8000-000000000904';
    const jeRefundActiveId = '00000000-0000-4000-8000-000000000905';

    const accounts = [
      { id: acc1010Id, code: '1010', name: 'Checking', sub_type: 'checking', active: true, plaid_account_id: null, expense_category_id: null },
      { id: acc3100Id, code: '3100', name: 'Owner Draws', sub_type: 'equity', active: true, plaid_account_id: null, expense_category_id: null },
      { id: acc6000Id, code: '6210', name: 'Supplies', sub_type: 'operating_expense', active: true, plaid_account_id: null, expense_category_id: expCatId, schedule_c_line: '22' },
    ];

    const makeScenarioConn = ({ replacementExpenseBooked, includeStaleRefundReversal = false }) => {
      const queries = [];
      const bankRows = [
        { id: btRefundId, txn_date: '2026-12-04', amount: '20.00', direction: 'credit', description: 'HOME REFUND', account_label: 'chk', account_type: 'bank', status: 'refund_applied', matched_expense_id: null, suggestion: { refundAppliedTo: expReplId }, irs_line: '30', exp_updated_at: '2026-12-10T14:00:00Z' },
      ];
      const staleRemovedRefunds = includeStaleRefundReversal
        ? [{ id: jeRefundActiveId, reversed_by_entry_id: null, entry_date: '2026-11-20', bt_updated_at: '2026-11-20T12:00:00Z', exp_updated_at: '2026-12-10T14:00:00Z' }]
        : [];
      const bookedDraws = [
        { id: '00000000-0000-4000-8000-000000000906', reversed_by_entry_id: null, entry_date: '2026-12-02', bt_id: btDrawWaitId, bt_status: 'matched_expense', bt_direction: 'debit', bt_account_type: 'bank', bt_amount: '75.00', bt_description: 'HOME DEPOT', bt_suggestion: {}, bt_updated_at: '2026-12-02T12:00:00Z', ex_id: expWaitId, exp_updated_at: '2026-12-10T14:00:00Z', irs_line: '9', category_name: 'Supplies' },
      ];
      const makeBuilder = (table) => {
        const state = { whereObj: null, hasJoin: false, hasLeftJoin: false, hasInnerJoin: false, rawSql: [] };
        const subBase = {
          from: (t) => { queries.push({ from: t }); return subChain; },
          join: (t) => { queries.push({ join: t }); return subChain; },
          whereIn: (_c, vals) => { queries.push({ table, whereIn: vals }); return subChain; },
        };
        const subChain = new Proxy(subBase, {
          get(target, prop) {
            if (prop === 'then') return undefined;
            return prop in target ? target[prop] : () => subChain;
          },
        });
        const base = {
          from: (t) => { queries.push({ from: t }); return chain; },
          leftJoin: () => { state.hasJoin = true; state.hasLeftJoin = true; return chain; },
          join: (t) => { state.hasJoin = true; state.hasInnerJoin = true; queries.push({ join: t }); return chain; },
          where: (a) => {
            if (typeof a === 'function') { a.call(chain, chain); return chain; }
            if (a && typeof a === 'object') state.whereObj = a;
            return chain;
          },
          orWhere: (a) => { if (typeof a === 'function') a.call(chain, chain); return chain; },
          whereExists: (fn) => { if (typeof fn === 'function') fn.call(subChain, subChain); return chain; },
          whereIn: (_c, vals) => { queries.push({ table, whereIn: vals }); return chain; },
          whereRaw: (sql) => { state.rawSql.push(String(sql)); return chain; },
          orWhereRaw: (sql) => { state.rawSql.push(String(sql)); return chain; },
          select: () => {
            if (table === 'gl_accounts') return Promise.resolve(accounts);
            if (table === 'gl_periods') return Promise.resolve([{ period_month: '2026-11' }]);
            if (table === 'gl_reconciliations') return Promise.resolve([{ account_id: acc1010Id, cutover_date: '2026-12-01' }]);
            if (table === 'bank_transactions as bt' && state.hasLeftJoin && !state.hasInnerJoin) return Promise.resolve(bankRows);
            if (table === 'gl_journal_entries as e' && state.whereObj?.['e.source_type'] === 'expense_refund') {
              return Promise.resolve(staleRemovedRefunds);
            }
            if (table === 'gl_journal_entries as e' && state.whereObj?.['e.source_type'] === 'bank_flow') {
              return Promise.resolve(bookedDraws);
            }
            return Promise.resolve([]);
          },
          first: () => {
            // Leave stale operating expense_refund UNREVERSED only when replacementExpenseBooked is false
            if (table === 'gl_journal_entries' && state.whereObj?.source_type === 'expense_refund' && state.whereObj?.source_id === btRefundId) {
              return Promise.resolve(replacementExpenseBooked ? null : { id: jeRefundActiveId });
            }
            if (table === 'gl_journal_entries' && state.whereObj?.source_type === 'expense' && state.whereObj?.source_id === expWaitId) {
              return Promise.resolve(replacementExpenseBooked ? { id: '00000000-0000-4000-8000-000000000907' } : null);
            }
            return Promise.resolve(null);
          },
        };
        const chain = new Proxy(base, {
          get(target, prop) {
            if (prop === 'then') return undefined;
            return prop in target ? target[prop] : () => chain;
          },
        });
        return chain;
      };
      const conn = (t) => makeBuilder(t);
      conn.raw = (s) => s;
      conn.schema = { hasTable: () => Promise.resolve(true), hasColumn: () => Promise.resolve(true) };
      return { conn, queries };
    };

    const blocked = makeScenarioConn({ replacementExpenseBooked: false, includeStaleRefundReversal: false });
    const blockedPreview = await syncSubledgersToGl({ fromDate: '2026-12-01', toDate: '2026-12-10', dryRun: true, conn: blocked.conn });
    expect(blockedPreview.bank_flows.would_post).toBe(0);
    expect(blockedPreview.bank_flows.would_reverse).toBe(0);
    expect(blockedPreview.bank_flows.skipped).toBe(2);
    expect(blocked.queries.some((q) => Array.isArray(q.whereIn) && q.whereIn.includes('expense_refund') && q.whereIn.includes('bank_flow'))).toBe(true);
    expect(blocked.queries.some((q) => q.from === 'bank_transactions as btf')).toBe(true);

    const ready = makeScenarioConn({ replacementExpenseBooked: true, includeStaleRefundReversal: true });
    const readyPreview = await syncSubledgersToGl({ fromDate: '2026-12-01', toDate: '2026-12-10', dryRun: true, conn: ready.conn });
    expect(readyPreview.expenses.would_reverse).toBe(1);
    expect(readyPreview.expenses.errors).toEqual([]);
    expect(readyPreview.bank_flows.would_post).toBe(1);
    expect(readyPreview.bank_flows.would_reverse).toBe(1);
    expect(readyPreview.bank_flows.skipped).toBe(0);
  });

  test('dates replacement Line 30 draw to match its cross-month operating reversal even when original month is unlocked', async () => {
    const acc1010Id = '00000000-0000-4000-8000-000000001010';
    const acc3100Id = '00000000-0000-4000-8000-000000003100';
    const expId = '00000000-0000-4000-8000-000000000950';
    const btId = '00000000-0000-4000-8000-000000000951';
    const accounts = [
      { id: acc1010Id, code: '1010', name: 'Checking', sub_type: 'checking', active: true, plaid_account_id: null },
      { id: acc3100Id, code: '3100', name: 'Owner Draws', sub_type: 'equity', active: true, plaid_account_id: null },
    ];
    const bankRows = [
      {
        id: btId,
        txn_date: '2026-12-03',
        amount: '100.00',
        direction: 'debit',
        description: 'HOME INTERNET',
        account_label: 'capital-one-checking-3965',
        account_type: 'bank',
        status: 'matched_expense',
        matched_expense_id: expId,
        suggestion: {},
        irs_line: '30',
        exp_updated_at: '2027-01-05T12:00:00Z',
      },
    ];
    const makeBuilder = (table) => {
      const state = { hasJoin: false };
      const base = {
        leftJoin: () => { state.hasJoin = true; return chain; },
        join: () => { state.hasJoin = true; return chain; },
        where: (a) => { if (typeof a === 'function') a.call(chain, chain); return chain; },
        select: () => {
          if (table === 'gl_accounts') return Promise.resolve(accounts);
          if (table === 'gl_reconciliations') return Promise.resolve([{ account_id: acc1010Id, cutover_date: '2026-12-01' }]);
          if (table === 'bank_transactions as bt' && state.hasJoin) return Promise.resolve(bankRows);
          return Promise.resolve([]);
        },
        first: () => {
          if (table === 'gl_journal_entries as orig' && state.hasJoin) {
            return Promise.resolve({ rev_date: '2027-01-05' });
          }
          return Promise.resolve(null);
        },
      };
      const chain = new Proxy(base, {
        get(target, prop) {
          if (prop === 'then') return undefined;
          return prop in target ? target[prop] : () => chain;
        },
      });
      return chain;
    };
    const conn = (t) => makeBuilder(t);
    conn.raw = (s) => s;
    conn.schema = { hasTable: () => Promise.resolve(true), hasColumn: () => Promise.resolve(true) };

    const spy = jest.spyOn(plaidReconcile, 'buildBankFlowEntry');
    try {
      const preview = await syncSubledgersToGl({ fromDate: '2026-12-01', toDate: '2027-01-10', dryRun: true, conn });
      expect(preview.bank_flows.would_post).toBe(1);
      expect(preview.bank_flows.errors).toEqual([]);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ entryDate: '2027-01-05' }));
    } finally {
      spy.mockRestore();
    }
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

  test('getReconciliationWorkspace pairs same-period reversals for Auto-Clear and excludes unpaired reversals', async () => {
    const recId = '00000000-0000-4000-8000-000000000103';
    const acctId = '00000000-0000-4000-8000-000000000104';
    const wsLines = [
      // Same-period reversed bank-backed draw (-$100) + its reversal (+$100) + replacement expense (-$100)
      { id: 'l-orig', entry_id: 'e-orig', reversed_by_entry_id: 'e-rev', reverses_entry_id: null, entry_number: 10, entry_date: '2026-12-02', entry_type: 'transfer', source_type: 'bank_flow', entry_memo: 'Draw', reference: null, debit_cents: 0, credit_cents: 10000, bank_transaction_id: 'bt-10', reconciliation_id: null },
      { id: 'l-rev', entry_id: 'e-rev', reversed_by_entry_id: null, reverses_entry_id: 'e-orig', entry_number: 11, entry_date: '2026-12-03', entry_type: 'reversal', source_type: 'reversal', entry_memo: 'Reversal of Draw', reference: null, debit_cents: 10000, credit_cents: 0, bank_transaction_id: null, reconciliation_id: null },
      { id: 'l-repl', entry_id: 'e-repl', reversed_by_entry_id: null, reverses_entry_id: null, entry_number: 12, entry_date: '2026-12-02', entry_type: 'operational', source_type: 'expense', entry_memo: 'Expense', reference: null, debit_cents: 0, credit_cents: 10000, bank_transaction_id: 'bt-10', reconciliation_id: null },
      // Cross-period reversed original whose reversal sits outside statement_end_date (unpaired -> false)
      { id: 'l-cross', entry_id: 'e-cross', reversed_by_entry_id: 'e-later', reverses_entry_id: null, entry_number: 13, entry_date: '2026-12-04', entry_type: 'transfer', source_type: 'bank_flow', entry_memo: 'Cross period', reference: null, debit_cents: 0, credit_cents: 5000, bank_transaction_id: 'bt-11', reconciliation_id: null },
      // Solo reversal whose original was already cleared earlier (unpaired -> false)
      { id: 'l-solo-rev', entry_id: 'e-solo-rev', reversed_by_entry_id: null, reverses_entry_id: 'e-prior', entry_number: 14, entry_date: '2026-12-05', entry_type: 'reversal', source_type: 'reversal', entry_memo: 'Solo reversal', reference: null, debit_cents: 2500, credit_cents: 0, bank_transaction_id: null, reconciliation_id: null },
    ];
    const conn = (table) => {
      const chain = {
        join: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        first: () => Promise.resolve(
          table === 'gl_reconciliations'
            ? { id: recId, account_id: acctId, status: 'in_progress', statement_start_date: '2026-12-01', statement_end_date: '2026-12-31', opening_balance_cents: 0, ending_balance_cents: -10000 }
            : { id: acctId, code: '1010', name: 'Checking', account_type: 'asset', sub_type: 'checking', normal_balance: 'debit' },
        ),
        select: () => (table === 'gl_reconciliations' ? chain : Promise.resolve(wsLines)),
      };
      return chain;
    };
    conn.raw = (s) => s;

    const ws = await reconciliation.getReconciliationWorkspace(recId, { conn });
    const byId = new Map(ws.lines.map((l) => [l.id, l]));
    expect(byId.get('l-orig').plaid_backed).toBe(true);
    expect(byId.get('l-rev').plaid_backed).toBe(true);
    expect(byId.get('l-repl').plaid_backed).toBe(true);
    expect(byId.get('l-cross').plaid_backed).toBe(false);
    expect(byId.get('l-solo-rev').plaid_backed).toBe(false);

    const netAutoCleared = ws.lines
      .filter((l) => l.plaid_backed)
      .reduce((sum, l) => sum + l.delta_cents, 0);
    expect(netAutoCleared).toBe(-10000);
  });

  test('GET /api/admin/accounting/reconciliations/plaid-balances obeys GATE_ACCOUNTING_GL dark gate', async () => {
    process.env.GATE_ACCOUNTING_GL = '0';
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/admin/accounting/reconciliations/plaid-balances`);
      expect(res.status).toBe(404);
    });
  });
});
