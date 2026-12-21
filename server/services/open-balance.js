/**
 * Open-balance reads (owner ruling 2026-08-08, Donovan case): everything a
 * customer still owes across their OTHER open invoices, for the
 * previous-balance surfaces (invoice email note, pay-page list) and the
 * completion balance sweep.
 *
 * Selection deliberately mirrors the portal "Pay now" query in
 * billing-v2.js GET /balance (the existing open-invoice authority):
 *   - status sent/viewed/overdue — bills the customer has actually been
 *     DELIVERED. Drafts are excluded on purpose: a draft was never presented,
 *     so it is neither shown as "previous balance" nor auto-charged.
 *   - payer_id NULL / payer_statement_id NULL in SQL, then a LIVE payer
 *     re-resolution per row (pre-push P0): a payer assigned after the
 *     invoice was minted can live only on scheduled_services (or as the
 *     customer's default payer) while the reused invoice row stays
 *     payer-null — the completion rails re-resolve for exactly this reason.
 *     A payer-billed row is the third party's debt, never the homeowner's
 *     balance; a failed resolve DROPS the row (fail closed, same direction
 *     as previsit-balance-reminder).
 *   - positive remainder (total − credit_applied − amount_paid), computed in SQL with the
 *     same GREATEST expression as the balance sum, oldest first.
 *
 * Invoices are NEVER merged, voided, or re-totalled here — each row keeps
 * its own service date, amount, and dunning age (that per-invoice age is
 * what keeps the oldest debt escalating — owner ruling #2).
 */

const db = require('../models/db');
const logger = require('./logger');
const { invoiceAmountDue, invoiceHeldForChemicalReview } = require('./invoice-helpers');
const { etDateString } = require('../utils/datetime-et');
const { invoiceOverdueSql } = require('./collections/account-anchor');

// Safety valve, not display pagination: high enough that every real
// customer's full balance fits (prod max open invoices per customer is
// single digits), low enough to bound the per-row payer resolves against
// pathological data. Hitting it is logged so an understated total is never
// silent (pre-push P1).
const MAX_OPEN_INVOICES = 200;

/**
 * The customer's open self-pay invoices, oldest first, excluding
 * `excludeInvoiceId` (the invoice currently being viewed/emailed/charged).
 * Every returned row has been live-payer-verified as self-pay. Callers
 * whitelist what they expose — in particular, sibling invoice TOKENS must
 * never ride a public by-token payload (pre-push P0: one leaked invoice
 * link must not fan out into bearer credentials for the account's other
 * invoices).
 */
// The ONE eligibility query — both the full read and the existence probe run
// this exact selection, so "is there an open balance" can never disagree with
// the invoice list (the columns are needed either way: eligibility itself is
// remainder > 0, cents-checked in JS below).
// The open-self-pay predicates, shared by the per-customer read below and
// the Zelle notice reconciler's cross-customer amount lookup so the two can
// never disagree about what "open self-pay invoice" means: presented
// (sent/viewed/overdue — drafts were never presented), not payer-billed, not
// on a statement, remainder > 0 (cents-checked again in JS by the caller).
const OPEN_SELF_PAY_SQL = [
  "invoices.status IN ('sent', 'viewed', 'overdue')",
  'invoices.payer_id IS NULL',
  'invoices.payer_statement_id IS NULL',
  "COALESCE(invoices.scheduled_send_error, '') NOT LIKE 'payer_billed:%'",
  "COALESCE(invoices.scheduled_send_error, '') NOT LIKE 'chemical_addon_review:%'",
].join(' AND ');

function applyOpenSelfPayPredicates(query) {
  return query
    .whereIn('invoices.status', ['sent', 'viewed', 'overdue'])
    .whereNull('invoices.payer_id')
    .whereNull('invoices.payer_statement_id')
    // A WITHDRAWN combined-visit packet invoice is not self-pay debt (pre-push
    // P0): its Bill-To moved to a third-party payer after the homeowner
    // already held the link, so it deliberately keeps a collectible status and
    // a NULL payer_id and records the move only in this stamp. The per-row
    // live re-resolution below cannot see it — that resolves the invoice's OWN
    // representative service, while the payer may have been assigned to
    // another billed member of the same packet. Left in, the row rides a
    // sibling's combined payment and the homeowner pays payer-owned debt.
    .whereRaw("COALESCE(invoices.scheduled_send_error, '') NOT LIKE 'payer_billed:%'")
    .whereRaw("COALESCE(invoices.scheduled_send_error, '') NOT LIKE 'chemical_addon_review:%'")
    .whereRaw('GREATEST(invoices.total - COALESCE(invoices.credit_applied, 0) - COALESCE(invoices.amount_paid, 0), 0) > 0');
}

function openInvoiceQuery(customerId, { excludeInvoiceId = null, database = db } = {}) {
  const query = applyOpenSelfPayPredicates(database('invoices').where({ customer_id: customerId }))
    .orderBy('created_at', 'asc')
    .limit(MAX_OPEN_INVOICES)
    .select(
      'id', 'invoice_number', 'status', 'service_type', 'service_date',
      'due_date', 'created_at', 'subtotal', 'discount_amount', 'total',
      'credit_applied', 'amount_paid', 'scheduled_service_id', 'service_record_id', 'visit_completion_packet_id', 'stripe_payment_intent_id',
      'notes',
      database.raw("? AS is_overdue", [invoiceOverdueSql(database)]),
    );
  if (excludeInvoiceId) query.whereNot('id', excludeInvoiceId);
  return query;
}

function applyWholeBalanceOpenSelfPayPredicates(query) {
  return applyOpenSelfPayPredicates(query)
    // Whole-balance match only (partial payments, owner 2026-10-29): a notice never matches an invoice that already holds a part payment.
    // The office records what is left from the invoice itself.
    .whereRaw('COALESCE(invoices.amount_paid, 0) = 0');
}

const UUID_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Live open-self-pay re-check for a batch of stored candidate invoice ids
// (used by GET /admin/invoices/payment-notices so paid, voided, part-paid, or
// payer-reassigned invoices never stay in the review dropdown). Shares the
// exact whole-balance predicate that POST /payment-notices/:id/apply enforces.
async function openSelfPayInvoicesByIds(invoiceIds, { database = db } = {}) {
  const validIds = [...new Set((Array.isArray(invoiceIds) ? invoiceIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => UUID_ID_RE.test(id)))];
  if (!validIds.length) return [];
  const rows = await applyWholeBalanceOpenSelfPayPredicates(database('invoices'))
    .join('customers', 'customers.id', 'invoices.customer_id')
    .whereIn('invoices.id', validIds)
    .select(
      'invoices.id', 'invoices.invoice_number', 'invoices.status', 'invoices.customer_id',
      'invoices.service_type', 'invoices.service_date', 'invoices.due_date', 'invoices.created_at',
      'invoices.total', 'invoices.credit_applied', 'invoices.amount_paid', 'invoices.scheduled_service_id',
      'invoices.scheduled_send_error',
      'customers.first_name as customer_first_name', 'customers.last_name as customer_last_name',
    );
  const out = [];
  let resolveErr = null;
  const onResolveFailure = (err) => { if (!resolveErr) resolveErr = err || new Error('Payer lookup failed'); };
  for (const row of rows) {
    const ok = await rowIsSelfPayDue(row.customer_id, row, { database, onResolveFailure });
    if (resolveErr) throw resolveErr;
    if (ok) out.push(row);
  }
  return out;
}

// Cross-customer: every open self-pay invoice whose amount due is within
// `toleranceCents` of `amountCents` (0 = exact cents — the only value the
// Zelle reconciler auto-applies on; a wider tolerance only builds the
// operator's candidate list). Joins the customer's name for identity
// corroboration. Callers still run rowIsSelfPayDue per row (live payer
// re-resolution, fail closed) before treating a row as settleable.
const MAX_AMOUNT_CANDIDATES = 25;
async function openSelfPayInvoicesByAmountDue(amountCents, { toleranceCents = 0, limit = MAX_AMOUNT_CANDIDATES, after = null, invoiceId = null, database = db } = {}) {
  const cents = Math.round(Number(amountCents));
  if (!Number.isFinite(cents) || cents <= 0) return [];
  const lo = cents - Math.max(0, Math.round(Number(toleranceCents) || 0));
  const hi = cents + Math.max(0, Math.round(Number(toleranceCents) || 0));
  const query = applyWholeBalanceOpenSelfPayPredicates(database('invoices'))
    .join('customers', 'customers.id', 'invoices.customer_id')
    .whereRaw('ROUND((invoices.total - COALESCE(invoices.credit_applied, 0) - COALESCE(invoices.amount_paid, 0)) * 100) BETWEEN ? AND ?', [lo, hi]);
  if (invoiceId) query.where('invoices.id', invoiceId);
  if (after) {
    query.whereRaw('(invoices.created_at, invoices.id) > (?::timestamptz, ?::uuid)', [after.created_at, after.id]);
  }
  return query
    .orderBy([{ column: 'invoices.created_at', order: 'asc' }, { column: 'invoices.id', order: 'asc' }])
    .limit(Math.min(Math.max(1, Number(limit) || MAX_AMOUNT_CANDIDATES), MAX_AMOUNT_CANDIDATES))
    .select(
      'invoices.id', 'invoices.invoice_number', 'invoices.status', 'invoices.customer_id',
      'invoices.service_type', 'invoices.service_date', 'invoices.due_date', 'invoices.created_at',
      database.raw('invoices.created_at::text as cursor_created_at'),
      'invoices.total', 'invoices.credit_applied', 'invoices.amount_paid', 'invoices.scheduled_service_id',
      'customers.first_name as customer_first_name', 'customers.last_name as customer_last_name',
    );
}

// The per-row self-pay test the SQL cannot make alone: cents-authoritative
// remainder plus the LIVE payer re-resolution (fail-closed toward DROP).
// `onResolveFailure` (optional) fires when the drop is a RESOLVE FAILURE
// rather than a genuine payer: dropping the row keeps disclosure fail-closed,
// but it also silently UNDERSTATES any total built from the survivors —
// callers that would present that total as a definitive figure (the SMS
// balance line) must be able to tell "smaller balance" from "incomplete
// balance" and suppress instead. Existing callers that render the invoices
// individually (email note, sweep) are unchanged.
async function rowIsSelfPayDue(customerId, row, { onResolveFailure = null, database = db } = {}) {
  if (!(invoiceAmountDue(row) > 0)) return false;
  if (invoiceHeldForChemicalReview(row)) return false;
  const PayerService = require('./payer');
  try {
    const resolved = await PayerService.resolveForInvoice({
      database,
      customerId: String(customerId),
      ...(row.scheduled_service_id ? { scheduledServiceId: String(row.scheduled_service_id) } : {}),
      throwOnError: true,
    });
    if (resolved?.payerId) return false;
  } catch (err) {
    logger.warn(`[open-balance] payer resolve failed for invoice ${row.invoice_number} — dropping from balance (fail closed): ${err.message}`);
    if (typeof onResolveFailure === 'function') onResolveFailure(err);
    return false;
  }
  return true;
}

async function openBalanceInvoices(customerId, { excludeInvoiceId = null, database = db, onResolveFailure = null, onTruncation = null } = {}) {
  if (!customerId) return [];
  const rows = await openInvoiceQuery(customerId, { excludeInvoiceId, database });
  if (rows.length >= MAX_OPEN_INVOICES) {
    logger.warn(`[open-balance] customer ${customerId} hit the ${MAX_OPEN_INVOICES}-invoice bound — balance surfaces may understate`);
    // Same tell-"smaller"-from-"incomplete" contract as onResolveFailure
    // (codex r3 P2): a full candidate page means self-pay rows can exist
    // beyond the cap, so any total built from this read may understate —
    // callers asserting the total as complete must be able to suppress.
    if (typeof onTruncation === 'function') onTruncation(rows.length);
  }

  const selfPay = [];
  for (const row of rows) {

    if (await rowIsSelfPayDue(customerId, row, { onResolveFailure, database })) selfPay.push(row);
  }
  return selfPay;
}

/**
 * EXISTENCE ONLY — "does this customer have any open self-pay balance", with
 * the exact same eligibility rules as the full read (same SQL, same
 * cents-authoritative remainder, same live payer re-resolution), but no total
 * is ever materialized and nothing amount-shaped is returned. Built for the
 * voice split tier (AGENTS.md): an unattested caller may hear THAT a balance
 * exists, and the figure must not even be fetched into the session. Stops at
 * the first qualifying row.
 */
async function openBalanceExists(customerId, { excludeInvoiceId = null, database = db } = {}) {
  if (!customerId) return false;
  // ⭐ NO AMOUNTS LEAVE THE DATABASE. The full read's projection carries
  // subtotal/total/credit_applied/amount_paid because its callers render them; an
  // existence probe has no business materializing 200 invoices' figures to
  // reduce them to a boolean. The cents-positive test runs IN SQL — the exact
  // integer arithmetic invoiceAmountDue performs
  // (ROUND(total·100) − ROUND(credit·100) − ROUND(amount_paid·100) > 0), not the float GREATEST the
  // broad-phase WHERE uses — and the projection is only what the live payer
  // re-resolution needs. Same eligibility rules, no figures in the process.
  const query = database('invoices')
    .where({ customer_id: customerId })
    .whereIn('status', ['sent', 'viewed', 'overdue'])
    .whereNull('payer_id')
    .whereNull('payer_statement_id')
    // Same withdrawal exclusion as the full read (pre-push P0) — this boolean
    // is SPOKEN to the customer, and payer-owned debt is not their balance.
    .whereRaw("COALESCE(scheduled_send_error, '') NOT LIKE 'payer_billed:%'")
    .whereRaw("COALESCE(scheduled_send_error, '') NOT LIKE 'chemical_addon_review:%'")
    .whereRaw('(ROUND(total * 100) - ROUND(COALESCE(credit_applied, 0) * 100) - ROUND(COALESCE(amount_paid, 0) * 100)) > 0')
    .orderBy('created_at', 'asc')
    .limit(MAX_OPEN_INVOICES)
    .select('id', 'invoice_number', 'scheduled_service_id');
  if (excludeInvoiceId) query.whereNot('id', excludeInvoiceId);
  const rows = await query;
  const PayerService = require('./payer');
  // ⭐ A DROPPED ROW IS NOT A "NO". The full read fails a resolve-outage row
  // toward DROP because SHOWING a possibly-payer-billed invoice is the harm
  // there. Here the harm is inverted: this boolean gets SPOKEN as "no open
  // balance" to a customer who may owe money, so a candidate lost to a
  // transient failure makes the answer INDETERMINATE (null) — the voice layer
  // already degrades null to "couldn't check, a team member can confirm".
  let anyResolveFailed = false;
  for (const row of rows) {
    try {
       
      const resolved = await PayerService.resolveForInvoice({
        customerId: String(customerId),
        ...(row.scheduled_service_id ? { scheduledServiceId: String(row.scheduled_service_id) } : {}),
        throwOnError: true,
      });
      if (resolved?.payerId) continue;
    } catch (err) {
      logger.warn(`[open-balance] payer resolve failed for invoice ${row.invoice_number} — existence answer degrades to indeterminate: ${err.message}`);
      anyResolveFailed = true;
      continue;
    }
    return true; // short-circuit at the first qualifying self-pay row
  }
  // ⭐ A FULL PAGE OF NON-QUALIFIERS IS NOT A "NO" EITHER. If the candidate
  // query hit its cap and every fetched row resolved to a payer, a self-pay
  // invoice can still exist beyond the cap — a confident false here would be
  // SPOKEN as "no open balance" to a customer who owes money. Off-the-end of
  // a full page is indeterminate, same degradation as a failed resolve.
  if (rows.length >= MAX_OPEN_INVOICES) return null;
  return anyResolveFailed ? null : false;
}

/**
 * { total, count, moreCount, invoices } for the previous-balance surfaces.
 * `total`/`count` cover the FULL self-pay open set; `invoices` is capped at
 * `displayLimit` for rendering, with `moreCount` carrying the remainder so a
 * capped list is never presented as complete (pre-push P1). `total` is the
 * cents-safe sum of per-invoice remainders — a pure sum, never
 * re-discounted or re-taxed (each invoice's own math already happened at
 * mint).
 */
async function openBalanceSummary(customerId, { displayLimit = 5, ...opts } = {}) {
  let complete = true;
  const invoices = await openBalanceInvoices(customerId, {
    ...opts,
    onResolveFailure: (err) => { complete = false; opts.onResolveFailure?.(err); },
    onTruncation: (count) => { complete = false; opts.onTruncation?.(count); },
  });
  const overdue = invoices.filter((invoice) => invoice.is_overdue === true);
  const totalCents = invoices.reduce(
    (sum, inv) => sum + Math.round(invoiceAmountDue(inv) * 100),
    0,
  );
  return {
    total: totalCents / 100,
    overdueTotal: overdue.reduce((sum, inv) => sum + Math.round(invoiceAmountDue(inv) * 100), 0) / 100,
    overdueCount: overdue.length,
    complete,
    asOf: etDateString(),
    count: invoices.length,
    moreCount: Math.max(0, invoices.length - displayLimit),
    invoices: invoices.slice(0, displayLimit),
  };
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_PORTAL_STATUSES = new Set(['sent', 'viewed', 'overdue']);

function unsupersededFailedDraftIds(facts) {
  const { isNeverAttemptedDeferral, metadataInvoiceId } = require('./failed-payments');
  const carrying = facts?.balanceCarryingInvoiceIds || new Set();
  const ids = (facts?.rows || [])
    .filter((r) => !isNeverAttemptedDeferral(r))
    .map(metadataInvoiceId)
    .filter((id) => id && UUID_SHAPE.test(id) && !carrying.has(id));
  return new Set(ids);
}

function queryPortalPayableCandidates(customerId, eligibleDraftIds, { invoiceIds, invoiceNumbers, limit, offset = 0, database }) {
  const query = database('invoices')
    .where({ customer_id: customerId })
    .where(function openOrEligibleDraft() {
      this.whereIn('status', ['sent', 'viewed', 'overdue']);
      if (eligibleDraftIds.size) {
        this.orWhere(function eligibleDraft() {
          this.where('status', 'draft').whereIn('id', [...eligibleDraftIds]);
        });
      }
    })
    .whereNull('payer_id')
    .whereNull('payer_statement_id')
    .where(function withdrawnExcluded() {
      this.whereNull('scheduled_send_error').orWhereNot('scheduled_send_error', 'like', 'payer_billed:%');
    })
    .where(function chemicalHoldExcluded() {
      this.whereNull('scheduled_send_error').orWhereNot('scheduled_send_error', 'like', 'chemical_addon_review:%');
    })
    .whereRaw('GREATEST(total - COALESCE(credit_applied, 0) - COALESCE(amount_paid, 0), 0) > 0');

  if (invoiceIds?.length || invoiceNumbers?.length) {
    query.where((qb) => {
      if (invoiceIds?.length) qb.orWhereIn('id', invoiceIds);
      if (invoiceNumbers?.length) qb.orWhereIn('invoice_number', invoiceNumbers);
    });
  }
  query.orderBy('created_at', 'asc');
  if (limit) query.limit(limit);
  if (offset > 0) query.offset(offset);

  return query.select(
    'id', 'status', 'token', 'invoice_number', 'due_date',
    'total', 'credit_applied', 'amount_paid', 'scheduled_service_id', 'service_record_id', 'visit_completion_packet_id',
    'scheduled_send_error',
  );
}

function formatPayablePortalRow(row, eligibleDraftIds) {
  if (!row.token) return null;
  if (invoiceHeldForChemicalReview(row)) return null;
  if (row.status && !OPEN_PORTAL_STATUSES.has(row.status) && !(row.status === 'draft' && eligibleDraftIds.has(String(row.id)))) {
    return null;
  }
  const amountDue = invoiceAmountDue(row);
  if (!(amountDue > 0)) return null;
  return {
    id: row.id != null ? String(row.id) : null,
    payUrl: `/pay/${row.token}`,
    amountDue,
    invoiceNumber: row.invoice_number || null,
    dueDate: row.due_date ?? null,
  };
}

/**
 * Shared portal payable-invoice read used by BOTH GET /api/billing/balance
 * (openInvoices) and listPortalPayments (failed-row payableInvoice links) so
 * the two surfaces on the Billing tab can never disagree about whether an
 * invoice is self-pay and payable.
 */
async function listPayablePortalInvoices(customerId, {
  failedFacts = null,
  invoiceIds = null,
  invoiceNumbers = null,
  limit = null,
  database = db,
} = {}) {
  const { loadFailedPaymentFacts } = require('./failed-payments');
  const { invoicePayerOwnership } = require('./invoice-payer-ownership');
  const facts = failedFacts || await loadFailedPaymentFacts(customerId, database);
  const eligibleDraftIds = unsupersededFailedDraftIds(facts);

  const payable = [];
  const pageSize = limit || MAX_OPEN_INVOICES;
  for (let offset = 0; offset < MAX_OPEN_INVOICES; offset += pageSize) {
    const rows = await queryPortalPayableCandidates(customerId, eligibleDraftIds, {
      invoiceIds, invoiceNumbers, limit: limit ? pageSize : null, offset, database,
    });
    for (const row of rows) {
      const formatted = formatPayablePortalRow(row, eligibleDraftIds);
      if (!formatted) continue;
      // Resolve live payer ownership via invoicePayerOwnership (covering direct
      // scheduled_service_id, service_record_id -> scheduled_service_id, and
      // customer default payer; fails closed when unverifiable).
      const owner = await invoicePayerOwnership({
        ...row,
        customer_id: row.customer_id || customerId,
        service_record_id: row.service_record_id ?? null,
      }, database);
      if (owner !== null) continue;
      payable.push(formatted);
      if (limit && payable.length >= limit) return payable;
    }
    if (!limit || rows.length < pageSize) break;
  }
  return payable;
}

module.exports = {
  // the shared open-self-pay definition (also the cash forecast's open invoices)
  OPEN_SELF_PAY_SQL, applyOpenSelfPayPredicates, applyWholeBalanceOpenSelfPayPredicates, openBalanceInvoices, openBalanceSummary, openBalanceExists, openSelfPayInvoicesByAmountDue, openSelfPayInvoicesByIds, rowIsSelfPayDue, listPayablePortalInvoices, MAX_OPEN_INVOICES, MAX_AMOUNT_CANDIDATES };
