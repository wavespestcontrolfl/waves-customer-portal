'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/admin-alert-episodes', () => ({
  closeAdminAlertKeys: jest.fn(async () => ({ closed: 1 })),
}));

jest.mock('../services/receipt-delivery-queue', () => ({
  enqueueReceiptDelivery: jest.fn(async ({ invoiceId }) => ({ enqueued: true, job: { invoice_id: invoiceId } })),
  scheduleReceiptDeliveryDrain: jest.fn(),
}));

const {
  isDesignatedDepositAccount,
  bankRowHasCompetingClaim,
  isMobileDepositCredit,
  isPossibleReturnedCheckDebit,
  hasElapsedBusinessDays,
  computeDepositScanFloor,
  reconcileCheckDeposits,
} = require('../services/check-deposit-reconciler');
const { planDeposits } = require('../services/check-deposit-plan');
const { defaultLabel } = require('../services/plaid-sync');
const { checkDepositReceiptsMode, checkDepositReceiptsLive, checkDepositReceiptsShadow } = require('../config/feature-gates');
const { buildCheckDepositTransferEntry } = require('../services/accounting/posting-rules');
const { SYSTEM_CODES } = require('../services/accounting/coa-seed');
const { checkDepositBankEvidenceValid } = require('../services/accounting/sync-bridge');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { closeAdminAlertKeys } = require('../services/admin-alert-episodes');
const { scheduleReceiptDeliveryDrain } = require('../services/receipt-delivery-queue');

function makeDbStub(tables = {}) {
  const state = {
    bank_transactions: [],
    inbound_payment_notices: [],
    payments: [],
    plaid_items: [],
    plaid_accounts: [],
    invoices: [],
    check_deposits: [],
    check_deposit_invoices: [],
    check_deposit_orphans: [],
    ...tables,
  };
  const fn = (tableName) => {
    const base = String(tableName).split(/\s+as\s+/i)[0];
    let rows = [...(state[base] || [])];
    const colKey = (k) => (k.includes('.') ? k.split('.')[1] : k);
    const chain = {
      where(cond, op, val) {
        if (typeof cond === 'object' && cond !== null) {
          rows = rows.filter((r) => Object.entries(cond).every(([k, v]) => r[colKey(k)] === v));
        } else if (typeof cond === 'string' && op === '>=') {
          rows = rows.filter((r) => String(r[colKey(cond)] || '') >= String(val));
        }
        return chain;
      },
      whereIn(col, vals) {
        const set = new Set((vals || []).map(String));
        rows = rows.filter((r) => set.has(String(r[colKey(col)])));
        return chain;
      },
      whereNotIn(col, vals) {
        const set = new Set((vals || []).map(String));
        rows = rows.filter((r) => !set.has(String(r[colKey(col)])));
        return chain;
      },
      whereNull(col) { rows = rows.filter((r) => r[colKey(col)] == null); return chain; },
      whereNotNull(col) { rows = rows.filter((r) => r[colKey(col)] != null); return chain; },
      whereRaw(sql, bindings = []) {
        const s = String(sql);
        if (s.includes("metadata::jsonb ->> 'invoice_id' = ?")) {
          rows = rows.filter((r) => {
            const m = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : (r.metadata || {});
            return String(m.invoice_id || '') === String(bindings[0]);
          });
        }
        if (s.includes("metadata::jsonb ->> 'check_deposit_id', '') <> ?")) {
          rows = rows.filter((r) => {
            const m = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : (r.metadata || {});
            return String(m.check_deposit_id || '') !== String(bindings[0]);
          });
        }
        return chain;
      },
      join(target) {
        const t = String(target).split(/\s+as\s+/i)[0];
        if (base === 'check_deposit_invoices' && t === 'invoices') {
          rows = rows.map((link) => {
            const inv = state.invoices.find((i) => i.id === link.invoice_id) || {};
            return { ...link, ...inv, id: inv.id, check_amount_cents: link.amount_cents };
          });
        } else if (base === 'plaid_accounts' && t === 'plaid_items') {
          rows = rows.map((pa) => {
            const pi = state.plaid_items.find((i) => i.id === pa.plaid_item_id) || {};
            return { ...pa, status: pi.status, institution_name: pi.institution_name, last_synced_at: pi.last_synced_at };
          });
        }
        return chain;
      },
      leftJoin(target) {
        const t = String(target).split(/\s+as\s+/i)[0];
        if (base === 'check_deposits' && t === 'bank_transactions') {
          rows = rows.map((cd) => {
            const bt = state.bank_transactions.find((b) => b.id === cd.bank_transaction_id) || {};
            return { ...cd, account_label: bt.account_label, plaid_account_id: bt.plaid_account_id };
          });
        } else if (base === 'check_deposit_orphans' && t === 'bank_transactions') {
          rows = rows.map((o) => {
            const bt = state.bank_transactions.find((b) => b.id === o.bank_transaction_id) || {};
            return { ...o, bt_id: bt.id || null, bt_status: bt.status, direction: bt.direction, account_type: bt.account_type, account_label: bt.account_label, plaid_account_id: bt.plaid_account_id, amount: bt.amount, bt_txn_date: bt.txn_date, description: bt.description, original_description: bt.original_description, suggestion: bt.suggestion, matched_expense_id: bt.matched_expense_id, matched_payout_id: bt.matched_payout_id };
          });
        }
        return chain;
      },
      forUpdate() { return chain; },
      orderBy() { return chain; },
      select() { return Promise.resolve(rows); },
      first() { return Promise.resolve(rows[0] || null); },
      insert(payload) {
        const arr = Array.isArray(payload) ? payload : [payload];
        const inserted = [];
        const doInsert = (ignoreConflict) => {
          for (const item of arr) {
            if (ignoreConflict && item.plaid_transaction_id && state[base].some((r) => r.plaid_transaction_id === item.plaid_transaction_id)) continue;
            const full = { id: item.id || `gen-${state[base].length + 1}`, ...item };
            state[base].push(full);
            inserted.push(full);
          }
          return inserted;
        };
        return {
          onConflict() {
            return {
              ignore() {
                const res = doInsert(true);
                return { returning: () => Promise.resolve(res), then: (r, j) => Promise.resolve(res).then(r, j) };
              },
            };
          },
          returning() { return Promise.resolve(doInsert(false)); },
          then(r, j) { return Promise.resolve(doInsert(false)).then(r, j); },
        };
      },
      update(patch) {
        const updated = [];
        for (const r of rows) { Object.assign(r, patch); updated.push(r); }
        return { returning: () => Promise.resolve(updated), then: (r, j) => Promise.resolve(updated.length).then(r, j) };
      },
      then(r, j) { return Promise.resolve(rows).then(r, j); },
    };
    return chain;
  };
  fn.fn = { now: () => new Date().toISOString() };
  fn.transaction = async (cb) => cb(fn);
  fn._state = state;
  return fn;
}

const validatingAlertSpy = () => jest.fn(async (_cat, spec) => {
  composeAdminAlert(spec);
  return { id: 'notif-1' };
});

beforeEach(() => jest.clearAllMocks());

describe('GATE_CHECK_DEPOSIT_RECEIPTS mode reader (dark by default)', () => {
  test('defaults to off and recognizes only shadow and true', () => {
    expect(checkDepositReceiptsMode({})).toBe('off');
    expect(checkDepositReceiptsLive({})).toBe(false);
    expect(checkDepositReceiptsShadow({})).toBe(false);
    expect(checkDepositReceiptsMode({ GATE_CHECK_DEPOSIT_RECEIPTS: 'false' })).toBe('off');
    expect(checkDepositReceiptsMode({ GATE_CHECK_DEPOSIT_RECEIPTS: 'shadow' })).toBe('shadow');
    expect(checkDepositReceiptsShadow({ GATE_CHECK_DEPOSIT_RECEIPTS: 'shadow' })).toBe(true);
    expect(checkDepositReceiptsLive({ GATE_CHECK_DEPOSIT_RECEIPTS: 'shadow' })).toBe(false);
    expect(checkDepositReceiptsMode({ GATE_CHECK_DEPOSIT_RECEIPTS: 'true' })).toBe('true');
    expect(checkDepositReceiptsLive({ GATE_CHECK_DEPOSIT_RECEIPTS: 'true' })).toBe(true);
  });
});

describe('Capital One account scoping, classification, business days, and lookback ambiguity safety', () => {
  test('restricts Mobile Deposit credits (including Plaid defaultLabel hyphenated labels) and return debits to the designated Capital One bank account while rejecting competing claims', () => {
    const generatedLabel = defaultLabel('Capital One', { subtype: 'checking', mask: '3965' });
    expect(generatedLabel).toBe('capital-one-checking-3965');
    const capOne = { direction: 'credit', account_type: 'bank', account_label: generatedLabel, description: 'Mobile Deposit' };
    const savings = { direction: 'credit', account_type: 'bank', account_label: 'capital-one-savings-9999', description: 'Mobile Deposit' };
    const mercury = { direction: 'credit', account_type: 'bank', account_label: 'mercury-operating-1111', description: 'Mobile Deposit' };
    const card = { direction: 'credit', account_type: 'card', account_label: 'capital-one-spark-2222', description: 'Mobile Deposit' };
    expect(isDesignatedDepositAccount(capOne)).toBe(true);
    expect(isDesignatedDepositAccount(savings)).toBe(false);
    expect(isDesignatedDepositAccount(mercury)).toBe(false);
    expect(isDesignatedDepositAccount(card)).toBe(false);
    expect(isMobileDepositCredit(capOne)).toBe(true);
    expect(isMobileDepositCredit(savings)).toBe(false);
    expect(isMobileDepositCredit(mercury)).toBe(false);
    expect(isMobileDepositCredit(card)).toBe(false);
    // Competing Bank Import persisted suggestion shapes (personal, refundCandidates, refundCredit, payoutCandidates) MUST be excluded.
    expect(bankRowHasCompetingClaim({ suggestion: { personal: true } })).toBe(true);
    expect(bankRowHasCompetingClaim({ suggestion: { decision: 'personal' } })).toBe(true);
    expect(bankRowHasCompetingClaim({ suggestion: { payoutCandidates: ['p-1'] } })).toBe(true);
    expect(bankRowHasCompetingClaim({ suggestion: { refundCandidates: [{ id: 'exp-1' }] } })).toBe(true);
    expect(bankRowHasCompetingClaim({ suggestion: { refundCredit: true } })).toBe(true);
    expect(isMobileDepositCredit({ ...capOne, suggestion: { refundCandidates: [{ id: 'exp-1' }] } })).toBe(false);

    const recentDeps = [{ amount_cents: 20000, deposit_txn_date: '2026-12-16', account_label: generatedLabel, plaid_account_id: 'pa-cap' }];
    // Known Capital One reversal descriptions fire EVEN with zero matched recent checks!
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: generatedLabel, txn_date: '2026-12-17', amount: '125.00', description: 'Check Deposit (Mobile) Reversal' }, [])).toBe(true);
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: generatedLabel, txn_date: '2026-12-17', amount: '125.00', description: 'Deposit Reversal' }, [])).toBe(true);
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: generatedLabel, txn_date: '2026-12-17', amount: '125.00', description: 'Returned Check' }, [])).toBe(true);
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: generatedLabel, plaid_account_id: 'pa-cap', txn_date: '2026-12-17', amount: '200.00', description: 'BANK ADJUSTMENT' }, recentDeps)).toBe(true);
    // Debit predating deposit MUST NOT match by amount alone!
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: generatedLabel, plaid_account_id: 'pa-cap', txn_date: '2026-12-15', amount: '200.00', description: 'BANK ADJUSTMENT' }, recentDeps)).toBe(false);
    // Secondary Capital One account MUST NOT match!
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: 'capital-one-savings-9999', plaid_account_id: 'pa-other', txn_date: '2026-12-17', amount: '200.00', description: 'BANK ADJUSTMENT' }, recentDeps)).toBe(false);
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: generatedLabel, txn_date: '2026-12-17', amount: '35.00', description: 'NSF CHARGE' }, [{ amount_cents: 3500, deposit_txn_date: '2026-12-10', account_label: generatedLabel }])).toBe(false);
    expect(isPossibleReturnedCheckDebit({ direction: 'debit', account_type: 'bank', account_label: generatedLabel, txn_date: '2026-12-17', amount: '200.00', description: 'ACH TRANSFER TO SAVINGS' }, recentDeps)).toBe(false);
  });

  test('hasElapsedBusinessDays respects weekends and computeDepositScanFloor preserves full check ambiguity window past 30 days', () => {
    expect(hasElapsedBusinessDays('2026-12-14', '2026-12-18', 5)).toBe(false);
    expect(hasElapsedBusinessDays('2026-12-14', '2026-12-21', 5)).toBe(true);

    // Check received Dec 17 with two matching deposits (Dec 18 & Dec 24), evaluated 40 days later (Jan 26):
    // rolling 30-day cutoff would drop Dec 18, but computeDepositScanFloor extends back to Dec 15 so ambiguity stays intact!
    const floor = computeDepositScanFloor('2027-01-26', '2026-12-15', [{ id: 'chk-1', received_date: '2026-12-17' }]);
    expect(floor).toBe('2026-12-15');
    const { matches, questions } = planDeposits({
      deposits: [
        { id: 'bt-a', plaid_transaction_id: 'p-a', amount: '200.00', txn_date: '2026-12-18' },
        { id: 'bt-b', plaid_transaction_id: 'p-b', amount: '200.00', txn_date: '2026-12-24' },
      ],
      checks: [{ id: 'chk-1', amount_cents: 20000, received_date: '2026-12-17', source: 'record_check' }],
    });
    expect(matches).toHaveLength(0);
    expect(questions.map((q) => q.deposit.plaid_transaction_id)).toEqual(['p-a', 'p-b']);
  });
});

describe('reconcileCheckDeposits (reservation, receipt gate, Capital One freshness, notification retries)', () => {
  test('reserves unmatched Capital One bank row atomically, ignores already-claimed rows, respects off/shadow/true gate, and skips payer/disputed-card/sent invoices', async () => {
    const buildFixture = () => makeDbStub({
      plaid_items: [{ id: 'item-cap', status: 'active', institution_name: 'Capital One', last_synced_at: '2026-12-16T14:00:00Z' }],
      plaid_accounts: [{ account_id: 'acc-cap', plaid_item_id: 'item-cap', enabled: true, account_type: 'bank', plaid_subtype: 'checking', account_label: 'Capital One Checking 3965' }],
      bank_transactions: [
        { id: 'bt-1', plaid_transaction_id: 'plaid-m1', plaid_account_id: 'acc-cap', status: 'unmatched', account_type: 'bank', account_label: 'Capital One Checking 3965', direction: 'credit', source: 'plaid', amount: '200.00', txn_date: '2026-12-16', description: 'Mobile Deposit', suggestion: null },
        { id: 'bt-zelle', plaid_transaction_id: 'plaid-z1', plaid_account_id: 'acc-cap', status: 'unmatched', account_type: 'bank', account_label: 'Capital One Checking 3965', direction: 'credit', source: 'plaid', amount: '200.00', txn_date: '2026-12-16', description: 'Mobile Deposit', suggestion: null },
        { id: 'bt-other-acct', plaid_transaction_id: 'plaid-other', plaid_account_id: 'acc-merc', status: 'unmatched', account_type: 'bank', account_label: 'Mercury Checking', direction: 'credit', source: 'plaid', amount: '200.00', txn_date: '2026-12-16', description: 'Mobile Deposit', suggestion: null },
        { id: 'bt-already-ignored', plaid_transaction_id: 'plaid-ign', plaid_account_id: 'acc-cap', status: 'ignored', account_type: 'bank', account_label: 'Capital One Checking 3965', direction: 'credit', source: 'plaid', amount: '200.00', txn_date: '2026-12-16', description: 'Mobile Deposit', suggestion: { personal: true } },
      ],
      inbound_payment_notices: [{ id: 'ipn-1', plaid_transaction_id: 'plaid-z1' }],
      payments: [
        { id: 'pay-1', customer_id: 'cust-1', status: 'paid', amount: '140.00', metadata: { invoice_id: 'inv-1', check_deposit_id: 'chk-1' } },
        { id: 'pay-part', customer_id: 'cust-1', status: 'paid', amount: '60.00', metadata: { invoice_id: 'inv-part', check_deposit_id: 'chk-1' } },
        { id: 'pay-card', customer_id: 'cust-1', status: 'paid', amount: '100.00', metadata: { invoice_id: 'inv-card-hist', check_deposit_id: 'chk-1' } },
        { id: 'pay-payer', customer_id: 'cust-payer', status: 'paid', amount: '100.00', metadata: { invoice_id: 'inv-live-payer', check_deposit_id: 'chk-1' } },
        { id: 'pay-2', customer_id: 'cust-1', status: 'paid', amount: '100.00', metadata: { invoice_id: 'inv-2', check_deposit_id: 'chk-1' } },
        { id: 'pay-3', customer_id: 'cust-1', status: 'paid', amount: '100.00', metadata: { invoice_id: 'inv-3', check_deposit_id: 'chk-1' } },
      ],
      invoices: [
        { id: 'inv-1', customer_id: 'cust-1', status: 'paid', payer_id: null, payment_method: 'check', total: '140.00', credit_applied: '0', receipt_sent_at: null, receipt_sms_sent_at: null },
        { id: 'inv-part', customer_id: 'cust-1', status: 'paid', payer_id: null, payment_method: 'check', total: '100.00', credit_applied: '0', receipt_sent_at: null, receipt_sms_sent_at: null },
        { id: 'inv-card-hist', customer_id: 'cust-1', status: 'paid', payer_id: null, payment_method: 'check', card_brand: 'visa', card_last_four: '4242', total: '100.00', credit_applied: '0', receipt_sent_at: null, receipt_sms_sent_at: null },
        { id: 'inv-live-payer', customer_id: 'cust-payer', status: 'paid', payer_id: null, payment_method: 'check', total: '100.00', credit_applied: '0', receipt_sent_at: null, receipt_sms_sent_at: null },
        { id: 'inv-2', customer_id: 'cust-1', status: 'paid', payer_id: 99, payment_method: 'check', total: '100.00', credit_applied: '0', receipt_sent_at: null, receipt_sms_sent_at: null },
        { id: 'inv-3', customer_id: 'cust-1', status: 'paid', payer_id: null, payment_method: 'check', total: '100.00', credit_applied: '0', receipt_sent_at: '2026-12-15T12:00:00Z', receipt_sms_sent_at: null },
      ],
      check_deposits: [
        { id: 'chk-1', amount_cents: 20000, received_date: '2026-12-15', status: 'received', plaid_transaction_id: null },
      ],
      check_deposit_invoices: [
        { check_deposit_id: 'chk-1', invoice_id: 'inv-1', amount_cents: 14000 },
        { check_deposit_id: 'chk-1', invoice_id: 'inv-part', amount_cents: 6000 }, // completing $60 on $100 part-paid bill -> skip
        { check_deposit_id: 'chk-1', invoice_id: 'inv-card-hist', amount_cents: 10000 }, // prior disputed card -> skip
        { check_deposit_id: 'chk-1', invoice_id: 'inv-live-payer', amount_cents: 10000 }, // live third-party payer -> skip
        { check_deposit_id: 'chk-1', invoice_id: 'inv-2', amount_cents: 10000 },
        { check_deposit_id: 'chk-1', invoice_id: 'inv-3', amount_cents: 10000 },
      ],
      check_deposit_orphans: [{ id: 'orp-1', bank_transaction_id: 'bt-1', plaid_transaction_id: 'plaid-m1', status: 'open' }],
    });
    const resolvePayerFn = jest.fn(async ({ customerId }) => (customerId === 'cust-payer' ? { payerId: 'payer-live-1' } : { payerId: null }));

    // 1. OFF: reserves bank row, matches check, enqueues 0 receipts.
    const dbOff = buildFixture();
    const enqueueOff = jest.fn(async () => ({ enqueued: true }));
    const resOff = await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbOff, receiptMode: 'off', enqueueFn: enqueueOff, resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(resOff.matched).toBe(1);
    expect(resOff.receiptsQueued).toBe(0);
    expect(enqueueOff).not.toHaveBeenCalled();
    expect(dbOff._state.check_deposits[0].status).toBe('deposited');
    expect(dbOff._state.check_deposits[0].receipt_gate_state).toBe('off');
    expect(dbOff._state.bank_transactions[0].status).toBe('ignored');
    expect(dbOff._state.bank_transactions[0].match_method).toBe('check_deposit');
    expect(JSON.parse(dbOff._state.bank_transactions[0].suggestion).checkDepositId).toBe('chk-1');
    expect(dbOff._state.check_deposit_orphans[0].status).toBe('resolved');
    expect(closeAdminAlertKeys).toHaveBeenCalledTimes(1);

    // 2. SHADOW: enqueues 0 receipts.
    const dbShadow = buildFixture();
    const enqueueShadow = jest.fn(async () => ({ enqueued: true }));
    const resShadow = await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbShadow, receiptMode: 'shadow', enqueueFn: enqueueShadow, resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(resShadow.matched).toBe(1);
    expect(resShadow.receiptsQueued).toBe(0);
    expect(enqueueShadow).not.toHaveBeenCalled();
    expect(dbShadow._state.check_deposits[0].receipt_gate_state).toBe('shadow');

    // 3. TRUE: enqueues ONLY inv-1 (skips part-paid, disputed-card, live third-party payer, invoice payer, already-sent).
    const dbLive = buildFixture();
    const enqueueLive = jest.fn(async () => ({ enqueued: true }));
    const resLive = await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbLive, receiptMode: 'true', enqueueFn: enqueueLive, resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(resLive.matched).toBe(1);
    expect(resLive.receiptsQueued).toBe(1);
    expect(dbLive._state.check_deposits[0].receipt_gate_state).toBe('queued');
    expect(enqueueLive).toHaveBeenCalledTimes(1);
    expect(enqueueLive).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: 'inv-1', source: 'check_deposit_matched', customerInitiated: false }));
    expect(scheduleReceiptDeliveryDrain).toHaveBeenCalledTimes(1);

    // 4. TRUE when all invoices are skipped -> stamps 'skipped'.
    const dbSkipped = buildFixture();
    dbSkipped._state.invoices[0].receipt_sent_at = '2026-12-15T12:00:00Z';
    const resSkipped = await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbSkipped, receiptMode: 'true', enqueueFn: jest.fn(), resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(resSkipped.matched).toBe(1);
    expect(resSkipped.receiptsQueued).toBe(0);
    expect(dbSkipped._state.check_deposits[0].receipt_gate_state).toBe('skipped');

    // 5. Disabled or multiple Capital One checking accounts, or stale/error Plaid items, MUST skip auto-matching.
    const dbMulti = buildFixture();
    dbMulti._state.plaid_accounts.push({ account_id: 'acc-cap-2', plaid_item_id: 'item-cap', enabled: true, account_type: 'bank', plaid_subtype: 'checking', account_label: 'Capital One Checking 8888' });
    const resMulti = await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbMulti, receiptMode: 'true', enqueueFn: jest.fn(), resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(resMulti.matched).toBe(0);
    expect(dbMulti._state.check_deposits[0].status).toBe('received');

    const dbErrorItem = buildFixture();
    dbErrorItem._state.plaid_items[0].status = 'error';
    expect((await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbErrorItem, receiptMode: 'true', enqueueFn: jest.fn(), resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    })).matched).toBe(0);

    // 6. Missing or canceled check payment MUST NOT qualify for auto-receipt.
    const dbNoPay = buildFixture();
    dbNoPay._state.payments = dbNoPay._state.payments.filter((p) => p.id !== 'pay-1');
    const enqueueNoPay = jest.fn(async () => ({ enqueued: true }));
    const resNoPay = await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbNoPay, receiptMode: 'true', enqueueFn: enqueueNoPay, resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(resNoPay.matched).toBe(1);
    expect(resNoPay.receiptsQueued).toBe(0);
    expect(enqueueNoPay).not.toHaveBeenCalled();

    // 7. Competing same-amount deposit with unresolved payoutCandidates suggestion MUST prevent false unique match!
    const dbAmbigSug = buildFixture();
    dbAmbigSug._state.bank_transactions.push({ id: 'bt-comp', plaid_transaction_id: 'plaid-comp', plaid_account_id: 'acc-cap', status: 'unmatched', account_type: 'bank', account_label: 'Capital One Checking 3965', direction: 'credit', source: 'plaid', amount: '200.00', txn_date: '2026-12-16', description: 'Mobile Deposit', suggestion: { payoutCandidates: ['po-1'] } });
    const resAmbigSug = await reconcileCheckDeposits({
      now: Date.parse('2026-12-16T15:00:00Z'), database: dbAmbigSug, receiptMode: 'true', enqueueFn: jest.fn(), resolvePayerFn, raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(resAmbigSug.matched).toBe(0);
    expect(resAmbigSug.ambiguousAlerts).toBe(1);
    expect(dbAmbigSug._state.check_deposits[0].status).toBe('received');
  });

  test('scopes 24h Plaid freshness to Capital One account, retries missing-check alert when notify returns null, and retries open orphan notifications', async () => {
    const nowMs = Date.parse('2026-12-22T15:00:00Z');
    // Unrelated fresh card item MUST NOT trigger Capital One missing-check alert when Capital One is stale!
    const dbCardFreshCapStale = makeDbStub({
      plaid_items: [
        { id: 'item-card', status: 'active', institution_name: 'Chase', last_synced_at: new Date(nowMs - 1000).toISOString() },
        { id: 'item-cap', status: 'active', institution_name: 'Capital One', last_synced_at: new Date(nowMs - 48 * 3600 * 1000).toISOString() },
      ],
      plaid_accounts: [
        { account_id: 'acc-card', plaid_item_id: 'item-card', enabled: true, account_type: 'card', account_label: 'Chase Ink' },
        { account_id: 'acc-cap', plaid_item_id: 'item-cap', enabled: true, account_type: 'bank', account_label: 'Capital One Checking 3965' },
      ],
      check_deposits: [{ id: 'chk-stale', amount_cents: 12500, received_date: '2026-12-14', status: 'received', not_deposited_alerted_at: null }],
    });
    const staleRes = await reconcileCheckDeposits({
      now: nowMs, watchFrom: '2026-12-15', database: dbCardFreshCapStale, receiptMode: 'off', raiseAlertFn: validatingAlertSpy(), openInvoicesFn: async () => [],
    });
    expect(staleRes.notDepositedAlerts).toBe(0);

    // When Capital One is fresh but notifyAdmin returns null -> MUST NOT stamp not_deposited_alerted_at!
    const dbFresh = makeDbStub({
      plaid_items: [{ id: 'item-cap', status: 'active', institution_name: 'Capital One', last_synced_at: new Date(nowMs - 1000).toISOString() }],
      plaid_accounts: [{ account_id: 'acc-cap', plaid_item_id: 'item-cap', enabled: true, account_type: 'bank', plaid_subtype: 'checking', account_label: 'Capital One Checking 3965' }],
      bank_transactions: [
        { id: 'bt-orphan', plaid_transaction_id: 'plaid-o1', plaid_account_id: 'acc-cap', status: 'unmatched', account_type: 'bank', account_label: 'Capital One Checking 3965', direction: 'credit', source: 'plaid', amount: '310.00', txn_date: '2026-12-21', description: 'Mobile Deposit' },
      ],
      check_deposits: [{ id: 'chk-stale', amount_cents: 12500, received_date: '2026-12-14', status: 'received', not_deposited_alerted_at: null }],
    });
    const failingAlert = jest.fn(async () => null);
    const openInvoicesFn = async () => [{ id: 'inv-open', customer_id: 'cust-2', invoice_number: 'WPC-TEST-5001', status: 'overdue', total: '310.00', credit_applied: '0', amount_paid: '0' }];

    const pass1 = await reconcileCheckDeposits({
      now: nowMs, watchFrom: '2026-12-15', database: dbFresh, receiptMode: 'off', raiseAlertFn: failingAlert, openInvoicesFn, selfPayFn: async () => true,
    });
    expect(pass1.notDepositedAlerts).toBe(0);
    expect(dbFresh._state.check_deposits[0].not_deposited_alerted_at).toBeNull();
    expect(pass1.orphansCreated).toBe(1);

    // Transient payer resolve failure MUST keep the open orphan card alive instead of resolving it!
    await reconcileCheckDeposits({
      now: nowMs, watchFrom: '2026-12-15', database: dbFresh, receiptMode: 'off', raiseAlertFn: failingAlert, openInvoicesFn,
      selfPayFn: async (_cid, _row, { onResolveFailure }) => { onResolveFailure?.(new Error('db timeout')); return false; },
    });
    expect(dbFresh._state.check_deposit_orphans[0].status).toBe('open');

    // Pass 2 with working notifications: stamps missing-check alert AND retries the open orphan bell!
    const okAlert = validatingAlertSpy();
    const pass2 = await reconcileCheckDeposits({
      now: nowMs, watchFrom: '2026-12-15', database: dbFresh, receiptMode: 'off', raiseAlertFn: okAlert, openInvoicesFn, selfPayFn: async () => true,
    });
    expect(pass2.notDepositedAlerts).toBe(1);
    expect(dbFresh._state.check_deposits[0].not_deposited_alerted_at).toBeTruthy();
    expect(okAlert).toHaveBeenCalledTimes(2); // retried orphan bell + missing-check bell

    // Corrected Plaid deposit replaces bank_transactions row for same plaid_transaction_id:
    // resolved orphan reopens & relinks to the new bank row, while dismissed orphan stays dismissed!
    dbFresh._state.check_deposit_orphans[0].status = 'resolved';
    dbFresh._state.check_deposit_orphans[0].bank_transaction_id = null;
    dbFresh._state.bank_transactions[0].id = 'bt-orphan-corrected';
    dbFresh._state.check_deposit_orphans.push({ id: 'orp-dismissed', bank_transaction_id: null, plaid_transaction_id: 'plaid-d1', status: 'dismissed' });
    dbFresh._state.bank_transactions.push({ id: 'bt-d1', plaid_transaction_id: 'plaid-d1', plaid_account_id: 'acc-cap', status: 'unmatched', account_type: 'bank', account_label: 'Capital One Checking 3965', direction: 'credit', source: 'plaid', amount: '310.00', txn_date: '2026-12-21', description: 'Mobile Deposit' });
    const pass3 = await reconcileCheckDeposits({
      now: nowMs, watchFrom: '2026-12-15', database: dbFresh, receiptMode: 'off', raiseAlertFn: validatingAlertSpy(), openInvoicesFn, selfPayFn: async () => true,
    });
    expect(pass3.orphansCreated).toBe(1);
    expect(dbFresh._state.check_deposit_orphans[0].status).toBe('open');
    expect(dbFresh._state.check_deposit_orphans[0].bank_transaction_id).toBe('bt-orphan-corrected');
    expect(dbFresh._state.check_deposit_orphans[1].status).toBe('dismissed');
  });
});

describe('GL buildCheckDepositTransferEntry & live bank-evidence guard', () => {
  test('builds balanced DR 1010 Checking / CR 1060 Undeposited Funds entry and rejects withdrawn/modified/missing bank evidence', () => {
    const entry = buildCheckDepositTransferEntry({
      checkDepositId: 'chk-1', depositDate: '2026-12-16', amountCents: 20000, bankAccountId: 42, bankTransactionId: 'bt-1', reference: 'Check #1042',
    });
    expect(entry.entryType).toBe('transfer');
    expect(entry.sourceType).toBe('check_deposit');
    expect(entry.idempotencyKey).toBe('check-deposit:chk-1');
    expect(entry.lines).toEqual([
      { accountId: 42, accountCode: null, debitCents: 20000, creditCents: 0, bankTransactionId: 'bt-1' },
      { accountCode: SYSTEM_CODES.UNDEPOSITED_FUNDS, debitCents: 0, creditCents: 20000 },
    ]);

    const validRow = { bt_id: 'bt-1', bt_direction: 'credit', bt_amount: '200.00', bt_txn_date: '2026-12-16', bt_status: 'ignored', bt_suggestion: { checkDepositId: 'chk-1' } };
    expect(checkDepositBankEvidenceValid(validRow, '2026-12-16', 20000, 'chk-1')).toBe(true);
    expect(checkDepositBankEvidenceValid({ ...validRow, bt_status: 'unmatched' }, '2026-12-16', 20000, 'chk-1')).toBe(false);
    expect(checkDepositBankEvidenceValid({ ...validRow, bt_suggestion: { checkDepositId: 'chk-other' } }, '2026-12-16', 20000, 'chk-1')).toBe(false);
    expect(checkDepositBankEvidenceValid({ ...validRow, bt_id: null }, '2026-12-16', 20000, 'chk-1')).toBe(false);
    expect(checkDepositBankEvidenceValid({ ...validRow, bt_suggestion: { checkDepositId: 'chk-1', plaidRemoved: true } }, '2026-12-16', 20000, 'chk-1')).toBe(false);
    expect(checkDepositBankEvidenceValid({ ...validRow, bt_suggestion: { checkDepositId: 'chk-1', plaidModified: { amount: 150 } } }, '2026-12-16', 20000, 'chk-1')).toBe(false);
    expect(checkDepositBankEvidenceValid({ ...validRow, bt_amount: '150.00' }, '2026-12-16', 20000, 'chk-1')).toBe(false);
    expect(checkDepositBankEvidenceValid({ ...validRow, bt_status: 'matched_expense' }, '2026-12-16', 20000, 'chk-1')).toBe(false);
  });
});
