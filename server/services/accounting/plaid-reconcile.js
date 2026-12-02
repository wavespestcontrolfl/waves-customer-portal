/**
 * Plaid Auto-Reconciliation & Non-Expense Bank Flow Bridge ($0/mo).
 *
 * Uses Plaid's free /accounts/get read (via plaidSync.readCashBalances — never the
 * paid /accounts/balance/get endpoint) to surface live bank & card balances in the
 * GL Reconcile workspace and Monthly Close Packet, and classifies post-cutover
 * non-expense bank_transactions (card payoffs, personal draws, personal refunds,
 * and Schedule C Line 30 Home Office outflows) into balanced Balance Sheet entries.
 */

const db = require('../../models/db');
const plaidSync = require('../plaid-sync');
const { etDateString } = require('../../utils/datetime-et');
const { SYSTEM_CODES, naturalBalanceCents } = require('./coa-seed');

const RECONCILABLE_SUB_TYPES = [
  'checking',
  'savings',
  'stripe_clearing',
  'undeposited_funds',
  'credit_card',
  'loan_payable',
];

const INTERNAL_BANK_TRANSFER_RE = /\b(TRANSFER WITHDRAWAL|ONLINE TRANSFER|INTERNAL TRANSFER|CAPITAL ONE BANK|TRANSFER (?:TO|FROM)|MERCURY)\b/i;
const CARD_PAYOFF_PREFIX_RE = /^(?:CAPITAL ONE(?:\s+(?:AUTO\s*PAY|MOBILE\s+PYMT|PAYMENT|PMT|PYMT|CRCARDPMT|EPAYMENT))?$|AMEX\s+(?:EPAYMENT|PAYMENT|AUTOPAY)|AMERICAN EXPRESS\b|CHASE CARD\b|DISCOVER\s+(?:E-?PAYMENT|PAYMENT|CARD)|CITI CARD\b)/i;
const CARD_PAYOFF_BODY_RE = /\b((?:CREDIT\s+)?CARD\s+(?:PMT|PYMT|PAYMENT)|EPAYMENT\s+CAPITAL\s+ONE)\b/i;

function parseJsonObj(val) {
  if (!val) return {};
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return {};
  }
}

function toCents(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

/**
 * Pure: identify internal bank-to-bank transfers (both sides sit inside 1010 Checking)
 * so they are never mistaken for credit-card payoffs.
 */
function isInternalBankTransferDescription(description) {
  const text = String(description || '').trim();
  if (!text) return false;
  return INTERNAL_BANK_TRANSFER_RE.test(text);
}

/**
 * Pure: identify checking outflows that pay down a business credit card balance.
 */
function isCardPayoffDescription(description) {
  const text = String(description || '').trim();
  if (!text || isInternalBankTransferDescription(text)) return false;
  return CARD_PAYOFF_PREFIX_RE.test(text) || CARD_PAYOFF_BODY_RE.test(text);
}

function isPersonalMarked(bt) {
  const sug = parseJsonObj(bt?.suggestion);
  return sug.decision === 'personal'
    || sug.personal === true
    || sug.rule?.kind === 'personal';
}

function classifyPersonalIgnored(direction, amountCents) {
  if (direction === 'debit') {
    return {
      kind: 'owner_draw',
      amountCents,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      creditBank: true,
    };
  }
  if (direction === 'credit') {
    return {
      kind: 'owner_draw_refund',
      amountCents,
      entryType: 'transfer',
      creditAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      debitBank: true,
    };
  }
  return null;
}

/**
 * Pure: classify a non-operating bank_transactions row into its Balance Sheet
 * journal movement, or null if handled elsewhere (or still unmatched).
 */
function classifyBankFlowRow(bt, linkedExpense = null) {
  if (!bt) return null;
  const status = String(bt.status || '').toLowerCase();
  if (status === 'unmatched') return null;

  const amountCents = toCents(bt.amount);
  if (amountCents === null || amountCents <= 0) return null;

  const direction = String(bt.direction || '').toLowerCase();
  const isHomeOffice = (status === 'created_expense' || status === 'matched_expense')
    && direction === 'debit'
    && String(linkedExpense?.irs_line || '') === '30';
  if (isHomeOffice) {
    return {
      kind: 'home_office_draw',
      amountCents,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      creditBank: true,
    };
  }

  if (status !== 'ignored') return null;
  if (isPersonalMarked(bt)) return classifyPersonalIgnored(direction, amountCents);

  const isBankDebit = String(bt.account_type || '').toLowerCase() === 'bank' && direction === 'debit';
  if (isBankDebit && isCardPayoffDescription(bt.description)) {
    return {
      kind: 'card_payoff',
      amountCents,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.CREDIT_CARD_PRIMARY,
      creditBank: true,
    };
  }

  return null;
}

const BANK_FLOW_MEMO_PREFIX = {
  card_payoff: 'Credit card payoff',
  owner_draw: 'Owner personal draw',
  owner_draw_refund: 'Personal refund/credit',
  home_office_draw: 'Home office draw (Line 30)',
};

/**
 * Pure: construct the balanced Journal Entry payload for a classified bank flow.
 */
function buildBankFlowEntry({
  bt,
  classification,
  entryDate,
  bankAccountId = null,
  bankAccountCode = SYSTEM_CODES.CHECKING_PRIMARY,
  idempotencyKey = null,
}) {
  const bankLineRef = bankAccountId
    ? { accountId: bankAccountId }
    : { accountCode: bankAccountCode };
  const label = String(bt.description || '').trim() || bt.account_label || 'Bank transaction';
  const prefix = BANK_FLOW_MEMO_PREFIX[classification.kind] || 'Bank transfer';
  const memo = `${prefix} — ${label}`.slice(0, 500);
  const amt = classification.amountCents;

  const lines = classification.creditBank
    ? [
      { accountCode: classification.debitAccountCode, debitCents: amt, creditCents: 0, memo },
      { ...bankLineRef, debitCents: 0, creditCents: amt, bankTransactionId: bt.id, memo },
    ]
    : [
      { ...bankLineRef, debitCents: amt, creditCents: 0, bankTransactionId: bt.id, memo },
      { accountCode: classification.creditAccountCode, debitCents: 0, creditCents: amt, memo },
    ];

  return {
    entryDate,
    entryType: classification.entryType,
    basisScope: 'both',
    sourceType: 'bank_flow',
    sourceId: String(bt.id),
    idempotencyKey: idempotencyKey || `bank-flow:bt:${bt.id}`,
    reference: `bt:${bt.id}`,
    memo,
    lines,
  };
}

async function loadReconcilableGlAccounts(conn) {
  const hasPlaidAccounts = await conn.schema.hasTable('plaid_accounts');
  let q = conn('gl_accounts as a')
    .leftJoin('gl_journal_lines as l', 'l.account_id', 'a.id')
    .leftJoin('gl_journal_entries as e', function joinPosted() {
      this.on('e.id', '=', 'l.entry_id').andOnVal('e.status', '=', 'posted');
    })
    .where('a.active', true)
    .whereIn('a.sub_type', RECONCILABLE_SUB_TYPES);

  const groupCols = ['a.id', 'a.code', 'a.name', 'a.account_type', 'a.sub_type', 'a.normal_balance', 'a.plaid_account_id'];
  const selectCols = [
    ...groupCols,
    conn.raw('COALESCE(SUM(CASE WHEN e.id IS NOT NULL THEN l.debit_cents ELSE 0 END), 0)::bigint as total_debit_cents'),
    conn.raw('COALESCE(SUM(CASE WHEN e.id IS NOT NULL THEN l.credit_cents ELSE 0 END), 0)::bigint as total_credit_cents'),
  ];
  if (hasPlaidAccounts) {
    q = q.leftJoin('plaid_accounts as pa', 'pa.id', 'a.plaid_account_id');
    groupCols.push('pa.account_label');
    selectCols.push('pa.account_label as plaid_account_label');
  }

  return q.groupBy(...groupCols).orderBy('a.sort_order', 'asc').orderBy('a.code', 'asc').select(...selectCols);
}

async function loadNonPlaidAccountLabels(conn, plaidLabels) {
  const missingByType = { bank: 0, card: 0 };
  if (!(await conn.schema.hasTable('bank_transactions'))) return missingByType;

  const rows = await conn('bank_transactions')
    .whereNotNull('account_label')
    .where('account_label', '<>', '')
    .distinct('account_label', 'account_type');

  for (const r of rows) {
    const key = String(r.account_label || '').trim().toLowerCase();
    if (!key || plaidLabels.has(key)) continue;
    const t = String(r.account_type || '').toLowerCase();
    if (t === 'card') missingByType.card += 1;
    else if (t === 'bank') missingByType.bank += 1;
  }
  return missingByType;
}

function entryBalanceCents(entry) {
  if (!entry) return null;
  const val = entry.current != null ? entry.current : entry.available;
  return toCents(val);
}

function summarizeMatchedEntries(entries) {
  let sumCents = 0;
  let latestAsOf = null;
  const masks = [];
  const labels = [];

  for (const entry of entries) {
    const cents = entryBalanceCents(entry);
    if (cents === null) return { cents: null, latestAsOf, masks, labels };
    sumCents += cents;
    if (entry.mask) masks.push(String(entry.mask));
    if (entry.account_label) labels.push(String(entry.account_label));
    if (entry.balance_as_of && (!latestAsOf || entry.balance_as_of > latestAsOf)) {
      latestAsOf = entry.balance_as_of;
    }
  }
  return { cents: sumCents, latestAsOf, masks, labels };
}

function resolveAccountPlaidMatch(acct, context) {
  const { cashByLabel, cardByLabel, unclaimedCash, unclaimedCards, checkingCount, cardCount, missingByType } = context;

  if (acct.plaid_account_label) {
    const key = String(acct.plaid_account_label).trim().toLowerCase();
    const hit = cashByLabel.get(key) || cardByLabel.get(key) || null;
    return { entries: hit ? [hit] : [], scope: 'linked', partialFeed: false };
  }

  const isPrimaryChecking = acct.code === SYSTEM_CODES.CHECKING_PRIMARY || (acct.sub_type === 'checking' && checkingCount === 1);
  if (isPrimaryChecking && unclaimedCash.length) {
    return { entries: unclaimedCash, scope: 'grouped', partialFeed: missingByType.bank > 0 };
  }

  const isPrimaryCard = acct.code === SYSTEM_CODES.CREDIT_CARD_PRIMARY || (acct.sub_type === 'credit_card' && cardCount === 1);
  if (isPrimaryCard && unclaimedCards.length) {
    return { entries: unclaimedCards, scope: 'grouped', partialFeed: missingByType.card > 0 };
  }

  return { entries: [], scope: 'unlinked', partialFeed: false };
}

/**
 * Build live free Plaid (/accounts/get) balance snapshots paired against GL balances
 * for every active reconcilable account. Never calls paid /accounts/balance/get.
 */
async function getPlaidReconciliationSnapshots({ conn = db, readCashBalancesFn = plaidSync.readCashBalances } = {}) {
  const today = etDateString(new Date());
  if (!(await conn.schema.hasTable('gl_accounts'))) {
    return { as_of: today, accounts: [], unavailable: [] };
  }

  const [glAccounts, cashRes] = await Promise.all([
    loadReconcilableGlAccounts(conn),
    Promise.resolve()
      .then(() => readCashBalancesFn())
      .catch(() => ({ accounts: [], cards: [], unavailable: [{ institution_name: null, reason: 'error' }] })),
  ]);

  const cashEntries = Array.isArray(cashRes?.accounts) ? cashRes.accounts : [];
  const cardEntries = Array.isArray(cashRes?.cards) ? cashRes.cards : [];
  const unavailable = Array.isArray(cashRes?.unavailable) ? cashRes.unavailable : [];

  const linkedLabels = new Set(
    glAccounts.map((a) => String(a.plaid_account_label || '').trim().toLowerCase()).filter(Boolean),
  );
  const allPlaidLabels = new Set(
    [...cashEntries, ...cardEntries].map((e) => String(e.account_label || '').trim().toLowerCase()).filter(Boolean),
  );
  const missingByType = await loadNonPlaidAccountLabels(conn, allPlaidLabels);

  const cashByLabel = new Map(cashEntries.map((e) => [String(e.account_label || '').trim().toLowerCase(), e]));
  const cardByLabel = new Map(cardEntries.map((e) => [String(e.account_label || '').trim().toLowerCase(), e]));
  const unclaimedCash = cashEntries.filter((e) => !linkedLabels.has(String(e.account_label || '').trim().toLowerCase()));
  const unclaimedCards = cardEntries.filter((e) => !linkedLabels.has(String(e.account_label || '').trim().toLowerCase()));

  const checkingCount = glAccounts.filter((a) => a.sub_type === 'checking').length;
  const cardCount = glAccounts.filter((a) => a.sub_type === 'credit_card').length;

  const accounts = glAccounts.map((acct) => {
    const glBalanceCents = naturalBalanceCents(acct, acct.total_debit_cents, acct.total_credit_cents);
    const match = resolveAccountPlaidMatch(acct, {
      cashByLabel, cardByLabel, unclaimedCash, unclaimedCards, checkingCount, cardCount, missingByType,
    });
    const summary = match.entries.length ? summarizeMatchedEntries(match.entries) : { cents: null, latestAsOf: null, masks: [], labels: [] };
    const plaidBalanceCents = summary.cents;
    const driftCents = plaidBalanceCents !== null ? glBalanceCents - plaidBalanceCents : null;

    return {
      account_id: acct.id,
      code: acct.code,
      name: acct.name,
      sub_type: acct.sub_type,
      scope: match.scope,
      partial_feed: match.partialFeed,
      gl_balance_cents: glBalanceCents,
      plaid_balance_cents: plaidBalanceCents,
      drift_cents: driftCents,
      matched: plaidBalanceCents !== null && driftCents === 0,
      masks: summary.masks,
      account_labels: summary.labels,
      balance_as_of: summary.latestAsOf || today,
      as_of: today,
    };
  });

  return { as_of: today, accounts, unavailable };
}

module.exports = {
  RECONCILABLE_SUB_TYPES,
  isInternalBankTransferDescription,
  isCardPayoffDescription,
  classifyBankFlowRow,
  buildBankFlowEntry,
  getPlaidReconciliationSnapshots,
};
