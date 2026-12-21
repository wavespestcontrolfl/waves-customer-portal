'use strict';

/**
 * Pure-SQL read-only Accounts Receivable integrity summary:
 *  1. Customers whose posted 1100 Accounts Receivable balance is negative (< $0.00).
 *  2. Invoices whose posted payment/dispute credits to 1100 exceed posted net invoice debits
 *     (including fully reversed invoices whose payment credit was left unreversed).
 *
 * Fails loud (`unavailable: true`) if system account 1100 is missing so the Monthly Close
 * Packet never reports a false-clean A/R status.
 */

const db = require('../../models/db');
const { etDateString } = require('../../utils/datetime-et');
const { SYSTEM_CODES } = require('./coa-seed');
const { assertValidDate } = require('./ledger');

const OVERPAID_INVOICES_SQL = `
  WITH RECURSIVE entry_roots AS (
    SELECT e.id, e.reverses_entry_id, e.source_type AS root_source_type, 0 AS depth
    FROM gl_journal_entries e
    WHERE e.status = 'posted' AND e.entry_date <= ?
    UNION ALL
    SELECT er.id, p.reverses_entry_id, p.source_type AS root_source_type, er.depth + 1
    FROM entry_roots er
    JOIN gl_journal_entries p ON p.id = er.reverses_entry_id
    WHERE er.reverses_entry_id IS NOT NULL AND er.depth < 16
  ),
  resolved_entries AS (
    SELECT DISTINCT ON (id) id, root_source_type
    FROM entry_roots
    ORDER BY id, depth DESC
  )
  SELECT
    l.invoice_ref,
    SUM(CASE WHEN re.root_source_type = 'invoice'
      THEN l.debit_cents - l.credit_cents ELSE 0 END)::bigint AS billed_cents,
    SUM(CASE WHEN re.root_source_type IN ('payment', 'dispute', 'dispute_reversal')
      THEN l.credit_cents - l.debit_cents ELSE 0 END)::bigint AS credited_cents,
    EXISTS (
      SELECT 1 FROM gl_journal_entries ie
      WHERE ie.status = 'posted'
        AND ie.entry_date <= ?
        AND ie.source_type = 'invoice'
        AND ie.source_id = l.invoice_ref
    ) AS has_invoice_posting
  FROM gl_journal_lines l
  JOIN gl_journal_entries e ON e.id = l.entry_id
  JOIN resolved_entries re ON re.id = e.id
  WHERE e.status = 'posted'
    AND e.entry_date <= ?
    AND l.account_id = ?
    AND l.invoice_ref IS NOT NULL
    AND l.invoice_ref <> ''
  GROUP BY l.invoice_ref
`;

async function getArIntegritySummary({ asOf = null, conn = db } = {}) {
  const cutoff = asOf ? assertValidDate(asOf, 'asOf') : etDateString(new Date());
  const arAccount = await conn('gl_accounts').where({ code: SYSTEM_CODES.ACCOUNTS_RECEIVABLE }).first('id');
  if (!arAccount) {
    return {
      as_of: cutoff,
      unavailable: true,
      error: `Account ${SYSTEM_CODES.ACCOUNTS_RECEIVABLE} (Accounts Receivable) not found`,
      negative_customer_ar: [],
      overpaid_invoices: [],
    };
  }

  const [negRows, overpaidRows] = await Promise.all([
    conn('gl_journal_lines as l')
      .join('gl_journal_entries as e', 'e.id', 'l.entry_id')
      .where('e.status', 'posted')
      .where('e.entry_date', '<=', cutoff)
      .where('l.account_id', arAccount.id)
      .whereNotNull('l.customer_id')
      .groupBy('l.customer_id')
      .havingRaw('SUM(l.debit_cents - l.credit_cents) < 0')
      .orderByRaw('SUM(l.debit_cents - l.credit_cents) asc')
      .select('l.customer_id', conn.raw('SUM(l.debit_cents - l.credit_cents)::bigint as balance_cents')),
    conn.raw(OVERPAID_INVOICES_SQL, [cutoff, cutoff, cutoff, arAccount.id]).then((res) => res?.rows || res || []),
  ]);

  const negativeCustomerAr = (negRows || []).map((r) => ({
    customer_id: r.customer_id,
    balance_cents: Number(r.balance_cents),
  }));
  const overpaidInvoices = (overpaidRows || [])
    .map((r) => {
      const billedCents = Number(r.billed_cents);
      const creditedCents = Number(r.credited_cents);
      return {
        invoice_ref: r.invoice_ref,
        billed_cents: billedCents,
        credited_cents: creditedCents,
        hasInvoicePosting: Boolean(r.has_invoice_posting),
        overpayment_cents: creditedCents - Math.max(0, billedCents),
      };
    })
    .filter((r) => (r.billed_cents > 0 || r.hasInvoicePosting) && r.overpayment_cents > 0)
    .map(({ hasInvoicePosting: _ignore, ...rest }) => rest)
    .sort((a, b) => b.overpayment_cents - a.overpayment_cents);

  return {
    as_of: cutoff,
    negative_customer_ar: negativeCustomerAr,
    overpaid_invoices: overpaidInvoices,
  };
}

module.exports = { getArIntegritySummary };
