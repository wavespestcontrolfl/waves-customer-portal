/**
 * Which real account a bank row belongs to.
 *
 * Until the Ledger's business checking and business card are linked to their live accounts,
 * every bank row falls into one grouped checking (1010) or card (2000) account. Once they are
 * linked, each of those Ledger accounts equals one real statement, and the owner's personal
 * accounts sit outside the books: business costs they pay are Owner Contributions, business
 * money that lands in them is an Owner Draw.
 */
const { etDateString } = require('../../utils/datetime-et');
const { SYSTEM_CODES } = require('./coa-seed');
const { pairCardPayments } = require('./plaid-reconcile');

const NOTHING_LINKED = { byPlaidExternalId: new Map(), byAccountLabel: new Map(), linkedTypes: new Set() };
const cleanLabel = (label) => String(label || '').trim().replace(/\s+/g, ' ').toLowerCase();

// A personal account with a live feed is linked to Owner Contributions itself; the last 4
// digits let a transfer that names it ("To ....1234") be told apart from any other transfer.
function noteLinkedAccount(row, linkedTypes, ownerMasks) {
  if (row.code === SYSTEM_CODES.OWNER_EQUITY) {
    if (row.mask) ownerMasks.push(String(row.mask));
  } else if (row.code === SYSTEM_CODES.CHECKING_PRIMARY) {
    linkedTypes.add('bank');
  } else if (row.sub_type === 'credit_card') {
    linkedTypes.add('card');
  }
}

async function loadPlaidGlAccountLookup(conn) {
  const byPlaidExternalId = new Map();
  const byAccountLabel = new Map();
  const linkedTypes = new Set();
  const ownerMasks = [];
  const lookup = { byPlaidExternalId, byAccountLabel, linkedTypes, ownerMasks };
  if (!(await conn.schema.hasTable('plaid_accounts'))) return lookup;

  const rows = await conn('gl_accounts as g')
    .join('plaid_accounts as pa', 'pa.id', 'g.plaid_account_id')
    .where('g.active', true)
    .whereNotNull('g.plaid_account_id')
    .orderBy('g.code', 'asc')
    .select('g.id', 'g.code', 'g.sub_type', 'pa.account_id as plaid_external_id', 'pa.account_label', 'pa.mask');

  const labelCounts = new Map();
  for (const r of rows) {
    noteLinkedAccount(r, linkedTypes, ownerMasks);
    const extId = String(r.plaid_external_id || '').trim();
    if (extId && !byPlaidExternalId.has(extId)) byPlaidExternalId.set(extId, { id: r.id, code: r.code });
    const label = cleanLabel(r.account_label);
    if (label) {
      labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
      byAccountLabel.set(label, { id: r.id, code: r.code });
    }
  }
  for (const [label, count] of labelCounts.entries()) {
    if (count > 1) byAccountLabel.delete(label);
  }
  return lookup;
}

/**
 * Pure: resolve the Ledger cash or card account for a bank_transactions row: its Plaid
 * account_id first, then a unique account_label match (CSV imports), then account_type
 * ('card' -> 2000, 'bank' -> fallbackCode).
 *
 * Once the business account of that type is linked, a CSV-only row from any other account is
 * the owner's own card or bank, so Owner Contributions paid. A live feed with no link keeps
 * the default on purpose: a new business account then shows as a bank mismatch instead of
 * disappearing into equity.
 */
function resolveBankTxnGlAccount(bankTxn, lookup, fallbackCode = SYSTEM_CODES.CHECKING_PRIMARY) {
  if (!bankTxn) return { accountId: null, accountCode: fallbackCode };
  const { byPlaidExternalId, byAccountLabel, linkedTypes } = { ...NOTHING_LINKED, ...lookup };
  const extId = String(bankTxn.plaid_account_id || '').trim();
  const label = cleanLabel(bankTxn.account_label);
  const hit = byPlaidExternalId.get(extId) || byAccountLabel.get(label);
  if (hit) return { accountId: hit.id, accountCode: hit.code };

  const acctType = String(bankTxn.account_type || '').toLowerCase();
  if (label && !extId && linkedTypes.has(acctType) && fallbackCode !== SYSTEM_CODES.CHECKING_PAYROLL) {
    return { accountId: null, accountCode: SYSTEM_CODES.OWNER_EQUITY };
  }
  return { accountId: null, accountCode: acctType === 'card' ? SYSTEM_CODES.CREDIT_CARD_PRIMARY : fallbackCode };
}

/**
 * Context classifyBankFlowRow needs for linked accounts, or null until both the business
 * checking and the business card are linked. Pairing reads unreviewed rows too: a payment the
 * card already received is real before anyone reviews it in the Tax Inbox.
 */
async function loadBankFlowLinks(conn, lookup, { hasPlaidCol = true } = {}) {
  if (!lookup?.linkedTypes?.has('bank') || !lookup.linkedTypes.has('card')) return null;
  const rows = await conn('bank_transactions')
    .whereIn('status', ['ignored', 'unmatched'])
    .whereIn('account_type', ['bank', 'card'])
    .select(
      'id', conn.raw('txn_date::text as txn_date'), 'amount', 'direction', 'description', 'account_label', 'account_type',
      ...(hasPlaidCol ? ['plaid_account_id'] : []),
    );
  const placed = rows
    .map((r) => ({ ...r, account: resolveBankTxnGlAccount(r, lookup) }))
    .filter((r) => r.account.accountCode !== SYSTEM_CODES.OWNER_EQUITY);
  return {
    ownerMasks: lookup.ownerMasks,
    pairs: pairCardPayments({
      checkingRows: placed.filter((r) => r.account.accountCode === SYSTEM_CODES.CHECKING_PRIMARY),
      cardRows: placed.filter((r) => r.account_type === 'card'),
      today: etDateString(new Date()),
    }),
  };
}

function linksForRow(links, bankAcct) {
  return links && { ...links, onOwnerAccount: bankAcct.accountCode === SYSTEM_CODES.OWNER_EQUITY };
}

/**
 * An expense often posts before its bank row is matched, and moves to the card once it is.
 * Put the matched row on every payment line on that row's account, and take it off when the
 * row is matched to something else, so month-end matching can clear the line and the close
 * check can see it. Lines already matched to a statement never change.
 */
async function linkExpensePaymentsToBank({ conn, dryRun }, from, to, lookup) {
  if (dryRun) return;
  await conn.raw(
    `UPDATE gl_journal_lines l SET bank_transaction_id = NULL
       FROM gl_journal_entries e, bank_transactions bt
      WHERE e.id = l.entry_id AND bt.id = l.bank_transaction_id AND e.source_type = 'expense'
        AND bt.matched_expense_id::text IS DISTINCT FROM e.source_id
        AND e.entry_date BETWEEN ?::date AND ?::date AND l.reconciliation_id IS NULL`,
    [from, to],
  );
  const homes = (await conn('bank_transactions').distinct('account_type', 'account_label', 'plaid_account_id'))
    .map((r) => ({ ...r, code: resolveBankTxnGlAccount(r, lookup).accountCode }));
  for (const [sourceType, rowKey] of [['expense', 'matched_expense_id'], ['expense_refund', 'id']]) {
    await conn.raw(
      `UPDATE gl_journal_lines l SET bank_transaction_id = bt.id
         FROM gl_journal_entries e, bank_transactions bt, gl_accounts a,
              jsonb_to_recordset(?::jsonb) AS home(account_type text, account_label text, plaid_account_id text, code text)
        WHERE e.id = l.entry_id AND a.id = l.account_id AND bt.??::text = e.source_id
          AND e.source_type = ? AND e.status = 'posted' AND e.reversed_by_entry_id IS NULL
          AND e.entry_date BETWEEN ?::date AND ?::date
          AND (home.account_type, home.account_label, home.plaid_account_id) IS NOT DISTINCT FROM (bt.account_type, bt.account_label, bt.plaid_account_id)
          AND a.code = home.code
          AND l.bank_transaction_id IS NULL AND l.reconciliation_id IS NULL`,
      [JSON.stringify(homes), rowKey, sourceType, from, to],
    );
  }
}

/** The card line of a paired payment carries the card's own bank row, however old the entry is. */
async function linkPayoffsToCardRows({ conn, dryRun }, links) {
  if (dryRun || !links) return;
  const pairs = [...links.pairs.cardByPayoffId].map(([payoff, card]) => ({ payoff, card: card.id, code: card.account.accountCode }));
  await conn.raw(
    `UPDATE gl_journal_lines l SET bank_transaction_id = p.card
       FROM jsonb_to_recordset(?::jsonb) AS p(payoff text, card uuid, code text), gl_journal_entries e, gl_accounts a
      WHERE e.source_type = 'bank_flow' AND e.source_id = p.payoff AND e.status = 'posted' AND e.reversed_by_entry_id IS NULL
        AND l.entry_id = e.id AND a.id = l.account_id AND a.code = p.code
        AND l.bank_transaction_id IS DISTINCT FROM p.card AND l.reconciliation_id IS NULL`,
    [JSON.stringify(pairs)],
  );
}

module.exports = {
  loadPlaidGlAccountLookup,
  resolveBankTxnGlAccount,
  loadBankFlowLinks,
  linksForRow,
  linkExpensePaymentsToBank,
  linkPayoffsToCardRows,
};
