/**
 * A Zelle credit whose invoice staff already marked paid by hand (owner 2026-12-26).
 *
 * On site the invoice is marked paid by Zelle before the bank reports the transfer, so the reconciler
 * finds no OPEN invoice and parks the credit. This pass links such a parked credit to that paid invoice.
 * It records no payment and sends nothing: the invoice, its ledger row and its receipt already exist.
 *
 * It links only when exactly one Zelle-paid invoice has the same cents under the payer's full name within
 * 7 days, no other transfer could be that payment (one staff ignored counts: it may be the first of two),
 * no unpaid invoice under that name is due the same cents, and the bank still reports the credit.
 * Everything else stays parked for a person. Runs inside the hourly bank-feed pass, under its gate.
 */
const db = require('../models/db');
const logger = require('./logger');
const { INVOICE_UNCOLLECTIBLE_STATUSES } = require('./invoice-helpers');
const { RECENT_PAID_ZELLE_WINDOW_DAYS, loadUnlinkedPaidZelleInvoices } = require('./zelle-parked-review');
const { RECORDED_BY, BANK_SOURCE, noticeAlertKey, bankEvidenceHolds } = require('./zelle-notice-reconciler');
const { payerNameCorroborates, payerLastNameMatches } = require('../utils/name-match');
const { etDateString } = require('../utils/datetime-et');
const { addDateOnlyDays, diffDateOnlyDays } = require('../utils/date-only');

const NOTICES = 'inbound_payment_notices';
const MATCH_METHOD = 'recorded_by_hand';
// possible_duplicate, multiple_matches and apply_failed each need a person's decision.
const LINKABLE_REASONS = ['no_match', 'name_mismatch', 'stale_notice'];

const customerOf = (row) => ({ first_name: row.customer_first_name, last_name: row.customer_last_name });
const couldBeSamePerson = (payerName, row) => payerNameCorroborates(payerName, customerOf(row)) || payerLastNameMatches(payerName, customerOf(row));
const noticeDay = (notice) => etDateString(new Date(notice.received_at));

function linkableNotices(conn) {
  return conn(NOTICES).where({ status: 'parked', source: BANK_SOURCE }).whereIn('park_reason', LINKABLE_REASONS)
    .whereNotNull('payer_name').whereNotNull('amount_cents');
}

function paysInvoice(notice, invoice) {
  return invoice.paid_cents === notice.amount_cents
    && Math.abs(diffDateOnlyDays(noticeDay(notice), invoice.paid_et_day)) <= RECENT_PAID_ZELLE_WINDOW_DAYS
    && payerNameCorroborates(notice.payer_name, customerOf(invoice));
}

function paidInvoicesAround(firstDay, lastDay, conn) {
  return loadUnlinkedPaidZelleInvoices(
    addDateOnlyDays(firstDay, -RECENT_PAID_ZELLE_WINDOW_DAYS),
    addDateOnlyDays(lastDay, RECENT_PAID_ZELLE_WINDOW_DAYS),
    { database: conn },
  );
}

// Another credit for the same cents that no invoice has taken. One that names no payer could be anyone's.
async function anotherTransferFits(conn, notice, invoice) {
  const others = await conn(NOTICES).whereNot({ id: notice.id }).where({ amount_cents: notice.amount_cents })
    .whereIn('status', ['parked', 'processing', 'ignored'])
    .whereRaw("(received_at AT TIME ZONE 'America/New_York')::date BETWEEN ?::date AND ?::date", [
      addDateOnlyDays(invoice.paid_et_day, -RECENT_PAID_ZELLE_WINDOW_DAYS),
      addDateOnlyDays(invoice.paid_et_day, RECENT_PAID_ZELLE_WINDOW_DAYS),
    ])
    .select('payer_name');
  return others.some((o) => !o.payer_name || couldBeSamePerson(o.payer_name, invoice));
}

// Drafts count: a completed visit's invoice can be paid on site before it is sent.
async function unpaidInvoiceFits(conn, notice) {
  const unpaid = await conn('invoices').join('customers', 'customers.id', 'invoices.customer_id')
    .whereNotIn('invoices.status', INVOICE_UNCOLLECTIBLE_STATUSES)
    .whereRaw('ROUND((invoices.total - COALESCE(invoices.credit_applied, 0) - COALESCE(invoices.amount_paid, 0)) * 100) = ?', [notice.amount_cents])
    .select('customers.first_name as customer_first_name', 'customers.last_name as customer_last_name');
  return unpaid.some((row) => couldBeSamePerson(notice.payer_name, row));
}

// A credit that matched a paid invoice but stays parked says why, or nobody can tell a refusal from a pass that never ran.
function leaveParked(notice, why) {
  logger.info(`[zelle-notice] notice ${notice.id} not linked to a recorded payment: ${why}`);
  return null;
}

async function recordedInvoiceFor(conn, notice) {
  const day = noticeDay(notice);
  const paid = (await paidInvoicesAround(day, day, conn)).filter((row) => paysInvoice(notice, row));
  if (paid.length !== 1) return leaveParked(notice, `${paid.length} paid invoices fit`);
  if (await anotherTransferFits(conn, notice, paid[0])) return leaveParked(notice, 'another transfer could be that payment');
  if (await unpaidInvoiceFits(conn, notice)) return leaveParked(notice, 'an unpaid invoice is due the same amount');
  return paid[0];
}

// Decide, lock (customer, invoice, notice, bank row), then decide again on the locked rows: an Apply, an
// Ignore, an undo or a bank change that landed meanwhile wins.
async function linkNotice(noticeId) {
  return db.transaction(async (trx) => {
    const notice = await linkableNotices(trx).where({ id: noticeId }).first();
    const found = notice && await recordedInvoiceFor(trx, notice);
    if (!found) return null;
    await trx('customers').where({ id: found.customer_id }).forKeyShare().first('id');
    await trx('invoices').where({ id: found.id }).forUpdate().first('id');
    const held = await linkableNotices(trx).where({ id: noticeId }).forUpdate().first('id');
    if (!held) return leaveParked(notice, 'it was decided meanwhile');
    if (!(await bankEvidenceHolds(trx, notice, { lock: true }))) return leaveParked(notice, 'its bank row is no longer open or no longer reads the same');
    const still = await recordedInvoiceFor(trx, notice);
    if (still?.id !== found.id) return null;
    await trx(NOTICES).where({ id: noticeId }).update({
      status: 'auto_applied',
      park_reason: null,
      apply_error: null,
      match_method: MATCH_METHOD,
      matched_invoice_id: found.id,
      matched_customer_id: found.customer_id,
      applied_at: new Date(),
      applied_by: RECORDED_BY,
      updated_at: new Date(),
    });
    await require('./admin-alert-episodes').closeAdminAlertKeys(trx, [noticeAlertKey(noticeId)], 'zelle notice linked', {
      resolution: `Matched to ${found.invoice_number}, already marked paid`,
    });
    return found;
  });
}

async function announceLink(noticeId, invoice) {
  logger.info(`[zelle-notice] notice ${noticeId} → ${invoice.invoice_number} (${MATCH_METHOD}; already marked paid, nothing sent)`);
  await require('./agent-control/auto-run-recorder').recordAutonomousRun({
    workflowId: 'zelle_bank_reconcile',
    sourceRunId: `zelle-linked:${noticeId}`,
    idempotencyKey: `zelle-linked:${noticeId}`,
    summary: `Matched a Zelle transfer to ${invoice.invoice_number}, already marked paid`,
    link: `/admin/invoices?invoice=${invoice.id}`,
    disposition: 'applied',
  });
}

// The hand-recorded payment was undone, or replaced by another tender: the bank's money is unclaimed
// again, so its card comes back. A refunded invoice did take the money.
async function releaseUndoneLinks() {
  const released = await db(NOTICES).where({ status: 'auto_applied', match_method: MATCH_METHOD })
    .whereIn('matched_invoice_id', db('invoices').select('id')
      .whereRaw("NOT (status = 'refunded' OR (status = 'paid' AND LOWER(COALESCE(payment_method, '')) = 'zelle'))"))
    .update({
      status: 'parked', park_reason: 'no_match', match_method: null, matched_invoice_id: null, matched_customer_id: null,
      applied_at: null, applied_by: null, updated_at: new Date(),
    });
  if (released) logger.info(`[zelle-notice] ${released} linked transfer(s) returned to review — the invoice is no longer paid by Zelle`);
  return released;
}

async function linkRecordedTransfers() {
  await releaseUndoneLinks();
  const waiting = await linkableNotices(db).orderBy('received_at', 'asc').select('id', 'payer_name', 'amount_cents', 'received_at');
  if (!waiting.length) return 0;
  const paid = await paidInvoicesAround(noticeDay(waiting[0]), noticeDay(waiting[waiting.length - 1]), db);
  let linked = 0;
  for (const notice of waiting.filter((n) => paid.some((row) => paysInvoice(n, row)))) {
    try {
      const invoice = await linkNotice(notice.id);
      if (!invoice) continue;
      linked += 1;
      await announceLink(notice.id, invoice);
    } catch (err) {
      logger.error(`[zelle-notice] linking notice ${notice.id} to its recorded payment failed: ${err.message}`);
    }
  }
  return linked;
}

module.exports = { MATCH_METHOD, linkRecordedTransfers };
