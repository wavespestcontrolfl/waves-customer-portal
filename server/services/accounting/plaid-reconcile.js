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

const INTERNAL_BANK_TRANSFER_RE = /\b(TRANSFER (?:WITHDRAWAL|DEPOSIT)|ONLINE TRANSFER|INTERNAL TRANSFER|CAPITAL ONE BANK|TRANSFER (?:TO|FROM)|MERCURY)\b/i;
const CARD_PAYOFF_PREFIX_RE = /^(?:CAPITAL ONE(?:$|\s+(?:AUTO\s*PAY\b|AUTOPAY\b|(?:ONLINE|MOBILE)\s+(?:PMT|PYMT|PAYMENT)\b|CRCARDPMT\b|E-?PAYMENT\b|PAYMENT\b|PMT\b|PYMT\b))|AMEX\s+(?:E-?PAYMENT|PAYMENT|AUTOPAY)\b|AMERICAN EXPRESS\b|CHASE CARD\b|DISCOVER\s+(?:E-?PAYMENT|PAYMENT|CARD)\b|CITI CARD\b)/i;
const CARD_PAYOFF_BODY_RE = /\b((?:CREDIT\s+)?CARD\s+(?:PMT|PYMT|PAYMENT)|EPAYMENT\s+CAPITAL\s+ONE)\b/i;
// CSV imports word the same payoff as "Withdrawal from CAPITAL ONE MOBILE PMT" / "ACH Withdrawal ...".
const WITHDRAWAL_PREFIX_RE = /^(?:ACH\s+)?WITHDRAWAL\s+(?:FROM\s+)?/i;
const RETURNED_CARD_PAYMENT_RE = /\bRETURNED\b.*\b(?:PAY|PMT|PYMT|ACH)/i;
const CARD_REWARD_RE = /\bCASH\s*BACK\b/i;
// The payroll bank pulls its funding under our own name, cut to the 16 letters an ACH allows.
const PAYROLL_BANK_RE = /\bMERCURY\b|^WAVES PEST CONTR$/i;
// The owner testing a payment on our own checkout.
const OWN_CHECKOUT_RE = /\bWAVES PEST CONTROL\b/i;
// A card payment and the checking row that paid it land within days of each other.
const CARD_PAIR_DAYS = 7;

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
  if (amount === null || amount === undefined || amount === '') return null;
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
  const text = String(description || '').trim().replace(WITHDRAWAL_PREFIX_RE, '');
  if (!text || isInternalBankTransferDescription(text)) return false;
  return CARD_PAYOFF_PREFIX_RE.test(text) || CARD_PAYOFF_BODY_RE.test(text);
}

function isPersonalMarked(bt) {
  const sug = parseJsonObj(bt?.suggestion);
  if (sug.decision) return sug.decision === 'personal';
  return sug.personal === true || sug.rule?.kind === 'personal';
}

const CARD_BRAND_RULES = [
  ['capital_one', /\bcapital\s+one\b|\bspark\b/i],
  ['amex', /\bamex\b|\bamerican\s+express\b/i],
  ['chase', /\bchase\b/i],
  ['discover', /\bdiscover\b/i],
  ['citi', /\bciti\b|\bcitibank\b/i],
];

function cardBrandFromText(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  for (const [brand, re] of CARD_BRAND_RULES) {
    if (re.test(s)) return brand;
  }
  return null;
}

function cardAccountHaystack(acct) {
  return [acct?.name, acct?.plaid_account_label, acct?.plaid_name, acct?.plaid_institution_name]
    .filter(Boolean)
    .join(' ');
}

function findMaskMatches(desc, cardAccounts) {
  return cardAccounts.filter((acct) => {
    const mask = String(acct.plaid_mask || '').trim();
    if (!/^\d{4}$/.test(mask)) return false;
    return new RegExp(`(?<!\\d)${mask}(?!\\d)`).test(desc);
  });
}

function toTargetRef(acct) {
  return { accountId: acct.id || null, accountCode: acct.code };
}

/**
 * Pure: resolve which active GL credit-card account receives a checking-side payoff.
 * Returns null if ambiguous so the caller leaves the payment for review rather than
 * debiting the wrong liability account.
 */
function resolveCardPayoffTarget(bt, cardAccounts) {
  if (!Array.isArray(cardAccounts) || cardAccounts.length === 0) return null;
  const desc = String(bt?.description || '').trim();

  const maskMatches = findMaskMatches(desc, cardAccounts);
  if (maskMatches.length === 1) return toTargetRef(maskMatches[0]);
  if (maskMatches.length > 1) return null;

  const descBrand = cardBrandFromText(desc);
  if (cardAccounts.length === 1) {
    const only = cardAccounts[0];
    const onlyBrand = cardBrandFromText(cardAccountHaystack(only));
    if (descBrand && onlyBrand && descBrand !== onlyBrand) return null;
    return toTargetRef(only);
  }

  if (!descBrand) return null;
  const brandMatches = cardAccounts.filter((a) => cardBrandFromText(cardAccountHaystack(a)) === descBrand);
  if (brandMatches.length === 1) return toTargetRef(brandMatches[0]);
  if (brandMatches.length > 1) return null;

  const genericPrimary = cardAccounts.filter(
    (a) => a.code === SYSTEM_CODES.CREDIT_CARD_PRIMARY && !a.plaid_account_id && !cardBrandFromText(cardAccountHaystack(a)),
  );
  return genericPrimary.length === 1 ? toTargetRef(genericPrimary[0]) : null;
}

const dayNumber = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86400000);

function nearestOpenPayment(open, amountCents, day, maxDays) {
  let best = null;
  for (const p of open) {
    const gap = Math.abs(dayNumber(p.day) - dayNumber(day));
    if (p.cents === amountCents && gap <= maxDays && (!best || gap < best.gap)) best = { p, gap };
  }
  return best?.p || null;
}

/**
 * Pure: pair the payments the business card received with the business-checking rows that
 * paid them. A returned payment cancels the payment it undoes. Once CARD_PAIR_DAYS have
 * passed, a card payment with no checking row was paid by the owner, and a checking payoff
 * with no card payment paid a card that is not on the books. Younger rows wait: the other
 * side may still be on its way into the feed.
 */
function pairCardPayments({ checkingRows = [], cardRows = [], today }) {
  const slim = (r) => ({
    id: r.id, day: r.txn_date, cents: toCents(r.amount), direction: String(r.direction || '').toLowerCase(), text: r.description, account: r.account,
  });
  const byDay = (a, b) => (a.day < b.day ? -1 : Number(a.day > b.day));
  const card = cardRows.map(slim).sort(byDay);
  const open = new Set(card.filter((r) => r.direction === 'credit' && isCardPayoffDescription(r.text)));
  for (const ret of card.filter((r) => r.direction === 'debit' && RETURNED_CARD_PAYMENT_RE.test(r.text))) {
    open.delete(nearestOpenPayment([...open].filter((p) => p.day <= ret.day), ret.cents, ret.day, CARD_PAIR_DAYS));
  }
  const settled = (r) => dayNumber(today) - dayNumber(r.day) > CARD_PAIR_DAYS;
  const cardByPayoffId = new Map();
  const strayPayoffIds = new Set();
  const payoffs = checkingRows.map(slim).filter((r) => r.direction === 'debit' && isCardPayoffDescription(r.text)).sort(byDay);
  for (const out of payoffs) {
    const paid = nearestOpenPayment(open, out.cents, out.day, CARD_PAIR_DAYS);
    if (paid) {
      open.delete(paid);
      cardByPayoffId.set(out.id, { id: paid.id, day: paid.day, account: paid.account });
    } else if (settled(out)) {
      strayPayoffIds.add(out.id);
    }
  }
  return { cardByPayoffId, strayPayoffIds, ownerPaidIds: new Set([...open].filter(settled).map((p) => p.id)) };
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

function isHomeOfficeExpense(status, direction, linkedExpense) {
  if (direction !== 'debit') return false;
  if (status !== 'created_expense' && status !== 'matched_expense') return false;
  return String(linkedExpense?.irs_line || '') === '30';
}

function isLinkedExpenseRefund(status, suggestion) {
  if (status === 'refund_applied' && suggestion?.refundAppliedTo) return true;
  return status === 'ignored' && Boolean(suggestion?.releasedRefundOf);
}

function classifyCardPayoff(bt, amountCents, direction, cardAccounts) {
  const isBankDebit = String(bt.account_type || '').toLowerCase() === 'bank' && direction === 'debit';
  if (!isBankDebit || !isCardPayoffDescription(bt.description)) return null;
  const target = Array.isArray(cardAccounts)
    ? resolveCardPayoffTarget(bt, cardAccounts)
    : { accountId: null, accountCode: SYSTEM_CODES.CREDIT_CARD_PRIMARY };
  if (!target) return null;
  const result = {
    kind: 'card_payoff',
    amountCents,
    entryType: 'transfer',
    debitAccountCode: target.accountCode,
    creditBank: true,
  };
  if (target.accountId) result.debitAccountId = target.accountId;
  return result;
}

/**
 * Pure: flows that exist only once the business bank accounts are linked in the Ledger, so
 * each one stands for a single real account and the owner's own accounts sit outside it.
 */
function classifyLinkedFlow(bt, amountCents, direction, { ownerMasks, pairs }) {
  const text = String(bt.description || '');
  const out = direction === 'debit';
  const flow = (kind, code) => ({
    kind,
    amountCents,
    entryType: kind === 'card_reward' ? 'operational' : 'transfer',
    ...(out ? { debitAccountCode: code, creditBank: true } : { creditAccountCode: code, debitBank: true }),
  });
  if (out && OWN_CHECKOUT_RE.test(text)) return flow('own_test_charge', SYSTEM_CODES.OWNER_EQUITY);
  if (String(bt.account_type || '').toLowerCase() === 'card') {
    if (pairs.ownerPaidIds.has(bt.id)) return flow('card_paid_by_owner', SYSTEM_CODES.OWNER_EQUITY);
    return !out && CARD_REWARD_RE.test(text) ? flow('card_reward', SYSTEM_CODES.COGS_MERCHANT_FEES) : null;
  }
  if (PAYROLL_BANK_RE.test(text.trim())) return flow('payroll_funding', SYSTEM_CODES.CHECKING_PAYROLL);
  if (isInternalBankTransferDescription(text)) {
    const numbers = text.split(/\D+/);
    if (!ownerMasks.some((mask) => numbers.includes(mask))) return null;
    return flow('owner_transfer', out ? SYSTEM_CODES.OWNER_DRAWS : SYSTEM_CODES.OWNER_EQUITY);
  }
  if (pairs.strayPayoffIds.has(bt.id)) return flow('personal_card_payoff', SYSTEM_CODES.OWNER_DRAWS);
  const paid = pairs.cardByPayoffId.get(bt.id);
  if (!paid) return null;
  return {
    ...flow('card_payoff', paid.account.accountCode),
    debitAccountId: paid.account.accountId,
    cardTxnId: paid.id,
    cardTxnDate: paid.day,
  };
}

/**
 * Pure: classify a non-operating bank_transactions row into its Balance Sheet
 * journal movement, or null if handled elsewhere (or still unmatched). `links` carries the
 * linked-account context (see classifyLinkedFlow); without it the older grouped rules apply.
 */
function classifyBankFlowRow(bt, linkedExpense, { cardAccounts, links } = {}) {
  if (!bt) return null;
  const status = String(bt.status || '').toLowerCase();
  if (status === 'unmatched') return null;

  const amountCents = toCents(bt.amount);
  if (!(amountCents > 0) || links?.onOwnerAccount) return null;

  const direction = String(bt.direction || '').toLowerCase();
  if (isHomeOfficeExpense(status, direction, linkedExpense)) {
    return {
      kind: 'home_office_draw',
      amountCents,
      entryType: 'transfer',
      debitAccountCode: SYSTEM_CODES.OWNER_DRAWS,
      creditBank: true,
    };
  }

  const sug = parseJsonObj(bt?.suggestion);
  if (isLinkedExpenseRefund(status, sug)) {
    if (direction === 'credit' && String(linkedExpense?.irs_line || '') === '30') {
      return {
        kind: 'home_office_refund',
        amountCents,
        entryType: 'transfer',
        creditAccountCode: SYSTEM_CODES.OWNER_DRAWS,
        debitBank: true,
      };
    }
    return null;
  }

  if (status !== 'ignored') return null;
  if (isPersonalMarked(bt)) return classifyPersonalIgnored(direction, amountCents);
  if (links) return classifyLinkedFlow(bt, amountCents, direction, links);
  return classifyCardPayoff(bt, amountCents, direction, cardAccounts);
}

const BANK_FLOW_MEMO_PREFIX = {
  card_payoff: 'Credit card payoff',
  owner_draw: 'Owner personal draw',
  owner_draw_refund: 'Personal refund/credit',
  home_office_draw: 'Home office draw (Line 30)',
  home_office_refund: 'Home office refund (Line 30)',
  owner_transfer: 'Transfer with owner personal account',
  payroll_funding: 'Payroll account transfer',
  personal_card_payoff: 'Owner draw: paid a personal card',
  card_paid_by_owner: 'Business card paid from owner personal account',
  card_reward: 'Card cash back',
  own_test_charge: 'Owner test payment on our own checkout',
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

  const debitRef = classification.debitAccountId
    ? { accountId: classification.debitAccountId }
    : { accountCode: classification.debitAccountCode };

  const lines = classification.creditBank
    ? [
      { ...debitRef, debitCents: amt, creditCents: 0, ...(classification.cardTxnId && { bankTransactionId: classification.cardTxnId }), memo },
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

async function loadReconcilableGlAccounts(conn, asOfDate) {
  const hasPlaidAccounts = await conn.schema.hasTable('plaid_accounts');
  let q = conn('gl_accounts as a')
    .leftJoin('gl_journal_lines as l', 'l.account_id', 'a.id')
    .leftJoin('gl_journal_entries as e', function joinPosted() {
      this.on('e.id', '=', 'l.entry_id')
        .andOnVal('e.status', '=', 'posted')
        .andOnVal('e.entry_date', '<=', asOfDate);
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
    loadReconcilableGlAccounts(conn, today),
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
  resolveCardPayoffTarget,
  pairCardPayments,
  classifyBankFlowRow,
  buildBankFlowEntry,
  getPlaidReconciliationSnapshots,
};
