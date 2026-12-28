/**
 * Zelle payments from the Plaid bank feed (GATE_ZELLE_BANK_RECONCILE) —
 * services/zelle-notice-reconciler.js reconcileZelleBankFeed and the bank-line
 * parser in services/zelle-notice.js. Pins, with a per-table db mock:
 *   - the parser reads the bank's own wording first and refuses money that
 *     comes back (returned / reversed transfers);
 *   - gate off ⇒ the feed is never scanned; prod semantics = 'true' only;
 *   - the claim is per Plaid transaction (plaid_transaction_id, no email);
 *     a lost claim decides nothing;
 *   - an exact single match with a corroborating name settles through the
 *     Zelle tender with the receipt, raises no alert and stamps no email;
 *   - every park the feed can produce, and the quiet rule: no candidate
 *     invoice ⇒ no alert (a personal transfer on a mixed account);
 *   - the time rules: a stale posting day parks; an invoice created after the
 *     money arrived is never auto-matched;
 *   - the claim runs under the bank row's lock and refuses a row the bank
 *     changed since the scan;
 *   - a credit the bank corrected or withdrew after it was read never
 *     settles: the settlement fence checks the full evidence (cents, posting
 *     day, payer, still a credit, no pending change) before anything is
 *     retired and again under a bank-row lock right before the paid flip;
 *   - a recorded payment whose bank row later carries a change raises one
 *     "check the bank change" alert, gate on or off;
 *   - one failing row never stops the next;
 *   - every alert this module raises passes docs/admin-notifications.md;
 *   - the scheduler wiring and the Plaid request option (source pins).
 * The real SQL (scan, claim, CHECK) is pinned in
 * zelle-bank-feed-postgres.test.js.
 */
const fs = require('fs');
const path = require('path');

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.fn = { now: jest.fn(() => 'NOW()') };
  fn.raw = jest.fn((sql) => sql);
  // The claim's short transaction reuses the per-table recorder.
  fn.transaction = jest.fn(async (work) => { const trx = (table) => fn(table); trx.raw = fn.raw; trx.fn = fn.fn; return work(trx); });
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  gateEnvValue: (name) => ['1', 'true', 'on'].includes(String(process.env[name] || '').toLowerCase()),
  zelleBankReconcileLive: jest.requireActual('../config/feature-gates').zelleBankReconcileLive,
  zelleLastNameMatchLive: jest.requireActual('../config/feature-gates').zelleLastNameMatchLive,
  isEnabled: jest.fn(() => false),
  gates: {},
}));
jest.mock('../services/open-balance', () => ({
  openSelfPayInvoicesByAmountDue: jest.fn(async () => []),
  rowIsSelfPayDue: jest.fn(async () => true),
  MAX_AMOUNT_CANDIDATES: 25,
}));
jest.mock('../services/invoice-manual-payment', () => ({
  recordManualPayment: jest.fn(async (id) => ({ invoice: { id, invoice_number: 'WPC-2026-0600', customer_id: 'cust-1', status: 'paid' }, receipt: { queued: true } })),
}));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => undefined) }));
// Real SQL in zelle-recorded-link-postgres.test.js.
jest.mock('../services/zelle-recorded-link', () => ({ linkRecordedTransfers: jest.fn(async () => 0) }));

const db = require('../models/db');
const OpenBalance = require('../services/open-balance');
const { recordManualPayment } = require('../services/invoice-manual-payment');
const NotificationService = require('../services/notification-service');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const {
  parseZelleBankPayer, isZelleBankCredit, bankZelleText, parseBareNameAccounts, parseBarePersonName, parseBankZellePayer,
} = require('../services/zelle-notice');
const {
  reconcileZelleBankFeed, isZelleBankReconcileEnabled, amountCentsOf, RECORDED_BY, BANK_SOURCE, bankEvidenceHolds, _private,
} = require('../services/zelle-notice-reconciler');

// 2026-10-24 14:00 ET. Rows below are dated relative to it.
const NOW = new Date('2026-10-24T18:00:00Z').getTime();
const TODAY_START_ET = new Date('2026-10-24T04:00:00Z');

const bankRow = (over = {}) => ({
  id: 'bt-1',
  plaid_transaction_id: 'ptx-1',
  account_label: 'capital-one-checking-0001',
  txn_date: '2026-10-24',
  amount: '117.00',
  description: 'Zelle',
  original_description: 'Zelle money received from PAT DOE',
  created_at: new Date('2026-10-24T16:30:00Z'),
  ...over,
});
// The bank row as stored, matching bankRow(): what the claim and the fence read.
const STORED = { txn_date: '2026-10-24', amount: '117.00', direction: 'credit', status: 'unmatched', description: 'Zelle', original_description: 'Zelle money received from PAT DOE', suggestion: null };
const openRow = (over = {}) => ({
  id: 'inv-1', invoice_number: 'WPC-2026-0600', status: 'sent', customer_id: 'cust-1', total: '117.00', credit_applied: 0,
  service_date: '2026-10-20', created_at: new Date('2026-10-20T12:00:00Z'), customer_first_name: 'Pat', customer_last_name: 'Doe', ...over,
});

// Per-table recorder: every call is logged; terminal reads come from queues.
let tables;
function builder(table) {
  const t = tables[table] || (tables[table] = { firsts: [], returning: [], selects: [], calls: [] });
  const b = {};
  const chain = (name) => { b[name] = jest.fn((...args) => { t.calls.push([name, ...args]); if (name === 'where' && args[0] && typeof args[0] === 'object') b.whereArg = args[0]; return b; }); };
  ['where', 'whereIn', 'orWhereIn', 'whereNot', 'whereNull', 'whereNotNull', 'whereRaw', 'whereNotExists', 'orWhere', 'join', 'leftJoin', 'orderBy', 'limit', 'onConflict', 'ignore', 'insert'].forEach(chain);
  b.forUpdate = jest.fn(() => { t.calls.push(['forUpdate']); b.locked = true; return b; });
  b.forShare = jest.fn(() => { t.calls.push(['forShare']); return b; });
  b.first = jest.fn(async (...args) => {
    t.calls.push(['first', ...args]);
    if (b.locked && t.lockedRow !== undefined) return t.lockedRow;
    const queued = t.firsts.length ? t.firsts.shift() : AS_FED;
    // A bank row read (the claim's lock, the fence) sees the row as the scan fed it.
    if (queued === AS_FED) return table === 'bank_transactions' ? asStored(b.whereArg?.plaid_transaction_id) : null;
    return queued;
  });
  b.select = jest.fn(async (...args) => { t.calls.push(['select', ...args]); return t.selects.length ? t.selects.shift() : []; });
  b.update = jest.fn(async (patch) => { t.calls.push(['update', patch]); return 1; });
  // A queued function runs at read time (so a queued failure throws there, not at queue time).
  b.returning = jest.fn(async () => { const v = t.returning.length ? t.returning.shift() : []; return typeof v === 'function' ? v() : v; });
  return b;
}
const BANK = 'bank_transactions as bt';
const NOTICES = 'inbound_payment_notices';
const AS_FED = Symbol('as fed');
let fed;
const asStored = (txnId) => (fed.has(txnId) ? { ...fed.get(txnId), direction: 'credit', status: 'unmatched', suggestion: null } : null);
const feed = (...rows) => { for (const r of rows) fed.set(r.plaid_transaction_id, r); tables[BANK].selects.push(rows); };
// The claim insert's RETURNING row: what the database would hand back.
const claimed = (over = {}) => {
  tables[NOTICES].returning.push([{
    id: 'notice-1', plaid_transaction_id: 'ptx-1', source: BANK_SOURCE, payer_name: 'Pat Doe', amount_cents: 11700, received_at: TODAY_START_ET, claim_token: 'tok-1', ...over,
  }]);
};
const callsOf = (table, method) => (tables[table]?.calls || []).filter(([m]) => m === method).map(([, ...args]) => args);
const closesOf = (table) => callsOf(table, 'update').map(([p]) => p).filter((p) => p.status);
const insertsOf = (table) => callsOf(table, 'insert').map(([p]) => p);
const exactOnly = (rows) => async (cents, opts = {}) => (opts.toleranceCents ? [] : rows);

afterAll(() => { if (typeof Date.now.mockRestore === 'function') Date.now.mockRestore(); });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  tables = {
    [BANK]: { firsts: [], returning: [], selects: [], calls: [] },
    // The settlement fence's FOR UPDATE read of our claim finds it.
    [NOTICES]: { firsts: [], returning: [], selects: [], calls: [], lockedRow: { id: 'notice-1' } },
    emails: { firsts: [], returning: [], selects: [], calls: [] },
    // Bank row reads default to the row as the scan fed it (AS_FED).
    bank_transactions: { firsts: [], returning: [], selects: [], calls: [] },
  };
  fed = new Map();
  db.mockImplementation((table) => builder(table));
  delete process.env.GATE_ZELLE_BANK_RECONCILE;
  delete process.env.GATE_ZELLE_LAST_NAME_MATCH;
  delete process.env.ZELLE_LAST_NAME_DENY_SURNAMES;
  delete process.env.ZELLE_BARE_NAME_ACCOUNTS;
  OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(async () => []);
  OpenBalance.rowIsSelfPayDue.mockImplementation(async () => true);
});

describe('bank-line parser', () => {
  test.each([
    ['Zelle money received from PAT DOE', 'Pat Doe'],
    ['Zelle money received from PAT DOE Conf# AB12CD', 'Pat Doe'],
    ['Zelle money received from Pat Doe; Ref 123', 'Pat Doe'],
    ['ZELLE PAYMENT FROM JANE ROE', 'Jane Roe'],
    ['Zelle money received from Pat.Doe99@Example.com', 'pat.doe99@example.com'],
  ])('%s → %s', (text, payer) => {
    expect(parseZelleBankPayer(text)).toBe(payer);
  });

  test.each(['Zelle', 'ZELLE', 'Mobile Deposit', 'Zelle money received from ', null])('%s names no payer', (text) => {
    expect(parseZelleBankPayer(text)).toBeNull();
  });

  test('the bank\'s own wording is read before Plaid\'s cleaned name, and only a field that mentions Zelle counts', () => {
    expect(bankZelleText({ original_description: 'Zelle money received from PAT DOE', description: 'Zelle' })).toBe('Zelle money received from PAT DOE');
    expect(bankZelleText({ original_description: null, description: 'Zelle money received from Pat Doe' })).toBe('Zelle money received from Pat Doe');
    expect(bankZelleText({ original_description: 'ACH deposit', description: 'Zelle' })).toBe('Zelle');
    expect(bankZelleText({ original_description: 'Mobile Deposit', description: 'Mobile Deposit' })).toBeNull();
  });

  test('money coming back is not a payment', () => {
    expect(isZelleBankCredit({ description: 'Zelle money received from Pat Doe' })).toBe(true);
    expect(isZelleBankCredit({ description: 'Zelle money returned to you' })).toBe(false);
    expect(isZelleBankCredit({ original_description: 'Zelle payment reversal', description: 'Zelle' })).toBe(false);
    expect(isZelleBankCredit({ description: 'TRANSFER DEPOSIT From ....0001' })).toBe(false);
  });

  test('amounts become integer cents, never floats', () => {
    expect(amountCentsOf('117.00')).toBe(11700);
    expect(amountCentsOf('1250.1')).toBe(125010);
    expect(amountCentsOf('0.07')).toBe(7);
    expect(amountCentsOf(117)).toBe(11700);
    expect(amountCentsOf('0.00')).toBeNull();
    expect(amountCentsOf('-5.00')).toBeNull();
    expect(amountCentsOf('abc')).toBeNull();
  });
});

describe('gate', () => {
  test('dev/test: on unless explicitly false; prod: on only when exactly true', () => {
    expect(isZelleBankReconcileEnabled({ NODE_ENV: 'test' })).toBe(true);
    expect(isZelleBankReconcileEnabled({ NODE_ENV: 'test', GATE_ZELLE_BANK_RECONCILE: 'false' })).toBe(false);
    process.env.GATE_ZELLE_BANK_RECONCILE = 'true';
    expect(isZelleBankReconcileEnabled({ NODE_ENV: 'production' })).toBe(true);
    delete process.env.GATE_ZELLE_BANK_RECONCILE;
    expect(isZelleBankReconcileEnabled({ NODE_ENV: 'production' })).toBe(false);
  });

  test('gate off ⇒ the feed is never scanned (stale-claim recovery still runs)', async () => {
    process.env.GATE_ZELLE_BANK_RECONCILE = 'false';
    expect(await reconcileZelleBankFeed({ now: NOW })).toEqual({ skipped: 'gate_off' });
    expect(db).not.toHaveBeenCalledWith(BANK);
    expect(db).toHaveBeenCalledWith(NOTICES);
    expect(recordManualPayment).not.toHaveBeenCalled();
  });
});

describe('the scan', () => {
  test('reads Plaid credits on bank accounts in the window, skips ignored rows and rows that already have a notice', async () => {
    await _private.bankRowsToDecide(NOW);
    const calls = tables[BANK].calls;
    expect(calls).toContainEqual(['join', 'plaid_accounts as pa', 'pa.account_id', 'bt.plaid_account_id']);
    expect(calls).toContainEqual(['where', 'bt.source', 'plaid']);
    expect(calls).toContainEqual(['where', 'bt.direction', 'credit']);
    expect(calls).toContainEqual(['where', 'bt.account_type', 'bank']);
    expect(calls).toContainEqual(['where', 'bt.status', 'unmatched']);
    expect(calls).toContainEqual(['whereRaw', "bt.suggestion->'plaidModified' IS NULL AND bt.suggestion->'plaidRemoved' IS NULL AND bt.suggestion->'plaidDismissed' IS NULL"]);
    expect(calls).toContainEqual(['where', 'bt.txn_date', '>=', '2026-10-10']);
    expect(calls).toContainEqual(['whereRaw', expect.stringContaining('pa.created_at'), [2]]);
    expect(calls.some(([m]) => m === 'whereNotExists')).toBe(true);
    expect(calls).toContainEqual(['limit', 500]);
  });
});

describe('auto-apply', () => {
  test('one exact-cent invoice whose customer corroborates the payer ⇒ recorded via the Zelle tender with the receipt; no alert, no email stamp', async () => {
    feed(bankRow());
    claimed();
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 1, decided: 1, failed: 0 });

    const [claim] = insertsOf(NOTICES);
    expect(claim).toMatchObject({
      plaid_transaction_id: 'ptx-1', source: BANK_SOURCE, payer_name: 'Pat Doe', payer_name_norm: 'patdoe',
      amount_cents: 11700, memo: null, status: 'processing', received_at: TODAY_START_ET,
    });
    expect(claim).not.toHaveProperty('email_id');
    expect(callsOf(NOTICES, 'onConflict')).toEqual([['plaid_transaction_id']]);

    expect(recordManualPayment).toHaveBeenCalledWith('inv-1', expect.objectContaining({
      method: 'zelle', reference: 'Pat Doe', note: '', recordedBy: RECORDED_BY, sendReceipt: true, via: 'both',
      expectedAmountCents: 11700, requireSelfPay: true, automated: true, settlementFence: expect.any(Function),
    }));
    expect(closesOf(NOTICES)[0]).toMatchObject({ status: 'auto_applied', match_method: 'amount_name', matched_invoice_id: 'inv-1', applied_by: RECORDED_BY });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(db).not.toHaveBeenCalledWith('emails');
  });

  test('an invoice created later the same day but before the sync staged the payment still matches', async () => {
    feed(bankRow());
    claimed();
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow({ created_at: new Date('2026-10-24T15:00:00Z') })]));
    await reconcileZelleBankFeed({ now: NOW });
    expect(recordManualPayment).toHaveBeenCalledTimes(1);
  });

  test('a lost claim (another pass owns the transaction) decides nothing', async () => {
    feed(bankRow());
    tables[NOTICES].returning.push([]);
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ owned: 1, decided: 0 });
    expect(recordManualPayment).not.toHaveBeenCalled();
    expect(closesOf(NOTICES)).toEqual([]);
  });
});

describe('parks', () => {
  test('no open invoice near the amount ⇒ parked no_match without an alert (most likely a personal transfer)', async () => {
    feed(bankRow());
    claimed();
    await reconcileZelleBankFeed({ now: NOW });
    expect(closesOf(NOTICES)[0]).toMatchObject({ status: 'parked', park_reason: 'no_match', candidates: '[]' });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  test('an exact amount under another name ⇒ parked name_mismatch with the candidate, and the owner is alerted', async () => {
    feed(bankRow());
    claimed();
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow({ customer_first_name: 'Sam', customer_last_name: 'Roe' })]));
    await reconcileZelleBankFeed({ now: NOW });
    const park = closesOf(NOTICES)[0];
    expect(park).toMatchObject({ status: 'parked', park_reason: 'name_mismatch' });
    expect(JSON.parse(park.candidates)).toEqual([expect.objectContaining({ invoice_id: 'inv-1', exact_amount: true, name_match: false })]);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('payment', "Billing — review Pat Doe's $117.00 Zelle",
      'An open invoice is $117.00, but its customer name does not match the payer.',
      expect.objectContaining({ dedupeKey: 'zelle-notice:notice-1', bellDefault: true, link: '/admin/invoices', detail: 'Source: the bank feed.' }));
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  test('a line that names no payer ⇒ parked parse_failed with the amount\'s candidates; alerted only when a candidate exists', async () => {
    feed(bankRow({ original_description: null, description: 'Zelle' }));
    claimed({ payer_name: null });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    await reconcileZelleBankFeed({ now: NOW });
    expect(insertsOf(NOTICES)[0]).toMatchObject({ payer_name: null, payer_name_norm: null, amount_cents: 11700 });
    const park = closesOf(NOTICES)[0];
    expect(park).toMatchObject({ status: 'parked', park_reason: 'parse_failed' });
    expect(JSON.parse(park.candidates)).toEqual([expect.objectContaining({ invoice_id: 'inv-1', exact_amount: true, name_match: false })]);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('payment', 'Billing — review a $117.00 Zelle payment', 'The bank line does not say who sent it.', expect.any(Object));
    expect(recordManualPayment).not.toHaveBeenCalled();

    jest.clearAllMocks();
    tables[NOTICES].calls = [];
    feed(bankRow({ plaid_transaction_id: 'ptx-2', original_description: null, description: 'Zelle' }));
    claimed({ id: 'notice-2', plaid_transaction_id: 'ptx-2', payer_name: null });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(async () => []);
    await reconcileZelleBankFeed({ now: NOW });
    expect(closesOf(NOTICES)[0]).toMatchObject({ status: 'parked', park_reason: 'parse_failed' });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('a posting day that began more than 72h ago ⇒ parked stale_notice, never auto-settled', async () => {
    feed(bankRow({ txn_date: '2026-10-21', created_at: new Date('2026-10-24T16:30:00Z') }));
    claimed();
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    await reconcileZelleBankFeed({ now: NOW });
    expect(closesOf(NOTICES)[0]).toMatchObject({ status: 'parked', park_reason: 'stale_notice' });
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  test('a posting day inside 72h still settles', async () => {
    feed(bankRow({ txn_date: '2026-10-22' }));
    claimed();
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    await reconcileZelleBankFeed({ now: NOW });
    expect(recordManualPayment).toHaveBeenCalledTimes(1);
  });

  test('an invoice created after the sync staged the payment is never auto-matched (it stays a candidate)', async () => {
    feed(bankRow({ created_at: new Date('2026-10-24T16:30:00Z') }));
    claimed();
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow({ created_at: new Date('2026-10-24T17:00:00Z') })]));
    await reconcileZelleBankFeed({ now: NOW });
    const park = closesOf(NOTICES)[0];
    expect(park).toMatchObject({ status: 'parked', park_reason: 'no_match' });
    expect(JSON.parse(park.candidates)).toHaveLength(1);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  test('a same-payer same-amount transfer recorded in the last 14 days ⇒ parked possible_duplicate', async () => {
    feed(bankRow());
    claimed();
    tables[NOTICES].firsts.push({ id: 'notice-earlier' });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    await reconcileZelleBankFeed({ now: NOW });
    expect(closesOf(NOTICES)[0]).toMatchObject({ status: 'parked', park_reason: 'possible_duplicate' });
    expect(recordManualPayment).not.toHaveBeenCalled();
  });
});

describe('the bank must still list the credit as it was read', () => {
  test.each([
    ['corrected to another amount', { ...STORED, amount: '17.00' }],
    ['now a debit', { ...STORED, direction: 'debit' }],
    ['naming another payer', { ...STORED, original_description: 'Zelle money received from SAM ROE' }],
    ['moved to another posting day', { ...STORED, txn_date: '2026-10-23' }],
    ['withdrawn on a frozen row', { ...STORED, suggestion: { plaidRemoved: true } }],
    ['a correction waiting on the operator', { ...STORED, suggestion: { plaidModified: { amount: 17 } } }],
    ['a withdrawal the operator dismissed (old values kept)', { ...STORED, suggestion: { plaidDismissed: { removed: true } } }],
    ['ignored as personal in Bank Import', { ...STORED, status: 'ignored' }],
    ['linked as something else in Bank Import', { ...STORED, status: 'matched_expense' }],
    ['gone', null],
  ])('%s ⇒ the fence refuses before anything is recorded, and the notice parks apply_failed', async (_label, bankNow) => {
    feed(bankRow());
    claimed();
    tables.bank_transactions.firsts.push(AS_FED, bankNow); // the claim's read, then the fence's
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    // recordManualPayment's contract: the fence runs pre-lock first, and false is a 409 with nothing written.
    recordManualPayment.mockImplementationOnce(async (_id, opts) => {
      if (!(await opts.settlementFence(db))) {
        throw Object.assign(new Error('The settlement claim was lost before the payment could be recorded (the notice was reclaimed, or the bank changed or withdrew the payment) — nothing was recorded'), { statusCode: 409 });
      }
      throw new Error('the fence held — this test expects a refusal');
    });
    await reconcileZelleBankFeed({ now: NOW });
    expect(closesOf(NOTICES)[0]).toMatchObject({ status: 'parked', park_reason: 'apply_failed', apply_error: expect.stringMatching(/bank changed or withdrew/) });
    expect(callsOf('bank_transactions', 'where')).toContainEqual([{ plaid_transaction_id: 'ptx-1' }]);
  });

  test('the settlement fence re-checks the claim and the bank row, locking the row FOR SHARE under the invoice lock', async () => {
    feed(bankRow());
    claimed();
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    await reconcileZelleBankFeed({ now: NOW });
    const { settlementFence } = recordManualPayment.mock.calls[0][1];
    // A fake payment connection: the notice claim, then the bank row.
    const fenceConn = (reads) => {
      const seen = [];
      const conn = (table) => {
        const q = { table, locks: [] };
        seen.push(q);
        const b = {
          where: jest.fn((w) => { q.where = w; return b; }),
          forUpdate: jest.fn(() => { q.locks.push('update'); return b; }),
          forShare: jest.fn(() => { q.locks.push('share'); return b; }),
          first: jest.fn(async () => reads[table]),
        };
        return b;
      };
      conn.raw = (sql) => sql;
      return { conn, seen };
    };
    const ok = fenceConn({ inbound_payment_notices: { id: 'notice-1' }, bank_transactions: STORED });
    expect(await settlementFence(ok.conn, { id: 'inv-1' })).toBe(true);
    expect(ok.seen.map(({ table, locks }) => [table, locks])).toEqual([['inbound_payment_notices', ['update']], ['bank_transactions', ['share']]]);
    expect(ok.seen[0].where).toEqual({ id: 'notice-1', status: 'processing', claim_token: 'tok-1' });

    const preLock = fenceConn({ inbound_payment_notices: { id: 'notice-1' }, bank_transactions: STORED });
    expect(await settlementFence(preLock.conn)).toBe(true);
    expect(preLock.seen[1].locks).toEqual([]); // the pre-lock read takes no row lock

    const corrected = fenceConn({ inbound_payment_notices: { id: 'notice-1' }, bank_transactions: { ...STORED, amount: '17.00' } });
    expect(await settlementFence(corrected.conn, { id: 'inv-1' })).toBe(false);
    const lostClaim = fenceConn({ inbound_payment_notices: undefined, bank_transactions: STORED });
    expect(await settlementFence(lostClaim.conn, { id: 'inv-1' })).toBe(false);
    expect(lostClaim.seen).toHaveLength(1); // a lost claim never reads the bank row
  });

  test('a correction to a returned transfer is no longer payment evidence, even for a notice with no payer named', async () => {
    const notice = { plaid_transaction_id: 'ptx-1', amount_cents: 11700, payer_name: null, received_at: TODAY_START_ET };
    const conn = (row) => {
      const c = () => { const b = { where: () => b, forShare: () => b, first: async () => row }; return b; };
      c.raw = (sql) => sql;
      return c;
    };
    const unnamed = { ...STORED, description: 'Zelle', original_description: 'Zelle' }; // parked: payer unreadable
    expect(await bankEvidenceHolds(conn(unnamed), notice)).toBe(true);
    // accepted in Bank Import: no flag left; cents, day and the unnamed payer still match
    const returned = { ...unnamed, original_description: 'Zelle money returned to you' };
    expect(await bankEvidenceHolds(conn(returned), notice)).toBe(false);
  });
});

describe('the claim and money already recorded', () => {
  test('the claim locks the bank row and refuses a row the bank changed since the scan', async () => {
    feed(bankRow());
    tables.bank_transactions.firsts.push({ ...STORED, amount: '17.00' });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ owned: 1, decided: 0 });
    expect(callsOf('bank_transactions', 'forUpdate')).toHaveLength(1);
    expect(insertsOf(NOTICES)).toEqual([]);
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  test('a recorded payment the bank no longer reports as recorded raises one check alert per notice — even with the gate off', async () => {
    process.env.GATE_ZELLE_BANK_RECONCILE = 'false';
    const settled = (id, bankRow) => ({ id, source: BANK_SOURCE, payer_name: 'Pat Doe', amount_cents: 11700, received_at: TODAY_START_ET, matched_invoice_id: `inv-${id}`,
      ...(bankRow ? { bank_row_id: `bt-${id}`, ...bankRow } : { bank_row_id: null }) });
    tables['inbound_payment_notices as n'] = { firsts: [], returning: [], selects: [[
      settled('same', STORED), // still reported as recorded
      settled('filed', { ...STORED, status: 'ignored' }), // Bank Import's filing is not a bank change
      settled('gone', null),
      settled('pending', { ...STORED, suggestion: { plaidModified: { amount: 17 } } }),
      settled('dismissed', { ...STORED, suggestion: { plaidDismissed: { removed: true } } }),
      settled('accepted', { ...STORED, amount: '17.00' }), // a correction accepted in Bank Import
      // an unnamed payer's credit corrected to a returned transfer keeps cents, day and payer
      { ...settled('returned', { ...STORED, description: 'Zelle', original_description: 'Zelle money returned to you' }), payer_name: null },
    ]], calls: [] };
    expect(await reconcileZelleBankFeed({ now: NOW })).toEqual({ skipped: 'gate_off' });
    const calls = tables['inbound_payment_notices as n'].calls;
    expect(calls).toContainEqual(['leftJoin', 'bank_transactions as bt', 'bt.plaid_transaction_id', 'n.plaid_transaction_id']);
    expect(calls).toContainEqual(['whereIn', 'n.status', ['auto_applied', 'applied']]);
    const keys = NotificationService.notifyAdmin.mock.calls.map(([, , , opts]) => opts.dedupeKey);
    expect(keys).toEqual(['gone', 'pending', 'dismissed', 'accepted', 'returned'].map((id) => `zelle-notice:${id}:bank-changed`));
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('payment', "Billing — check the bank change on Pat Doe's $117.00 Zelle",
      'The bank changed or withdrew this Zelle after the portal recorded it on the invoice.',
      expect.objectContaining({ dedupeKey: 'zelle-notice:gone:bank-changed', bellDefault: true, link: '/admin/invoices?invoice=inv-gone' }));
  });
});

describe('rows the pass does not decide', () => {
  test('money coming back is skipped without a claim', async () => {
    feed(bankRow({ original_description: 'Zelle money returned to you', description: 'Zelle' }));
    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 1, skipped: 1, decided: 0 });
    expect(insertsOf(NOTICES)).toEqual([]);
  });

  test('one failing row never stops the next; the failed one has no claim, so the next pass reads it again', async () => {
    feed(bankRow({ plaid_transaction_id: 'ptx-bad' }), bankRow({ plaid_transaction_id: 'ptx-2' }));
    tables[NOTICES].returning.push(() => { throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }); });
    claimed({ id: 'notice-2', plaid_transaction_id: 'ptx-2' });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));
    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 2, decided: 1, failed: 1 });
    expect(recordManualPayment).toHaveBeenCalledTimes(1);
  });
});

describe('alerts follow docs/admin-notifications.md', () => {
  const { parkedAlert, receiptCheckAlert, lateSettlementAlert } = _private;
  const REASONS = ['no_match', 'multiple_matches', 'name_mismatch', 'possible_duplicate', 'sender_unverified', 'parse_failed', 'apply_failed', 'stale_notice'];
  const candidates = [{ invoice_id: 'inv-1' }];

  test.each(REASONS)('%s composes for both sources and every payer shape', (reason) => {
    for (const source of [BANK_SOURCE, 'capitalone_zelle']) {
      for (const notice of [
        { id: 'n-1', source, payer_name: 'Pat Doe', amount_cents: 11700 },
        { id: 'n-2', source, payer_name: 'Maximiliana Wolfeschlegelsteinhausen-Bergerdorff', amount_cents: 1234567 },
        { id: 'n-3', source, payer_name: null, amount_cents: null },
        { id: 'n-4', source, payer_name: 'pat.doe99@example.com', amount_cents: 500 },
      ]) {
        const alert = parkedAlert(notice, reason, { candidates, applyError: 'PaymentIntent in flight' });
        expect(() => composeAdminAlert(alert.spec)).not.toThrow();
        expect(alert.opts.dedupeKey).toBe(`zelle-notice:${notice.id}`);
      }
    }
  });

  test('only a bank-feed no_match or parse_failed with no candidate at all is quiet', () => {
    const bank = { id: 'n-1', source: BANK_SOURCE, payer_name: 'Pat Doe', amount_cents: 11700 };
    expect(parkedAlert(bank, 'no_match', { candidates: [] })).toBeNull();
    expect(parkedAlert(bank, 'parse_failed', { candidates: null })).toBeNull();
    expect(parkedAlert(bank, 'no_match', { candidates })).not.toBeNull();
    expect(parkedAlert(bank, 'stale_notice', { candidates: [] })).not.toBeNull();
    expect(parkedAlert({ ...bank, source: 'capitalone_zelle' }, 'no_match', { candidates: [] })).not.toBeNull();
  });

  test('the receipt-check, late-settlement and bank-change alerts compose and open the invoice', () => {
    const notice = { id: 'n-1', source: BANK_SOURCE, payer_name: 'Pat Doe', amount_cents: 11700, matched_invoice_id: 'inv-1' };
    const invoice = { id: 'inv-1', invoice_number: 'WPC-2026-0600' };
    for (const alert of [receiptCheckAlert(notice, invoice), lateSettlementAlert(notice, invoice), _private.bankChangedAlert(notice)]) {
      const composed = composeAdminAlert(alert.spec);
      expect(composed.link).toBe('/admin/invoices?invoice=inv-1');
      expect(composed.metadata.subject).toEqual({ type: 'invoice', id: 'inv-1' });
    }
  });
});

describe('wiring (source pins)', () => {
  test('the hourly Plaid sync job runs the bank-feed pass after the sync, isolated from it', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'scheduler.js'), 'utf8');
    const job = src.slice(src.indexOf("runExclusive('plaid-bank-sync'"));
    expect(job.indexOf('syncAllItems()')).toBeGreaterThan(-1);
    expect(job.indexOf('reconcileZelleBankFeed()')).toBeGreaterThan(job.indexOf('syncAllItems()'));
    expect(job.slice(job.indexOf('reconcileZelleBankFeed()'), job.indexOf('reconcileZelleBankFeed()') + 200)).toMatch(/\.catch\(/);
  });

  test('the Plaid sync asks for the bank\'s own wording and stores it beside the cleaned name', () => {
    const client = fs.readFileSync(path.join(__dirname, '..', 'services', 'plaid-client.js'), 'utf8');
    expect(client).toMatch(/include_original_description: true/);
    const { mapTransaction } = require('../services/plaid-sync');
    const account = { account_label: 'capital-one-checking-0001', account_type: 'bank', enabled: true, sync_from: '2026-01-01' };
    const txn = { transaction_id: 't-1', account_id: 'a-1', amount: -117, date: '2026-10-24', name: 'Zelle', original_description: '  Zelle money received from  PAT DOE ', pending: false, iso_currency_code: 'USD' };
    expect(mapTransaction(txn, account).row).toMatchObject({ description: 'Zelle', original_description: 'Zelle money received from PAT DOE', direction: 'credit', amount: 117 });
    expect(mapTransaction({ ...txn, original_description: undefined }, account).row.original_description).toBeNull();
  });
});

describe('bare person-name accounts (ZELLE_BARE_NAME_ACCOUNTS)', () => {
  const ACCOUNTS = parseBareNameAccounts(' capital-one-checking-0001 , , Other-Acct ');

  test('parseBarePersonName accepts 2-5 word person names and rejects non-person wording', () => {
    expect(parseBarePersonName('PAT DOE')).toBe('Pat Doe');
    expect(parseBarePersonName('Mary Ann Jones')).toBe('Mary Ann Jones');
    expect(parseBarePersonName('Pat M. Doe')).toBe('Pat M. Doe');
    expect(parseBarePersonName('José Nuñez')).toBe('José Nuñez');

    expect(parseBarePersonName('STRIPE')).toBeNull();
    expect(parseBarePersonName('Zelle')).toBeNull();
    expect(parseBarePersonName('IRS 310')).toBeNull();
    expect(parseBarePersonName('Monthly Interest Paid')).toBeNull();
    expect(parseBarePersonName('PAYPAL INST XFER')).toBeNull();
    expect(parseBarePersonName('Mobile Deposit')).toBeNull();
    expect(parseBarePersonName('Capital One Bank')).toBeNull();
    expect(parseBarePersonName('Home Depot')).toBeNull();
    expect(parseBarePersonName('Acme Services LLC')).toBeNull();
    expect(parseBarePersonName('Zelle money returned to you')).toBeNull();
    expect(parseBarePersonName('A B')).toBeNull();
  });

  test('bare person names only match configured accounts and never override explicit Zelle wording', () => {
    const bareRow = bankRow({ description: 'PAT DOE', original_description: 'PAT DOE' });
    expect(isZelleBankCredit(bareRow)).toBe(false);
    expect(parseBankZellePayer(bareRow)).toBeNull();
    expect(isZelleBankCredit(bareRow, { bareNameAccounts: ACCOUNTS })).toBe(true);
    expect(parseBankZellePayer(bareRow, { bareNameAccounts: ACCOUNTS })).toBe('Pat Doe');

    const unconfiguredRow = { ...bareRow, account_label: 'capital-one-checking-9999' };
    expect(isZelleBankCredit(unconfiguredRow, { bareNameAccounts: ACCOUNTS })).toBe(false);
    expect(parseBankZellePayer(unconfiguredRow, { bareNameAccounts: ACCOUNTS })).toBeNull();

    const returnedRow = bankRow({ description: 'Zelle', original_description: 'Zelle money returned to you' });
    expect(isZelleBankCredit(returnedRow, { bareNameAccounts: ACCOUNTS })).toBe(false);
    expect(parseBankZellePayer(returnedRow, { bareNameAccounts: ACCOUNTS })).toBeNull();

    const bareZelleWordRow = bankRow({ description: 'Zelle', original_description: 'Zelle' });
    expect(parseBankZellePayer(bareZelleWordRow, { bareNameAccounts: ACCOUNTS })).toBeNull();
  });

  test('auto-applies a bare person-name credit on a configured account and skips non-person rows without claiming', async () => {
    process.env.ZELLE_BARE_NAME_ACCOUNTS = 'capital-one-checking-0001';
    const bareCredit = bankRow({ plaid_transaction_id: 'ptx-bare', description: 'PAT DOE', original_description: 'PAT DOE' });
    const stripeCredit = bankRow({ plaid_transaction_id: 'ptx-stripe', description: 'STRIPE', original_description: 'STRIPE', amount: '1250.00' });
    const interestCredit = bankRow({ plaid_transaction_id: 'ptx-int', description: 'Monthly Interest Paid', original_description: 'Monthly Interest Paid', amount: '0.37' });
    feed(bareCredit, stripeCredit, interestCredit);
    fed.set('ptx-bare', bareCredit);
    claimed({ id: 'notice-bare', plaid_transaction_id: 'ptx-bare', payer_name: 'Pat Doe' });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));

    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 3, decided: 1, skipped: 2, failed: 0 });
    expect(insertsOf(NOTICES)).toHaveLength(1);
    expect(insertsOf(NOTICES)[0]).toMatchObject({ plaid_transaction_id: 'ptx-bare', payer_name: 'Pat Doe', payer_name_norm: 'patdoe' });
    expect(recordManualPayment).toHaveBeenCalledWith('inv-1', expect.objectContaining({
      method: 'zelle', reference: 'Pat Doe', expectedAmountCents: 11700,
    }));
  });

  test('bankEvidenceHolds and alertChangedSettlements respect bare-name account config and detect payer/amount edits', async () => {
    process.env.ZELLE_BARE_NAME_ACCOUNTS = 'capital-one-checking-0001';
    const bareStored = { ...STORED, account_label: 'capital-one-checking-0001', description: 'PAT DOE', original_description: 'PAT DOE' };
    const notice = { id: 'n-bare', plaid_transaction_id: 'ptx-bare', source: BANK_SOURCE, payer_name: 'Pat Doe', amount_cents: 11700, received_at: TODAY_START_ET, matched_invoice_id: 'inv-1' };
    const conn = (row) => {
      const c = () => { const b = { where: () => b, forShare: () => b, first: async () => row }; return b; };
      c.raw = (sql) => sql;
      return c;
    };
    expect(await bankEvidenceHolds(conn(bareStored), notice)).toBe(true);
    expect(await bankEvidenceHolds(conn({ ...bareStored, original_description: 'SAM ROE', description: 'SAM ROE' }), notice)).toBe(false);
    expect(await bankEvidenceHolds(conn({ ...bareStored, amount: '99.00' }), notice)).toBe(false);

    tables['inbound_payment_notices as n'] = { firsts: [], returning: [], selects: [[
      { ...notice, bank_row_id: 'bt-1', ...bareStored },
      { ...notice, id: 'n-changed', bank_row_id: 'bt-2', ...bareStored, original_description: 'SAM ROE', description: 'SAM ROE' },
    ]], calls: [] };
    expect(await _private.alertChangedSettlements()).toBe(1);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('payment', "Billing — check the bank change on Pat Doe's $117.00 Zelle",
      expect.any(String), expect.objectContaining({ dedupeKey: 'zelle-notice:n-changed:bank-changed' }));

    // Removing the account from ZELLE_BARE_NAME_ACCOUNTS later does not invalidate
    // historical bare-name notices, while genuine bank edits still alert.
    jest.clearAllMocks();
    delete process.env.ZELLE_BARE_NAME_ACCOUNTS;
    expect(await bankEvidenceHolds(conn(bareStored), notice)).toBe(true);
    expect(await bankEvidenceHolds(conn({ ...bareStored, original_description: 'SAM ROE', description: 'SAM ROE' }), notice)).toBe(false);
    tables['inbound_payment_notices as n'] = { firsts: [], returning: [], selects: [[
      { ...notice, bank_row_id: 'bt-1', ...bareStored },
      { ...notice, id: 'n-edited', bank_row_id: 'bt-2', ...bareStored, amount: '99.00' },
      { ...notice, id: 'n-returned', bank_row_id: 'bt-3', ...bareStored, original_description: 'Zelle money returned to you', description: 'Zelle' },
    ]], calls: [] };
    expect(await _private.alertChangedSettlements()).toBe(2);
    expect(NotificationService.notifyAdmin.mock.calls.map(([, , , opts]) => opts.dedupeKey)).toEqual([
      'zelle-notice:n-edited:bank-changed',
      'zelle-notice:n-returned:bank-changed',
    ]);
  });

  test('paginates past a full page of skipped non-person credits so eligible payments on later pages still settle', async () => {
    process.env.ZELLE_BARE_NAME_ACCOUNTS = 'capital-one-checking-0001';
    const skip1 = bankRow({ id: 'bt-1', plaid_transaction_id: 'ptx-skip-1', description: 'STRIPE', original_description: 'STRIPE', amount: '500.00', created_at: new Date('2026-10-24T12:00:00Z') });
    const skip2 = bankRow({ id: 'bt-2', plaid_transaction_id: 'ptx-skip-2', description: 'Mobile Deposit', original_description: 'Mobile Deposit', amount: '200.00', created_at: new Date('2026-10-24T13:00:00Z') });
    const payRow = bankRow({ id: 'bt-3', plaid_transaction_id: 'ptx-pay', description: 'PAT DOE', original_description: 'PAT DOE', created_at: new Date('2026-10-24T14:00:00Z') });
    tables[BANK].selects.push([skip1, skip2], [payRow]);
    fed.set('ptx-pay', payRow);
    claimed({ id: 'notice-pay', plaid_transaction_id: 'ptx-pay', payer_name: 'Pat Doe' });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([openRow()]));

    expect(await reconcileZelleBankFeed({ now: NOW, pageSize: 2 })).toMatchObject({ read: 3, decided: 1, skipped: 2, failed: 0 });
    expect(tables[BANK].calls.filter(([m]) => m === 'limit')).toEqual([['limit', 2], ['limit', 2]]);
    expect(tables[BANK].calls.some(([m, sql]) => m === 'whereRaw' && String(sql).includes('(bt.txn_date, bt.created_at, bt.id) >'))).toBe(true);
    expect(recordManualPayment).toHaveBeenCalledTimes(1);
  });
});

describe('last-name ranking, dark GATE_ZELLE_LAST_NAME_MATCH, and cross-apply mismatch lesson check', () => {
  const mercerInv = openRow({
    id: 'inv-mercer', invoice_number: 'WPC-2026-0041', customer_id: 'cust-mercer',
    total: '350.00', service_date: '2026-09-30T00:00:00.000Z',
    created_at: new Date('2026-09-30T15:19:00Z'),
    customer_first_name: 'Alex', customer_last_name: 'Mercer',
  });
  const vanceInv = openRow({
    id: 'inv-vance', invoice_number: 'WPC-2026-0092', customer_id: 'cust-vance',
    total: '350.00', service_date: '2026-10-24T00:00:00.000Z',
    created_at: new Date('2026-10-24T12:00:00Z'),
    customer_first_name: 'Sam', customer_last_name: 'Vance',
  });

  test('parks household payer as name_mismatch when GATE_ZELLE_LAST_NAME_MATCH is off, ranking surname match above older unrelated invoice', async () => {
    feed(bankRow({ plaid_transaction_id: 'ptx-household', amount: '350.00', original_description: 'Zelle money received from PAT VANCE' }));
    claimed({ id: 'notice-household', plaid_transaction_id: 'ptx-household', payer_name: 'Pat Vance', amount_cents: 35000 });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([mercerInv, vanceInv]));

    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 1, decided: 1, failed: 0 });
    expect(recordManualPayment).not.toHaveBeenCalled();
    const parked = closesOf(NOTICES).find((u) => u.status === 'parked');
    expect(parked.park_reason).toBe('name_mismatch');
    const cands = JSON.parse(parked.candidates);
    expect(cands.map((c) => c.invoice_id)).toEqual(['inv-vance', 'inv-mercer']);
    expect(cands[0]).toMatchObject({ invoice_id: 'inv-vance', exact_amount: true, name_match: false, last_name_match: true });
    expect(cands[1]).toMatchObject({ invoice_id: 'inv-mercer', exact_amount: true, name_match: false, last_name_match: false });
  });

  test('auto-applies unique household surname match under GATE_ZELLE_LAST_NAME_MATCH=true when all 7 guardrails pass and fences customer identity under lock', async () => {
    process.env.GATE_ZELLE_LAST_NAME_MATCH = 'true';
    feed(bankRow({ plaid_transaction_id: 'ptx-household', amount: '350.00', original_description: 'Zelle money received from PAT VANCE' }));
    claimed({ id: 'notice-household', plaid_transaction_id: 'ptx-household', payer_name: 'Pat Vance', amount_cents: 35000 });
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-vance', last_name: 'Vance' }]], calls: [] };
    tables.bank_transactions.firsts.push(AS_FED, AS_FED, AS_FED);
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([mercerInv, vanceInv]));

    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 1, decided: 1, failed: 0 });
    expect(recordManualPayment).toHaveBeenCalledWith('inv-vance', expect.objectContaining({
      method: 'zelle', reference: 'Pat Vance', expectedAmountCents: 35000,
    }));
    const { settlementFence } = recordManualPayment.mock.calls[0][1];
    // Happy path under lock passes when customer & uniqueness still hold
    tables[NOTICES].firsts.push({ id: 'notice-household' });
    tables.bank_transactions.firsts.push(AS_FED);
    tables.customers.firsts.push({ id: 'cust-vance', last_name: 'Vance' });
    tables.customers.selects.push([{ id: 'cust-vance', last_name: 'Vance' }]);
    expect(await settlementFence(db, { id: 'inv-vance', customer_id: 'cust-vance' })).toBe(true);
    // Concurrent customer merge before lock aborts settlement
    tables[NOTICES].firsts.push({ id: 'notice-household' });
    tables.bank_transactions.firsts.push(AS_FED);
    expect(await settlementFence(db, { id: 'inv-vance', customer_id: 'cust-merged-other' })).toBe(false);
    // Concurrent surname collision under lock aborts settlement
    tables[NOTICES].firsts.push({ id: 'notice-household' });
    tables.bank_transactions.firsts.push(AS_FED);
    tables.customers.firsts.push({ id: 'cust-vance', last_name: 'Vance' });
    tables.customers.selects.push([{ id: 'cust-vance', last_name: 'Vance' }, { id: 'cust-dup', last_name: 'Vance' }]);
    expect(await settlementFence(db, { id: 'inv-vance', customer_id: 'cust-vance' })).toBe(false);
    const applied = closesOf(NOTICES).find((u) => u.status === 'auto_applied');
    expect(applied).toMatchObject({ status: 'auto_applied', match_method: 'amount_last_name', matched_invoice_id: 'inv-vance' });
  });

  test('refuses last-name auto-apply on denied surname, >30d age, accented/duplicate surname, compound-vs-simple ambiguity, or ignored prefixed bank credit', async () => {
    process.env.GATE_ZELLE_LAST_NAME_MATCH = 'true';
    const baseOpts = { cutoffMs: NOW, noticeId: 'notice-1' };

    // 1. Owner family surname denied (all other guardrails satisfied so ONLY the deny list blocks it)
    const ownerInv = openRow({ id: 'inv-b', customer_id: 'cust-b', customer_first_name: 'Jordan', customer_last_name: 'Benetti', created_at: new Date('2026-10-20T12:00:00Z') });
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-b', last_name: 'Benetti' }]], calls: [] };
    expect(await _private.resolveLastNameAutoMatch({ payerName: 'Morgan Benetti', amountCents: 11700 }, [ownerInv], [ownerInv], baseOpts)).toBeNull();

    // 2. Invoice older than 30 days
    const oldVance = { ...vanceInv, created_at: new Date('2026-09-10T12:00:00Z') };
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-vance', last_name: 'Vance' }]], calls: [] };
    expect(await _private.resolveLastNameAutoMatch({ payerName: 'Pat Vance', amountCents: 35000 }, [oldVance], [oldVance], baseOpts)).toBeNull();

    // 3. Accented spelling collision across all customer records (Nunez vs Nuñez)
    const nunezInv = openRow({ id: 'inv-n', customer_id: 'cust-n1', customer_first_name: 'Jose', customer_last_name: 'Nunez', created_at: new Date('2026-10-20T12:00:00Z') });
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-n1', last_name: 'Nunez' }, { id: 'cust-n2', last_name: 'Nuñez' }]], calls: [] };
    expect(await _private.resolveLastNameAutoMatch({ payerName: 'Maria Nunez', amountCents: 11700 }, [nunezInv], [nunezInv], baseOpts)).toBeNull();
    expect(tables.customers.calls.some(([m]) => m === 'whereNull')).toBe(false);

    // 4. Compound/multi-word payer surname rejected even when only the trailing surname has an open invoice
    const simpleInv = openRow({ id: 'inv-l', customer_id: 'cust-l', customer_first_name: 'Luis', customer_last_name: 'Lopez', created_at: new Date('2026-10-20T12:00:00Z') });
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-l', last_name: 'Lopez' }]], calls: [] };
    expect(await _private.resolveLastNameAutoMatch({ payerName: 'Pat Garcia Lopez', amountCents: 11700 }, [simpleInv], [simpleInv], baseOpts)).toBeNull();

    // 5. Prior ignored/no_match notice from same payer in reversed "Last, First" format
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-vance', last_name: 'Vance' }]], calls: [] };
    tables['inbound_payment_notices as pn'] = { firsts: [], returning: [], selects: [[{ id: 'prev-notice', payer_name: 'Vance, Pat' }]], calls: [] };
    expect(await _private.resolveLastNameAutoMatch({ payerName: 'Pat Vance', amountCents: 35000 }, [vanceInv], [vanceInv], baseOpts)).toBeNull();

    // 6. Prior ignored prefixed Zelle bank transaction in alternate format blocks auto-apply
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-vance', last_name: 'Vance' }]], calls: [] };
    tables['inbound_payment_notices as pn'] = { firsts: [], returning: [], selects: [[]], calls: [] };
    tables['bank_transactions as ib'] = {
      firsts: [], returning: [], calls: [],
      selects: [[{ id: 'bt-ign', account_label: 'capital-one-checking-0001', description: 'Zelle', original_description: 'Zelle money received from VANCE, PAT' }]],
    };
    expect(await _private.resolveLastNameAutoMatch({ payerName: 'Pat Vance', amountCents: 35000 }, [vanceInv], [vanceInv], baseOpts)).toBeNull();
  });

  test('parks as multiple_matches when rowIsSelfPayDue hits a payer resolve failure on a sibling invoice', async () => {
    process.env.GATE_ZELLE_LAST_NAME_MATCH = 'true';
    const vanceInv2 = openRow({
      id: 'inv-vance-2', invoice_number: 'WPC-2026-0093', customer_id: 'cust-vance',
      total: '350.00', service_date: '2026-10-22T00:00:00.000Z',
      created_at: new Date('2026-10-22T12:00:00Z'),
      customer_first_name: 'Sam', customer_last_name: 'Vance',
    });
    feed(bankRow({ plaid_transaction_id: 'ptx-incomplete', amount: '350.00', original_description: 'Zelle money received from PAT VANCE' }));
    claimed({ id: 'notice-incomplete', plaid_transaction_id: 'ptx-incomplete', payer_name: 'Pat Vance', amount_cents: 35000 });
    tables.customers = { firsts: [], returning: [], selects: [[{ id: 'cust-vance', last_name: 'Vance' }]], calls: [] };
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(exactOnly([vanceInv, vanceInv2]));
    OpenBalance.rowIsSelfPayDue.mockImplementation(async (_cid, row, opts = {}) => {
      if (row.id === 'inv-vance-2') {
        opts.onResolveFailure?.(new Error('payer lookup down'));
        return false;
      }
      return true;
    });

    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 1, decided: 1, failed: 0 });
    expect(recordManualPayment).not.toHaveBeenCalled();
    expect(closesOf(NOTICES).find((u) => u.status === 'parked')).toMatchObject({ park_reason: 'multiple_matches' });
  });

  test('paginates exact-amount candidates past 25 rows so a newer household surname match ranks first in the picker', async () => {
    const page1 = Array.from({ length: 25 }, (_, i) => openRow({
      id: `inv-old-${i}`, invoice_number: `WPC-2026-02${String(i).padStart(2, '0')}`,
      customer_id: `cust-old-${i}`, customer_first_name: 'Casey', customer_last_name: `Other${i}`,
      total: '350.00', service_date: '2026-09-01T00:00:00.000Z',
      created_at: new Date('2026-09-01T12:00:00Z'), cursor_created_at: '2026-09-01T12:00:00.000000+00',
    }));
    feed(bankRow({ plaid_transaction_id: 'ptx-page2', amount: '350.00', original_description: 'Zelle money received from PAT VANCE' }));
    claimed({ id: 'notice-page2', plaid_transaction_id: 'ptx-page2', payer_name: 'Pat Vance', amount_cents: 35000 });
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(async (cents, opts = {}) => {
      if (opts.toleranceCents) return [];
      return opts.after ? [vanceInv] : page1;
    });

    expect(await reconcileZelleBankFeed({ now: NOW })).toMatchObject({ read: 1, decided: 1, failed: 0 });
    expect(recordManualPayment).not.toHaveBeenCalled();
    const parked = closesOf(NOTICES).find((u) => u.status === 'parked');
    expect(parked.park_reason).toBe('multiple_matches');
    const cands = JSON.parse(parked.candidates);
    expect(cands).toHaveLength(25);
    expect(cands[0]).toMatchObject({ invoice_id: 'inv-vance', last_name_match: true });
  });

  test('alertCrossAppliedMismatches paginates past 25 exact-amount invoices and raises a valid Billing alert', async () => {
    tables['inbound_payment_notices as mn'] = {
      firsts: [], returning: [], calls: [],
      selects: [[{
        id: 'notice-household', source: BANK_SOURCE, payer_name: 'Pat Vance', amount_cents: 35000,
        matched_invoice_id: 'inv-mercer', matched_invoice_number: 'WPC-2026-0041',
        matched_first_name: 'Alex', matched_last_name: 'Mercer',
        applied_at: new Date('2026-10-24T17:00:00Z'),
      }]],
    };
    const page1 = Array.from({ length: 25 }, (_, i) => openRow({
      id: `inv-other-${i}`, invoice_number: `WPC-2026-01${String(i).padStart(2, '0')}`,
      customer_id: `cust-other-${i}`, customer_first_name: 'Casey', customer_last_name: `Other${i}`,
      total: '350.00', created_at: new Date('2026-10-01T12:00:00Z'), cursor_created_at: '2026-10-01T12:00:00.000000+00',
    }));
    OpenBalance.openSelfPayInvoicesByAmountDue.mockImplementation(async (cents, opts = {}) => (
      opts.after ? [vanceInv] : page1
    ));

    expect(await _private.alertCrossAppliedMismatches({ now: NOW })).toBe(1);
    expect(OpenBalance.openSelfPayInvoicesByAmountDue).toHaveBeenCalledWith(35000, {
      after: { created_at: '2026-10-01T12:00:00.000000+00', id: 'inv-other-24' },
    });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith(
      'payment',
      "Billing — check Pat Vance's $350.00 Zelle",
      expect.stringContaining('WPC-2026-0041'),
      expect.objectContaining({
        dedupeKey: 'zelle-notice:notice-household:mismatch',
        bellDefault: true,
        link: '/admin/invoices?invoice=inv-mercer',
        detail: expect.stringContaining('Alex Mercer'),
      }),
    );
    const alert = _private.crossAppliedMismatchAlert({
      id: 'notice-household', source: BANK_SOURCE, payer_name: 'Pat Vance', amount_cents: 35000,
      matched_invoice_id: 'inv-mercer', matched_invoice_number: 'WPC-2026-0041',
      matched_first_name: 'Alex', matched_last_name: 'Mercer',
    }, vanceInv);
    expect(() => composeAdminAlert(alert.spec)).not.toThrow();
  });
});
