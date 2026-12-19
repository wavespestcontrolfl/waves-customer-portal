/**
 * Completion full-balance Auto Pay sweep (owner ruling 2026-08-08: after a
 * visit's auto-charge, "take everything they owe").
 *
 * Runs ONLY after the completion rail's own auto-charge on the visit's
 * invoice SETTLED to 'paid' — the freshest possible proof the method is live
 * and Auto Pay is active. An ACH debit still 'processing' is money merely in
 * flight, NOT proof (pre-push r2 P0): it can still fail, and fanning out
 * further debits behind it would stack unauthorized attempts stop-on-failure
 * can't see — so ACH-tender completions never trigger the sweep (their old
 * invoices stay on the ordinary dunning rails; a webhook-triggered
 * post-settlement sweep is a possible follow-up, deliberately out of scope).
 * It then collects the
 * customer's OTHER open, already-DELIVERED self-pay invoices (open-balance.js
 * selection: sent/viewed/overdue, payer-free, statement-free, positive
 * remainder), oldest first, one chargeInvoiceWithSavedCard call per invoice.
 *
 * Per-invoice charges by design — never one inflated PaymentIntent:
 *   - every existing rail applies unchanged per invoice (durable charge
 *     claim, single surcharge authority, credit interplay, ledger row,
 *     receipt delivery), so the customer gets an itemized receipt for each
 *     invoice actually collected;
 *   - the cap passed per charge is that invoice's OWN current pre-tax
 *     subtotal net of discounts — re-enforced by the charge service against
 *     the LOCKED row, so an edit racing the sweep refuses instead of
 *     collecting an amount nobody saw;
 *   - requireAutopayForCustomerId re-verifies, under the customer row lock
 *     and per charge, that Auto Pay is still active and the supplied method
 *     is still the active default (a pause/opt-out mid-sweep stops it);
 *   - requireSelfPayScheduledServiceId re-verifies self-pay under lock for
 *     invoices that carry a visit (payer assigned mid-sweep → refuse).
 *
 * STOP-ON-FAILURE: any failure ends the sweep. A decline will decline again
 * on the next invoice; an ambiguous/orphaned outcome means money state is
 * unclear and nothing further may move; a guard refusal means account state
 * changed under us. Un-swept invoices keep their pay links and their own
 * dunning clocks exactly as today (oldest-invoice escalation — ruling #2).
 *
 * Only bills tied to performed work are swept (owner ruling 2026-09-26:
 * never charge a client before the visit) — see performedWorkPlan. A bill
 * minted ahead of its visit (estimate accept, setup fee) is collected by that
 * visit's own completion charge or stays on its pay link and dunning.
 *
 * A bill on a visit from a won Bill-by-invoice proposal is never swept (owner
 * 2026-10-30, bill-by-invoice.js): it bills by invoice on its Net term.
 *
 * Invoices whose follow-up sequence an admin explicitly STOPPED, and every
 * invoice of a customer with an active collections collection_hold (dispute
 * raised on a collections call), are skipped:
 * "stop dunning" (customer mailing a check, disputed bill) must also mean
 * "don't silently collect it off-session" — same signal previsit-balance
 * honors. The preflight here is only a cheap skip; the binding check runs
 * INSIDE the charge transaction (refuseWhenDunningStopped: FOR UPDATE on the
 * sequence row, serialized with the stop writer — pre-push P0), so a stop
 * committing mid-sweep refuses instead of colliding.
 *
 * Durability model — deliberately an OPPORTUNISTIC ACCELERATOR, not a
 * durable job: the sweep is detached (completion latency must not carry N
 * Stripe round-trips) and a crash/deploy between completion and sweep loses
 * nothing durable, because collection of these invoices never depended on
 * it — each stays open on its own pay link and its own dunning/late-payment
 * ladder exactly as today, and the customer's NEXT completion auto-charge
 * re-runs the sweep over whatever is still open. A durable replay queue
 * would also be the wrong shape for money movement here: a deferred replay
 * would charge off a stale eligibility snapshot, while re-running from a
 * fresh completion re-verifies everything live.
 *
 * Dark behind GATE_COMPLETION_BALANCE_SWEEP (fail-closed in every
 * environment); every outcome lands in autopay_log under
 * source 'completion_balance_sweep'.
 */

const db = require('../models/db');
const logger = require('./logger');
const { isEnabled } = require('../config/feature-gates');
const { openBalanceInvoices } = require('./open-balance');
const { invoiceAmountDue } = require('./invoice-helpers');
const { logAutopay } = require('./autopay-log');
const { etDateString, etCalendarDayOf } = require('../utils/datetime-et');
const { invoiceHasPositiveSetupFeeLine } = require('./estimate-first-application-invoice');
const { acceptedEstimateIdFromNotes } = require('./setup-fee-alert-reconcile');
const { billByInvoiceEstimateIds } = require('./bill-by-invoice');

const { collectionHoldInvoiceIds, isCollectionHoldRefusal } = require('./collections/collection-hold');
const { loadSkippedInvoiceReasonMap } = require('./closeout-card-skip');

const SWEEP_SOURCE = 'completion_balance_sweep';

// Invoices the dunning engines were told to leave alone: an admin-STOPPED
// follow-up sequence, OR an active collections_flags collection_hold on the
// invoice's customer (a dispute raised on a collections call — B10). Both
// mean "don't silently collect it off-session". A lookup failure THROWS
// (callers refuse rather than charge on an unproven state).
async function dunningStoppedInvoiceIds(invoiceIds, { database = db } = {}) {
  if (!invoiceIds.length) return new Set();
  const rows = await database('invoice_followup_sequences')
    .whereIn('invoice_id', invoiceIds)
    .where({ status: 'stopped' })
    .select('invoice_id');
  const stopped = new Set(rows.map((r) => String(r.invoice_id)));
  for (const id of await collectionHoldInvoiceIds(invoiceIds, { database })) stopped.add(id);
  return stopped;
}

// Owner ruling 2026-09-26: never charge a client before the visit. The
// sweep collects only a bill it can tie to performed work; everything else
// waits on its own pay link and dunning.
//   - A bill linked to a visit (its own scheduled_service_id, or its service
//     record's) is collectible once that visit is 'completed'. The charge
//     re-checks it under the visit lock (requireCompletedVisit).
//   - An unlinked bill is collectible only when its service_date is before
//     today (ET) and it is neither an estimate-acceptance bill (setup fee or
//     first application, any "accepted estimate #" stamp) nor a setup fee.
//   - A bill on a visit from a won Bill-by-invoice proposal is never
//     collectible here (owner 2026-10-30): it stays on its pay link and
//     reminders until its Net term.
// Returns Map(invoice id -> { visitId, ownVisit }) of collectible invoices.
async function performedWorkPlan(invoiceIds, { database = db, today = etDateString() } = {}) {
  const plan = new Map();
  if (!invoiceIds.length) return plan;
  // Read from the invoice row itself, not the candidate projection.
  const docs = await database('invoices')
    .whereIn('id', invoiceIds)
    .select('id', 'scheduled_service_id', 'service_record_id', 'service_date', 'notes', 'line_items');

  const recordIds = [...new Set(docs
    .filter((doc) => !doc.scheduled_service_id && doc.service_record_id)
    .map((doc) => String(doc.service_record_id)))];
  const recordVisit = new Map();
  if (recordIds.length) {
    const records = await database('service_records').whereIn('id', recordIds).select('id', 'scheduled_service_id');
    for (const r of records) if (r.scheduled_service_id) recordVisit.set(String(r.id), String(r.scheduled_service_id));
  }
  const visitOf = (doc) => (doc.scheduled_service_id
    ? String(doc.scheduled_service_id)
    : recordVisit.get(String(doc.service_record_id)) || null);

  const visitIds = [...new Set(docs.map(visitOf).filter(Boolean))];
  const completed = new Set();
  if (visitIds.length) {
    const rows = await database('scheduled_services').whereIn('id', visitIds).where({ status: 'completed' })
      .select('id', 'source_estimate_id');
    const billByInvoice = await billByInvoiceEstimateIds(database, rows.map((row) => row.source_estimate_id));
    for (const row of rows) {
      if (row.source_estimate_id && billByInvoice.has(String(row.source_estimate_id))) continue;
      completed.add(String(row.id));
    }
  }

  for (const doc of docs) {
    const visitId = visitOf(doc);
    if (visitId) {
      if (completed.has(visitId)) plan.set(String(doc.id), { visitId, ownVisit: !!doc.scheduled_service_id });
    } else if (doc.service_date && etCalendarDayOf(doc.service_date) < today
      && !acceptedEstimateIdFromNotes(doc.notes) && !invoiceHasPositiveSetupFeeLine(doc)) {
      plan.set(String(doc.id), { visitId: null, ownVisit: false });
    }
  }
  return plan;
}

/**
 * Charge the customer's other open invoices with the SAME saved method the
 * completion charge just succeeded on. Serial + oldest first; stops on the
 * first failure. Never throws — the completion response must not depend on
 * the sweep, and every outcome is logged.
 *
 * @param {string} customerId
 * @param {string} excludeInvoiceId — the visit's own invoice (just collected)
 * @param {string} paymentMethodId — payment_methods.id the completion charge used
 * @returns {{ charged: number, failed: number, skipped: number, considered: number }}
 */
async function runCompletionBalanceSweep({ customerId, excludeInvoiceId, paymentMethodId, triggerScheduledServiceId = null }) {
  const summary = { charged: 0, pending: 0, failed: 0, skipped: 0, considered: 0 };
  if (!isEnabled('completionBalanceSweep')) return { ...summary, gateOff: true };
  if (!customerId || !paymentMethodId) return summary;

  let candidates = [];
  let plan = new Map();
  try {
    candidates = await openBalanceInvoices(customerId, { excludeInvoiceId });
    summary.considered = candidates.length;
    if (!candidates.length) return summary;
    const stopped = await dunningStoppedInvoiceIds(candidates.map((inv) => inv.id));
    if (stopped.size) {
      summary.skipped += candidates.filter((inv) => stopped.has(String(inv.id))).length;
      candidates = candidates.filter((inv) => !stopped.has(String(inv.id)));
    }
    plan = await performedWorkPlan(candidates.map((inv) => String(inv.id)));
    summary.skipped += candidates.filter((inv) => !plan.has(String(inv.id))).length;
    candidates = candidates.filter((inv) => plan.has(String(inv.id)));
    if (candidates.length) {
      const skipTargets = candidates.map((inv) => ({
        ...inv,
        id: inv.id,
        service_record_id: inv.service_record_id || null,
        scheduled_service_id: inv.scheduled_service_id || plan.get(String(inv.id))?.visitId || null,
        visit_completion_packet_id: inv.visit_completion_packet_id || null,
      }));
      const closeoutSkipped = await loadSkippedInvoiceReasonMap(db, skipTargets);
      if (closeoutSkipped.size) {
        summary.skipped += candidates.filter((inv) => closeoutSkipped.has(String(inv.id))).length;
        candidates = candidates.filter((inv) => !closeoutSkipped.has(String(inv.id)));
      }
    }
  } catch (err) {
    logger.error(`[balance-sweep] candidate lookup failed for customer ${customerId}: ${err.message}`);
    return summary;
  }

  const StripeService = require('./stripe');
  for (const inv of candidates) {
    const { visitId, ownVisit } = plan.get(String(inv.id));
    // This invoice's own current amount is the ceiling — the same pre-tax
    // subtotal-net-of-discount comparator the completion rail caps with,
    // re-checked by the charge service against the LOCKED row so a
    // concurrent upward edit refuses instead of charging.
    const subtotalCents = Math.round(Number(inv.subtotal != null ? inv.subtotal : inv.total || 0) * 100);
    const discountCents = Math.max(0, Math.round(Number(inv.discount_amount || 0) * 100));
    const maxAuthorizedSubtotal = Math.max(0, subtotalCents - discountCents) / 100;
    try {
      const outcome = await StripeService.chargeInvoiceWithSavedCard(inv.id, paymentMethodId, {
        maxAuthorizedSubtotal,
        // Full charge-base ceiling in cents (pre-push r2 P0): the subtotal
        // cap can't see tax/total retotals or a reversed credit — the locked
        // amount due must not exceed this snapshot's.
        maxAuthorizedChargeCents: Math.round(invoiceAmountDue(inv) * 100),
        requireAutopayForCustomerId: customerId,
        // The visit the bill was tied to (its own, or its service
        // record's). The completed-visit verdict is binding under the
        // charge's visit lock, and a bill on its own visit must still be
        // that visit's bill.
        requireSelfPayScheduledServiceId: visitId,
        ...(visitId ? { requireCompletedVisit: true, requireInvoiceScheduledServiceBinding: ownVisit } : {}),
        // Binding default-payer check for ad-hoc invoices with no visit —
        // the visit-keyed guard has nothing to key on there (pre-push r2 P0).
        requireSelfPayCustomerId: customerId,
        // Binding stopped-dunning check under the charge locks — the
        // preflight above is only a cheap skip (pre-push P0).
        refuseWhenDunningStopped: true,
      });
      // Only a SETTLED outcome lets the sweep continue (pre-push r3 P0):
      // the charge service resolves with 'processing' for a bank debit
      // still in flight — that money can still fail, and fanning out
      // further off-session debits behind it would stack attempts
      // stop-on-failure can't see. 'paid' (card settled inline) and
      // 'prepaid' (credit covered, no charge) are final; anything else
      // records the in-flight fact and STOPS.
      const outcomeStatus = String(outcome?.status || '').toLowerCase();
      const settled = outcomeStatus === 'paid' || outcomeStatus === 'prepaid';
      if (settled) summary.charged += 1;
      else summary.pending += 1;
      try {
        await logAutopay(customerId, 'charge_success', {
          details: {
            source: SWEEP_SOURCE,
            invoice_id: inv.id,
            invoice_number: inv.invoice_number,
            trigger_scheduled_service_id: triggerScheduledServiceId,
            ...(settled ? {} : { in_flight: true, outcome_status: outcomeStatus || 'unknown' }),
          },
        });
      } catch (e) { /* log-only */ }
      if (!settled) {
        logger.info(`[balance-sweep] invoice ${inv.invoice_number} charge is '${outcomeStatus || 'unknown'}' (in flight) — sweep stopped for customer ${customerId}`);
        break;
      }
    } catch (err) {
      if (err?.code === 'CARD_CHARGE_SKIPPED_AT_CLOSEOUT') {
        // Closeout card-charge skip landed after the preflight: skip this
        // invoice without stopping the sweep for other eligible invoices.
        summary.skipped += 1;
        logger.info(`[balance-sweep] invoice ${inv.invoice_number} skipped (card charge skipped at closeout) for customer ${customerId}`);
        continue;
      }
      if (isCollectionHoldRefusal(err)) {
        // A collections dispute hold landed after the preflight (or its
        // lookup failed): a SKIP, not a failed charge. Stop the sweep quietly
        // (same stop-on-refusal posture); the next completion re-runs it.
        summary.skipped += 1;
        logger.info(`[balance-sweep] invoice ${inv.invoice_number} skipped (collections hold) for customer ${customerId} — sweep stopped`);
        try {
          await logAutopay(customerId, 'skipped_collection_hold', {
            details: { source: SWEEP_SOURCE, invoice_id: inv.id, invoice_number: inv.invoice_number, trigger_scheduled_service_id: triggerScheduledServiceId, error: String(err.message || '').slice(0, 300) },
          });
        } catch (e) { /* log-only */ }
        break;
      }
      summary.failed += 1;
      const fenced = StripeService.savedCardChargeSuppressesAlternateCollection(err);
      logger.warn(`[balance-sweep] charge ${fenced ? 'fenced' : 'failed'} for invoice ${inv.invoice_number} (customer ${customerId}) — sweep stopped: ${err.message}`);
      try {
        await logAutopay(customerId, 'charge_failed', {
          details: {
            source: SWEEP_SOURCE,
            invoice_id: inv.id,
            invoice_number: inv.invoice_number,
            trigger_scheduled_service_id: triggerScheduledServiceId,
            collection_fenced: fenced,
            reconciliation_required: !!StripeService.savedCardChargeNeedsReconciliation(err),
            error: String(err.message || '').slice(0, 300),
          },
        });
      } catch (e) { /* log-only */ }
      break; // stop-on-failure: remaining invoices keep pay links + dunning
    }
  }
  logger.info(`[balance-sweep] customer ${customerId}: ${summary.charged} charged, ${summary.failed} failed, ${summary.skipped} skipped of ${summary.considered} open`);
  return summary;
}

module.exports = { runCompletionBalanceSweep, dunningStoppedInvoiceIds, performedWorkPlan, SWEEP_SOURCE };
