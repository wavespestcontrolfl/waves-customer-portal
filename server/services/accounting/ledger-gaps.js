/**
 * Where the Ledger and the outside records disagree, for the monthly close packet.
 */
const db = require('../../models/db');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { SYSTEM_CODES } = require('./coa-seed');
const { PAY_RUN_CATEGORY_NAME } = require('../pay-run-books');

// A card or bank charge shows up in the feed within days; older than this it never will.
const SETTLE_DAYS = 10;
// Older than this, both the nightly Ledger run and Stripe's list must have it, or one of them has stopped.
const STRIPE_LAG_MS = 36 * 60 * 60 * 1000;

const BANK_GAPS_SQL = `
  WITH linked AS (
    SELECT a.id, a.code, a.name, p.account_id AS ext_id, p.account_label
      FROM gl_accounts a JOIN plaid_accounts p ON p.id = a.plaid_account_id
     WHERE a.active AND a.sub_type IN ('checking', 'savings', 'credit_card')
  ), booked AS (
    SELECT l.account_id, l.bank_transaction_id, l.debit_cents - l.credit_cents AS cents,
           e.entry_date, e.source_type, e.source_id
      FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE e.status = 'posted' AND e.reversed_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
  )
  SELECT k.code, k.name, bank.n::int AS bank_rows, bank.cents::bigint AS bank_cents,
         ledger.n::int AS ledger_lines, ledger.cents::bigint AS ledger_cents
    FROM linked k
   CROSS JOIN LATERAL (
     SELECT COUNT(*) AS n,
            COALESCE(SUM(ROUND(bt.amount * 100) * CASE WHEN bt.direction = 'credit' THEN 1 ELSE -1 END), 0) AS cents
       FROM bank_transactions bt
      WHERE (bt.plaid_account_id = k.ext_id OR bt.account_label = k.account_label)
        AND bt.txn_date BETWEEN ?::date AND ?::date
        AND bt.status <> 'unmatched' AND bt.matched_payout_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM booked b WHERE b.bank_transaction_id = bt.id)
   ) bank
   CROSS JOIN LATERAL (
     SELECT COUNT(*) AS n, COALESCE(SUM(one.cents), 0) AS cents
       FROM (SELECT SUM(b.cents) AS cents
               FROM booked b
              WHERE b.account_id = k.id AND b.source_type IN ('expense', 'payment', 'transfer')
              GROUP BY b.source_id
             HAVING SUM(b.cents) <> 0 AND COUNT(b.bank_transaction_id) = 0 AND BOOL_OR(b.source_type <> 'transfer')
                AND MIN(b.entry_date) BETWEEN ?::date AND LEAST(?::date, ?::date)) one
   ) ledger
   ORDER BY k.code`;

const UNPOSTED_EXPENSES_SQL = `
  SELECT COUNT(*)::int AS n
    FROM expenses x LEFT JOIN expense_categories c ON c.id = x.category_id
   WHERE x.expense_date BETWEEN ?::date AND ?::date AND x.amount > 0
     AND COALESCE(c.irs_line, '') NOT IN ('13', '30')
     AND COALESCE(c.name, '') <> ?
     AND NOT EXISTS (SELECT 1 FROM gl_journal_entries g WHERE g.source_type = 'expense' AND g.source_id = x.id::text
                        AND g.status = 'posted' AND g.reversed_by_entry_id IS NULL)`;

// `level` is the last moment both sides are complete: the Ledger posts once a night, Stripe's list
// refreshes at 8 AM and 8 PM. Money that came or went after it (`late`), or that Stripe holds and
// the Ledger books only once it clears (`waiting`), is on the move and not a gap.
const STRIPE_GAP_SQL = `
  WITH ledger AS (
    SELECT l.debit_cents - l.credit_cents AS cents, e.created_at, COALESCE(e.source_id, '') AS source_id
      FROM gl_journal_lines l
      JOIN gl_journal_entries e ON e.id = l.entry_id AND e.status = 'posted'
      JOIN gl_accounts a ON a.id = l.account_id
     WHERE a.code = ?
  ), level AS (
    SELECT GREATEST(?::timestamptz, LEAST((SELECT MAX(created_at) FROM ledger),
                                          (SELECT MAX(created_at) FROM stripe_payout_transactions))) AS at
  ), late AS (
    SELECT id::text AS source_id FROM payments, level WHERE created_at > level.at
    UNION ALL SELECT id::text FROM estimate_deposits, level WHERE received_at > level.at
    UNION ALL SELECT 'gap:' || id FROM invoices, level WHERE paid_at > level.at
    UNION ALL SELECT id::text FROM stripe_payouts, level WHERE created_at_stripe > level.at
  ), waiting AS (
    SELECT id::text AS source_id, amount * 100 AS cents, status, created_at AS made_at, updated_at AS seen_at
      FROM payments WHERE processor = 'stripe' AND status IN ('processing', 'paid')
    UNION ALL
    SELECT id::text, amount * -100, status, created_at_stripe, synced_at
      FROM stripe_payouts WHERE status IN ('pending', 'in_transit', 'paid')
  )
  SELECT ROUND(COALESCE((SELECT SUM(cents) FROM ledger WHERE source_id NOT IN (SELECT source_id FROM late)), 0)
    + COALESCE((SELECT SUM(cents) FROM waiting, level WHERE made_at <= level.at AND (status <> 'paid' OR seen_at > level.at)
                   AND source_id NOT IN (SELECT source_id FROM ledger)), 0)
    - COALESCE((SELECT SUM(net) * 100 FROM stripe_payout_transactions, level WHERE created_at_stripe <= level.at), 0))::bigint AS cents`;

/**
 * For the linked bank accounts in [from, to]: reviewed bank rows with no Ledger line, and
 * expenses or customer payments the bank never showed. Plus expenses that never posted, and how
 * far Stripe Clearing is from Stripe's own balance.
 */
async function getLedgerGaps({ from, to, now = new Date(), conn = db }) {
  const settledBefore = etDateString(addETDays(now, -SETTLE_DAYS));
  const [bankGaps, unposted, stripeGap] = await Promise.all([
    conn.raw(BANK_GAPS_SQL, [from, to, from, to, settledBefore]),
    conn.raw(UNPOSTED_EXPENSES_SQL, [from, to, PAY_RUN_CATEGORY_NAME]),
    conn.raw(STRIPE_GAP_SQL, [SYSTEM_CODES.STRIPE_CLEARING, new Date(now.getTime() - STRIPE_LAG_MS)]),
  ]);
  return {
    accounts: bankGaps.rows.map((r) => ({
      code: r.code,
      name: r.name,
      bank_rows: Number(r.bank_rows),
      bank_cents: Number(r.bank_cents),
      ledger_lines: Number(r.ledger_lines),
      ledger_cents: Number(r.ledger_cents),
    })),
    unposted_expenses: Number(unposted.rows[0].n),
    stripe_gap_cents: Number(stripeGap.rows[0].cents),
  };
}

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const dollars = (cents) => `$${(Math.abs(cents) / 100).toFixed(2)}`;

/** Pure: the gaps in words a person can act on. Rows that net to zero (a payment and its return) are not a gap. */
function collectLedgerGapExceptions(gaps) {
  if (!gaps) return ['Ledger to bank check failed: compare the bank accounts and Stripe by hand before close'];
  const out = [];
  for (const a of gaps.accounts) {
    const where = `${a.name} (${a.code})`;
    if (a.bank_cents !== 0) out.push(`${where}: ${count(a.bank_rows, 'bank row')} not in the Ledger, ${dollars(a.bank_cents)}`);
    if (a.ledger_cents !== 0) out.push(`${where}: ${count(a.ledger_lines, 'Ledger item')} the bank never showed, ${dollars(a.ledger_cents)}`);
  }
  if (gaps.unposted_expenses > 0) out.push(`${count(gaps.unposted_expenses, 'expense')} not in the Ledger`);
  if (gaps.stripe_gap_cents !== 0) {
    out.push(`Stripe Clearing (${SYSTEM_CODES.STRIPE_CLEARING}) differs from Stripe's own balance by ${dollars(gaps.stripe_gap_cents)}`);
  }
  return out;
}

module.exports = { getLedgerGaps, collectLedgerGapExceptions };
