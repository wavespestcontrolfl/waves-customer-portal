const db = require('../models/db');
const logger = require('./logger');
const { lockCustomerComms } = require('../utils/customer-comms-lock');

// Deposit-stage cancellation orchestration (owner-scoped 2026-07-15):
// a customer who accepted an estimate, paid a deposit, and cancelled before
// any money beyond the deposit was collected. One admin action replaces the
// manual sequence across three pages + the Stripe dashboard:
//
//   1. void the unpaid signup invoice(s)  — the existing void side effects
//      cancel the annual-prepay term, reset billing_mode, restore the
//      deposit credit (credited → received), and stop dunning
//   2. cancel every non-terminal scheduled visit (business-initiated:
//      card-hold late-cancel fees are waived)
//   3. clear the membership tier (customer stays ACTIVE — "No Plan")
//   4. refund the deposit remainder at FACE VALUE (surcharge stays earned —
//      owner ruling 2026-07-15), Stripe touched LAST so the DB never trails
//      the money
//   5. send the combined cancellation-confirmed + refund-issued email
//
// ORDER IS LOAD-BEARING: voiding before refunding is what turns a credited
// deposit back into an unapplied 'received' row, so the refund reconciles
// cleanly instead of tripping the manual-reconciliation alert.
//
// Paid/mid-term cancellations are deliberately OUT of scope — a term with
// collected money needs a proration decision, which is the owner's, not
// this service's. Every guard below fails toward "blocked and loud".

const TERMINAL_VISIT_STATUSES = ['completed', 'skipped', 'no_show', 'cancelled'];
// Mirrors cancellation-processor: only not-yet-started visits auto-cancel.
// Live in-progress work (en_route / on_site) blocks the flow — a tech
// rolling or on property is a dispatch decision, not a button's.
const CANCELLABLE_VISIT_STATUSES = ['pending', 'confirmed', 'rescheduled'];
// track_state values that disqualify a visit from this flow: a tech is
// actively working it (en_route/on_property, same list as
// cancellation-processor) or the tracker already reached 'complete' while
// the legacy status column lags — a delivered service means money is owed,
// not refundable.
const BLOCKED_TRACK_STATES = ['en_route', 'on_property', 'complete'];
// Statuses voidInvoice would refuse; preview mirrors them so the modal can
// explain the block instead of the void throwing mid-run. 'prepaid' is NOT
// listed: a credit-covered prepaid invoice (no payment_recorded_at, no
// payments row) is legitimately voidable and voidInvoice restores its
// credit; the cash-backed variant is caught by payment_recorded_at here
// and by voidInvoice's own money guards at execute time.
const NON_VOIDABLE_INVOICE_STATUSES = ['paid', 'processing', 'refunded'];
// Terms with collected money — presence of any of these blocks the flow.
// 'renewed'/'switch_plan' are DECIDED_COVERED_STATUSES in
// annual-prepay-renewals: still a paid coverage window, still a proration
// decision this service leaves to the owner.
const PAID_TERM_STATUSES = ['active', 'renewal_pending', 'renewed', 'switch_plan'];

function toCents(value) {
  return Math.round(Number(value || 0) * 100);
}

function parseLineItems(invoice) {
  try {
    const raw = invoice?.line_items;
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

// Resolve EVERY invoice carrying a deposit's credit. consumeDepositCredit
// stamps credited_invoice_id only on the invoice that fully consumed the
// row — when the credit split across invoices, the earlier partial ones
// are identifiable only by their deposit_credit line, and all of them must
// void for the full face value to become refundable.
async function invoicesCarryingDepositCredit(row, customerId) {
  const found = new Map();
  const candidates = await db('invoices')
    .where({ customer_id: customerId })
    .whereNot({ status: 'void' })
    .select('*');
  for (const inv of candidates) {
    if (parseLineItems(inv).some(
      (item) => item?.category === 'deposit_credit' && item?.estimate_id === row.estimate_id,
    )) {
      found.set(inv.id, inv);
    }
  }
  if (row.credited_invoice_id && !found.has(row.credited_invoice_id)) {
    const stamped = await db('invoices').where({ id: row.credited_invoice_id }).first();
    if (stamped && String(stamped.status) !== 'void') found.set(stamped.id, stamped);
  }
  return [...found.values()];
}

// A PAID decided lapse — the renewal declined (e.g. online, #4940) while the
// year was paid — is status 'cancelled' yet still collected annual money:
// its paid year runs to term_end, so the status-only exclusion above must
// not let it through (Codex #4940 r12 P1). Billing's own paid test
// (coveredTermsAsOf, no date window: paid, not refunded or voided).
async function paidDecidedLapseBlockers(customerId) {
  const { coveredTermsAsOf } = require('./annual-prepay-renewals');
  const lapses = await coveredTermsAsOf(db, null)
    .where({ 't.customer_id': customerId, 't.status': 'cancelled', 't.renewal_decision': 'cancel' })
    .select('t.id');
  return lapses.map(() => 'annual prepay term is paid through its term (renewal declined, money collected) — out of scope for signup cancellation');
}

// Everything the confirm modal shows, and every reason the run would be
// refused. Re-run by the POST handler immediately before executing so a
// stale modal can't authorize a run the current state forbids.
async function previewCancelSignup(customerId) {
  const customer = await db('customers')
    .where({ id: customerId })
    .first('id', 'first_name', 'last_name', 'waveguard_tier', 'billing_mode', 'active');
  if (!customer) {
    const err = new Error('Customer not found');
    err.status = 404;
    throw err;
  }

  const blockers = [];

  // New-customer accepts mint the deposit intent BEFORE a customer row
  // exists, so estimate_deposits.customer_id is often NULL and only the
  // estimate gets linked to the customer at accept time — the main
  // deposit-stage cancellation case must be found through the estimate.
  const deposits = await db('estimate_deposits as ed')
    .leftJoin('estimates as e', 'e.id', 'ed.estimate_id')
    .where((qb) => {
      qb.where('ed.customer_id', customerId).orWhere('e.customer_id', customerId);
    })
    .whereIn('ed.status', ['received', 'credited', 'refunding'])
    .select('ed.id', 'ed.estimate_id', 'ed.status', 'ed.amount', 'ed.credited_amount', 'ed.refunded_amount', 'ed.card_surcharge', 'ed.credited_invoice_id');

  if (deposits.some((d) => d.status === 'refunding')) {
    blockers.push('a deposit refund is already in flight — retry after it settles');
  }

  const refundableDeposits = deposits.filter((d) => ['received', 'credited'].includes(d.status));
  let refundTotalCents = 0;
  const invoicesToVoid = new Map();

  // Deposit money this flow still owes back if the account churns — an
  // UNAPPLIED received deposit, or a credit whose carrying invoice is still
  // voidable (voiding returns the money) or untraceable (unverifiable =
  // outstanding). A credit consumed by a PAID invoice is the established-
  // customer steady state — every legacy account keeps its credited signup
  // deposit row forever — and is NOT outstanding.
  let depositCreditRecoverable = false;
  for (const row of refundableDeposits) {
    const remainderCents = toCents(row.amount) - toCents(row.refunded_amount);
    if (remainderCents <= 0) continue;
    refundTotalCents += remainderCents;
    if (toCents(row.credited_amount) > 0) {
      const carrying = await invoicesCarryingDepositCredit(row, customerId);
      if (carrying.length === 0) {
        blockers.push('a deposit credit could not be traced to its invoice — manual reconciliation required');
        depositCreditRecoverable = true;
        continue;
      }
      for (const invoice of carrying) {
        if (NON_VOIDABLE_INVOICE_STATUSES.includes(String(invoice.status)) || invoice.payment_recorded_at) {
          blockers.push(`deposit credit sits on ${invoice.invoice_number || 'an invoice'} which is ${invoice.status} — refund that payment instead`);
          continue;
        }
        invoicesToVoid.set(invoice.id, invoice);
        depositCreditRecoverable = true;
      }
    } else {
      depositCreditRecoverable = true;
    }
  }

  if (refundTotalCents <= 0) {
    blockers.push('no refundable deposit on file');
  }

  // Annual-prepay terms: a payment_pending term cancels via its invoice
  // void; a term with collected money blocks the whole flow.
  const terms = await db('annual_prepay_terms')
    .where({ customer_id: customerId })
    .whereNot({ status: 'cancelled' })
    .select('id', 'status', 'plan_label', 'prepay_invoice_id', 'prepay_amount', 'term_start', 'term_end');
  for (const term of terms) {
    if (PAID_TERM_STATUSES.includes(String(term.status))) {
      blockers.push(`annual prepay term is ${term.status} (money collected) — out of scope for signup cancellation`);
      continue;
    }
    if (term.prepay_invoice_id && !invoicesToVoid.has(term.prepay_invoice_id)) {
      const invoice = await db('invoices').where({ id: term.prepay_invoice_id }).first();
      if (invoice && String(invoice.status) !== 'void') {
        if (NON_VOIDABLE_INVOICE_STATUSES.includes(String(invoice.status)) || invoice.payment_recorded_at) {
          blockers.push(`prepay invoice ${invoice.invoice_number || ''} is ${invoice.status} — refund that payment instead`);
        } else {
          invoicesToVoid.set(invoice.id, invoice);
        }
      }
    }
  }

  blockers.push(...await paidDecidedLapseBlockers(customerId));

  // Live tracker states lead the legacy status column (track-transitions
  // flips track_state first, status sync is best-effort) — a visit with a
  // tech en route can still read status=confirmed. Same guard as
  // cancellation-processor's BLOCKED_TRACK_STATES.
  const candidateVisits = await db('scheduled_services')
    .where({ customer_id: customerId })
    .whereIn('status', CANCELLABLE_VISIT_STATUSES)
    .select('id', 'status', 'scheduled_date', 'service_type', 'track_state')
    .orderBy('scheduled_date', 'asc');
  const liveTracked = candidateVisits.filter((v) => BLOCKED_TRACK_STATES.includes(String(v.track_state)));
  const visits = candidateVisits.filter((v) => !BLOCKED_TRACK_STATES.includes(String(v.track_state)));

  const inProgress = await db('scheduled_services')
    .where({ customer_id: customerId })
    .whereNotIn('status', [...TERMINAL_VISIT_STATUSES, ...CANCELLABLE_VISIT_STATUSES])
    .select('id', 'status');
  const liveStates = [
    ...inProgress.map((v) => v.status),
    ...liveTracked.map((v) => v.track_state),
  ];
  if (liveStates.length > 0) {
    blockers.push(`a visit is in progress (${liveStates.join(', ')}) — resolve it on the dispatch board first`);
  }

  // Money collected on ANY visit (paid/processing invoice or recorded
  // payment) is beyond the deposit stage — including already-completed
  // visits this flow won't touch. The mid-term/proration decision is the
  // owner's, not this flow's.
  const InvoiceService = require('./invoice');
  const paidVisitInvoices = await db('invoices')
    .where({ customer_id: customerId })
    .where((qb) => InvoiceService.whereVisitLinked(qb))
    .where((qb) => {
      qb.whereIn('status', ['paid', 'processing']).orWhereNotNull('payment_recorded_at');
    })
    .select('id', 'invoice_number', 'status');
  if (paidVisitInvoices.length > 0) {
    blockers.push(`a visit invoice is ${paidVisitInvoices[0].status} (${paidVisitInvoices[0].invoice_number || paidVisitInvoices[0].id}) — money collected beyond the deposit; out of scope`);
  }

  return {
    eligible: blockers.length === 0,
    blockers,
    // The plan-cancel guard refuses on this too (not just eligible:true):
    // a deposit-stage account whose signup cancel is merely BLOCKED must
    // not slip through to the generic churn with its deposit stranded.
    depositOutstanding: deposits.some((d) => d.status === 'refunding') || depositCreditRecoverable,
    customer: {
      id: customer.id,
      tier: customer.waveguard_tier || null,
      billingMode: customer.billing_mode || null,
    },
    refundTotal: refundTotalCents / 100,
    deposits: refundableDeposits.map((d) => ({
      id: d.id,
      estimateId: d.estimate_id,
      status: d.status,
      amount: Number(d.amount || 0),
      refundedAmount: Number(d.refunded_amount || 0),
    })),
    invoices: [...invoicesToVoid.values()].map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoice_number,
      status: inv.status,
      total: Number(inv.total || 0),
      annualPrepayTermId: inv.annual_prepay_term_id || null,
    })),
    terms: terms.map((t) => ({
      id: t.id,
      status: t.status,
      planLabel: t.plan_label || null,
      prepayAmount: t.prepay_amount != null ? Number(t.prepay_amount) : null,
    })),
    visits: visits.map((v) => ({
      id: v.id,
      status: v.status,
      serviceDate: v.scheduled_date,
      serviceType: v.service_type,
    })),
  };
}

// Cancel one visit with the exact side-effect set the schedule bulk-cancel
// runs (business-initiated: hold fees waived). Idempotent — an already-
// cancelled row reruns the handlers harmlessly. Returns the visit's open
// invoices the best-effort void sweep could NOT resolve (in-flight PI,
// frozen statement, money racing in) so the caller can refuse to refund
// past them.
async function cancelVisitForOffboarding(visit, { actorId }) {
  // Re-read at cancel time: the preview's live-tracker guard is a snapshot,
  // and a tech can flip en_route between the preview and this write (the
  // tracker also LEADS the legacy status, so the row can still read
  // confirmed). Same fresh-read discipline as cancellation-processor —
  // active work is dispatch's call, never this button's.
  const fresh = await db('scheduled_services')
    .where({ id: visit.id })
    .first('status', 'track_state');
  if (!fresh) throw new Error('visit no longer exists');
  if (BLOCKED_TRACK_STATES.includes(String(fresh.track_state))) {
    throw new Error(`visit is live (${fresh.track_state}) — left for dispatch`);
  }
  if (![...CANCELLABLE_VISIT_STATUSES, 'cancelled'].includes(String(fresh.status))) {
    throw new Error(`visit is ${fresh.status} — left for dispatch`);
  }
  const { transitionJobStatus } = require('./job-status');
  await db.transaction(async (trx) => {
    await transitionJobStatus({
      jobId: visit.id,
      fromStatus: fresh.status,
      toStatus: 'cancelled',
      transitionedBy: actorId || null,
      notes: 'Signup cancellation',
      trx,
      // Caller-owned: offboarding suppresses via its OWN awaited
      // handleCancellation after its post-flip compensation check — a
      // fire-and-forget hook claim could land after a compensating revert
      // (codex r3).
      notifyCustomer: 'caller_suppress',
      // The tech notice waits for the live-state check below: a cancel the
      // tech raced by going en route is reverted, and must never have told
      // them their visit was cancelled.
      suppressTechNotice: true, suppressCancelAutofill: true,
    });
  });
  // The flip's atomic guard covers only `status` — a tech can tap En route
  // between the fresh read above and the flip while the tracker's
  // best-effort status sync fails. Re-read and COMPENSATE (mirrors
  // cancellation-processor): revert the flip with its own audit row and
  // leave the visit for dispatch.
  let wentLive = null;
  try {
    const postFlip = await db('scheduled_services').where({ id: visit.id }).first('track_state');
    if (postFlip && BLOCKED_TRACK_STATES.includes(String(postFlip.track_state))) {
      wentLive = postFlip.track_state;
    }
  } catch (trackCheckErr) {
    logger.error(`[customer-offboarding] post-flip track re-check failed for ${visit.id}: ${trackCheckErr.message}`);
  }
  if (wentLive) {
    await transitionJobStatus({
      jobId: visit.id,
      fromStatus: 'cancelled',
      toStatus: fresh.status,
      transitionedBy: actorId || null,
      notes: 'Signup-cancel reverted — tracker went live mid-request',
    });
    throw new Error(`visit went ${wentLive} mid-cancel — reverted, left for dispatch`);
  }
  // The cancel stands — now the assigned tech hears it (post-commit,
  // best-effort, gate-dark; recipient read from the row; silent for the
  // actor's own cancel). A row that was ALREADY cancelled when re-read
  // (another cancellation won after the preview) is a same-status repair:
  // its tech heard from that cancel, so no second card.
  if (String(fresh.status) !== 'cancelled') {
    void require('./tech-visit-notifications').notifyVisitCancelled({ visitId: visit.id, actorId: actorId || null, previousStatus: fresh.status });
  }
  // No per-visit customer notice — the flow sends ONE combined
  // cancellation + refund email (owner ruling 2026-07-15); this also keeps
  // refund-skipped runs silent toward the customer. handleCancellation
  // swallows its own failures (returns null after logging), so re-check
  // the reminder row like cancellation-processor does — one left active
  // can still text about a visit this flow already cancelled and refunded.
  const AppointmentReminders = require('./appointment-reminders');
  await AppointmentReminders.handleCancellation(visit.id, { sendNotification: false });
  const staleReminder = await db('appointment_reminders')
    .where({ scheduled_service_id: visit.id })
    .whereRaw('cancelled IS DISTINCT FROM true')
    .first('id');
  if (staleReminder) {
    throw new Error('appointment reminder still active after cancellation — needs manual review');
  }
  try {
    const { cancelCallFollowUpsForParentCancel } = require('./call-booking-catalog');
    await cancelCallFollowUpsForParentCancel({ conn: db, parentServiceId: visit.id, actorId: actorId || null });
  } catch (e) {
    logger.error(`[customer-offboarding] call follow-up cascade failed for ${visit.id}: ${e.message}`);
  }
  // Customer-visible track layer (mirrors cancellation-processor): the
  // public tracking payload derives cancelled state from track_state, so a
  // live track_view_token would keep showing the visit as scheduled after
  // the status flip. Normalize legacy NULL rows to 'scheduled' first so the
  // helper's guarded update matches and stamps cancelled_at.
  await db('scheduled_services')
    .where({ id: visit.id })
    .whereNull('track_state')
    .update({ track_state: 'scheduled' });
  const trackTransitions = require('./track-transitions');
  const trackResult = await trackTransitions.cancel(visit.id, { reason: 'Signup cancellation', actorId: actorId || null });
  if (!trackResult || trackResult.ok !== true) {
    // The public tracking payload derives cancelled state from track_state —
    // a failure here means the customer's link keeps showing the visit as
    // scheduled. Fail the visit so the refund gate holds it for repair.
    throw new Error(`tracker cancel failed (${(trackResult && trackResult.reason) || 'unknown'}) — repair on dispatch`);
  }
  const InvoiceService = require('./invoice');
  await InvoiceService.voidOpenInvoicesForCancelledService(visit.id);
  // The sweep is best-effort by design (unverifiable PI, frozen statement,
  // money racing in all log-and-skip) — re-query so a skipped invoice is a
  // reported fact, not a silent one.
  // Resolved-status DENYLIST (not the voidable allowlist): transient claims
  // like 'sending' and money states like 'paid'/'processing' must all read
  // as unresolved — anything not void/refunded/cancelled still needs a
  // human before money leaves.
  const unresolvedInvoices = await InvoiceService.unresolvedInvoicesForCancelledService(db, visit.id)
    .select('id', 'invoice_number', 'status');
  // One-time card holds: the waived release is the ONLY step that frees the
  // no-show hold — an exception or a lost race (held → charging) must gate
  // the refund, not just log. {handled:false, reason:'no_hold'} is the
  // normal non-card-hold case; a waived release reports {released:true}.
  const CardHolds = require('./estimate-card-holds');
  const holdOutcome = await CardHolds.handleCardHoldCancellation({ scheduledServiceId: visit.id, waiveFee: true, intent: 'offboard' });
  const holdClear = holdOutcome
    && (holdOutcome.reason === 'no_hold' || holdOutcome.released === true);
  if (!holdClear) {
    throw new Error('card hold could not be released — resolve it on the customer\'s billing tab');
  }
  // Appointment-card fee lane (mutually exclusive with holds — the rail
  // re-checks): the offboarding cancel is business-initiated, so the agreed
  // fee waives; a lost waive race gates the refund exactly like a hold.
  if (holdOutcome?.reason === 'no_hold') {
    const ApptCardRequests = require('./appointment-card-request');
    const apptOutcome = await ApptCardRequests.handleAppointmentCardCancellation({ scheduledServiceId: visit.id, waiveFee: true });
    if (!(apptOutcome && apptOutcome.released === true)) {
      throw new Error('appointment-card fee could not be waived — resolve it on the customer\'s billing tab');
    }
  }
  return { unresolvedInvoices };
}

async function cancelSignupAndRefundDeposit(customerId, { actorId = null } = {}) {
  const preview = await previewCancelSignup(customerId);
  if (!preview.eligible) {
    const err = new Error(`Signup cancellation blocked: ${preview.blockers.join('; ')}`);
    err.status = 409;
    err.blockers = preview.blockers;
    throw err;
  }

  const result = {
    invoicesVoided: [],
    visitsCancelled: 0,
    visitFailures: [],
    tierCleared: false,
    refunded: 0,
    email: null,
  };

  // 1. Void the unpaid signup invoice(s). voidInvoice re-runs its own hard
  // money guards under a row lock, cancels the linked annual-prepay term,
  // resets billing_mode, and restores the deposit credit. A failure here
  // aborts the run BEFORE any visit or money is touched.
  const InvoiceService = require('./invoice');
  for (const inv of preview.invoices) {
    const voided = await InvoiceService.voidInvoice(inv.id);
    result.invoicesVoided.push(voided.invoice_number || inv.id);
  }

  // 2. Stop any recurring series BEFORE sweeping visits (mirrors
  // cancellation-processor): a racing completion reads recurring_ongoing
  // and would otherwise mint a fresh pending visit behind the sweep.
  await db.transaction(async trx => {
    const rows = await trx('scheduled_services').where({ customer_id: customerId, is_recurring: true })
      .select('id', 'recurring_parent_id', 'customer_id', 'recurring_pattern');
    await require('./recurring-plan-decisions').recordRecurringSeriesStops(trx, rows, actorId);
    await trx('scheduled_services')
      .where({ customer_id: customerId, recurring_ongoing: true })
      .update({ recurring_ongoing: false, updated_at: trx.fn.now() });
  });

  // Cancel every cancellable visit. Per-visit failure isolation (mirrors
  // schedule bulk-cancel); failures and invoices the void sweep could not
  // resolve are collected — either one gates the refund below.
  const unresolvedInvoices = [];
  const cancelOne = async (visit) => {
    try {
      const { unresolvedInvoices: leftover } = await cancelVisitForOffboarding(visit, { actorId });
      result.visitsCancelled += 1;
      unresolvedInvoices.push(...leftover);
    } catch (e) {
      result.visitFailures.push({ id: visit.id, reason: e.message });
    }
  };
  for (const visit of preview.visits) await cancelOne(visit);
  // Straggler re-sweep: an auto-extension already in flight past the flag
  // flip can land after the preview read — catch anything cancellable that
  // appeared since.
  const stragglers = await db('scheduled_services')
    .where({ customer_id: customerId })
    .whereIn('status', CANCELLABLE_VISIT_STATUSES)
    .whereNotIn('id', preview.visits.map((v) => v.id))
    .select('id', 'status');
  for (const visit of stragglers) await cancelOne(visit);

  // Durable pre-refund re-scan — NOT just this run's findings: a prior
  // partial run can leave an open invoice on an already-cancelled visit
  // (which no re-run will sweep again), and a visit invoice can race into
  // paid/processing after the execute-time preview. Same for holds: a hold
  // this run failed to release stays a blocker on the NEXT run even though
  // its visit is already cancelled.
  const lingering = await db('invoices')
    .where({ customer_id: customerId })
    .where((qb) => InvoiceService.whereVisitLinked(qb))
    .whereNotIn('status', InvoiceService.CANCELLED_SERVICE_RESOLVED_STATUSES)
    .select('id', 'invoice_number', 'status');
  for (const inv of lingering) {
    if (!unresolvedInvoices.some((u) => u.id === inv.id)) unresolvedInvoices.push(inv);
  }
  const openHolds = await db('estimate_card_holds as h')
    .join('scheduled_services as s', 's.id', 'h.scheduled_service_id')
    .where('s.customer_id', customerId)
    .whereIn('h.status', ['held', 'charging'])
    .select('h.scheduled_service_id', 'h.status');
  // A cancelled visit whose tracker never got cancelled keeps showing the
  // customer a scheduled visit — and re-runs won't re-sweep cancelled rows,
  // so it must gate durably here (legacy pre-track rows are NULL and pass).
  const staleTrackers = await db('scheduled_services')
    .where({ customer_id: customerId, status: 'cancelled' })
    .whereNotNull('track_state')
    .whereNotIn('track_state', ['cancelled', 'complete'])
    .select('id', 'track_state');
  result.unresolvedInvoices = unresolvedInvoices.map((inv) => inv.invoice_number || inv.id);
  result.openCardHolds = openHolds.length;
  result.staleTrackers = staleTrackers.length;

  // 3. No Plan: clear the tier AND the monthly rate, keep the record ACTIVE
  // (win-back visible; owner ruling 2026-07-15). monthly_rate must go too —
  // the monthly billing cron selects active customers by monthly_rate > 0,
  // so a lingering rate would keep a "No Plan" customer billable. NULL, not
  // 0 (repo rule: 0 means "charge nothing", NULL means "no rate").
  // billing_mode was already reset by the term cancellation riding the
  // invoice void.
  // Per-application signups stamp billing_mode='per_application' +
  // per_application_fee at acceptance, and no term sync resets them — a
  // stale fee would let a straggler completion still price per-visit.
  // Re-read AFTER the voids: an annual-prepay term cancel restores the
  // customer's PRIOR mode, which can itself be 'per_application' — the
  // preview snapshot predates that restore. (NULL mode + NULL rate = the
  // monthly cron has nothing to charge.)
  const freshCustomer = await db('customers')
    .where({ id: customerId })
    .first('billing_mode');
  const perApplication = freshCustomer?.billing_mode === 'per_application';
  // ONE transaction for the scalar clear and the ledger clear (codex #3245
  // r3): a gate-on ledger failure must roll the rate-null back too —
  // otherwise the scalar commits while the old authoritative components
  // survive to be resurrected by a later re-signup. Gate-aware error
  // policy lives in the helper: advisory failures warn (transaction
  // commits); authoritative failures throw (everything rolls back).
  const tierCleared = await db.transaction(async (trx) => {
    // Rung 6 (scheduling/occupancy.js ORDERING CONTRACT) BEFORE the
    // customers row lock: this clears the tier and rewrites the ledger,
    // the writes the scoped cancellation wind-down serializes on.
    await lockCustomerComms(trx, customerId);
    const cleared = await trx('customers')
      .where({ id: customerId })
      .where((qb) => {
        qb.whereNotNull('waveguard_tier').orWhere('monthly_rate', '>', 0);
        if (perApplication) qb.orWhere('billing_mode', 'per_application');
      })
      .update({
        waveguard_tier: null,
        monthly_rate: null,
        ...(perApplication ? { billing_mode: null, per_application_fee: null } : {}),
        updated_at: trx.fn.now(),
      });
    await require('./plan-rate-ledger')
      .syncScalarWriteToLedger(trx, customerId, null, { source: 'offboarding' });
    return cleared;
  });
  result.tierCleared = tierCleared > 0;

  // 4. Refund the deposit remainder — but only past a CLEAN sweep. A visit
  // left uncancelled or an invoice the best-effort void skipped (in-flight
  // PI, frozen statement) means this account isn't cleanly at the deposit
  // stage: refunding past it could hand money back while a live pay
  // session or dunning still collects. Deposits stay 'received', so a
  // re-run after the human resolves the leftover picks the refund up.
  if (result.visitFailures.length > 0 || unresolvedInvoices.length > 0 || openHolds.length > 0 || staleTrackers.length > 0) {
    result.refundSkipped = 'unresolved visits/invoices/card holds/trackers — resolve them, then run this again to issue the refund';
    result.email = { ok: false, skipped: true, reason: 'refund_skipped' };
    logger.warn('[customer-offboarding] refund skipped — unresolved visits/invoices', {
      customerId,
      visitFailures: result.visitFailures,
      unresolvedInvoices: result.unresolvedInvoices,
    });
    return result;
  }

  // Face value only, Stripe last. The sweep owns the claim discipline; a
  // Stripe failure reverts the claim, raises the reconcile alert, and this
  // run still reports what happened.
  const { refundUnconsumedDeposits } = require('./estimate-deposits');
  const estimateIds = [...new Set(preview.deposits.map((d) => d.estimateId).filter(Boolean))];
  for (const estimateId of estimateIds) {
    const { refunded } = await refundUnconsumedDeposits({
      estimateId,
      reason: 'cancel_signup',
      includeSurchargeShare: false,
    });
    result.refunded += refunded;
  }

  // 5. Combined cancellation + refund email — only once money actually
  // moved. refundedTotal is THIS RUN's delta (result.refunded, the sum of
  // what refundUnconsumedDeposits actually moved via Stripe just above) —
  // NOT the ledger's cumulative refunded_amount, which also carries any
  // earlier partial refund (e.g. a dashboard refund taken weeks ago,
  // estimate-deposits.js's "cumulative across partial refunds" stamp).
  // Reporting the cumulative figure as "refunded today" overstates the
  // customer email/admin bell by whatever was already refunded before this
  // run, and — for a multi-deposit account where one deposit had a prior
  // partial refund and the OTHER deposit's Stripe refund fails THIS run —
  // the cumulative sum can equal preview.refundTotal even though this run
  // actually moved less, masking a failed refund as complete.
  const depositIds = preview.deposits.map((d) => d.id).sort();
  const refundedTotal = result.refunded;
  // Multi-deposit accounts: one Stripe failure lowers the sweep's total
  // WITHOUT throwing. The email promises ONE complete confirmation, so a
  // partial refund reports loudly and holds the email — the re-run that
  // recovers the remainder sends the full total (the amount-keyed dedupe
  // never collides with a different sum).
  const refundIncomplete = Math.round(refundedTotal * 100) < Math.round(preview.refundTotal * 100);
  if (refundIncomplete) {
    result.refundIncomplete = `refunded ${refundedTotal.toFixed(2)} of ${preview.refundTotal.toFixed(2)} — a deposit refund failed; re-run to retry the remainder`;
    result.email = { ok: false, skipped: true, reason: 'partial_refund' };
  } else if (refundedTotal > 0) {
    const PaymentLifecycleEmail = require('./payment-lifecycle-email');
    // The key carries THIS RUN's refunded cents: a retry that refunds a
    // deposit the first run couldn't must send a corrected email with the
    // new total, while an identical re-run (nothing left to refund, same
    // delta) still dedupes.
    const refundedCents = Math.round(refundedTotal * 100);
    result.email = await PaymentLifecycleEmail.sendCancellationRefundIssued({
      customerId,
      refundAmount: refundedTotal,
      refundDate: new Date(),
      planLabel: preview.terms[0]?.planLabel || preview.customer.tier || '',
      idempotencyKey: `account.cancellation_refund:${customerId}:${depositIds.join(',')}:${refundedCents}`,
    });
  } else {
    result.email = { ok: false, skipped: true, reason: 'no_refund_recorded' };
  }

  // Admin bell only on a COMPLETE refund — a failed/partial run must not
  // ring as a successful full refund.
  if (refundedTotal > 0 && !refundIncomplete) {
    try {
      const { triggerNotification } = require('./notification-triggers');
      const customer = await db('customers').where({ id: customerId }).first('first_name', 'last_name');
      await triggerNotification('payment_refunded', {
        amount: refundedTotal,
        customerName: [customer?.first_name, customer?.last_name].filter(Boolean).join(' '),
        isFullRefund: true,
      });
    } catch (e) {
      logger.warn(`[customer-offboarding] admin refund notification failed: ${e.message}`);
    }
  }

  logger.info('[customer-offboarding] signup cancelled', {
    customerId,
    invoicesVoided: result.invoicesVoided,
    visitsCancelled: result.visitsCancelled,
    visitFailures: result.visitFailures.length,
    refunded: result.refunded,
  });
  return result;
}

module.exports = {
  previewCancelSignup,
  cancelSignupAndRefundDeposit,
  _private: {
    invoicesCarryingDepositCredit,
    cancelVisitForOffboarding,
  },
};
