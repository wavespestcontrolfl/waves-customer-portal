// Invoice issued ⇒ visit completed (owner ruling 2026-09-07). When an
// invoice tied to a visit is SENT to the customer or PAID by hand, the visit
// it bills happened — mark it completed without a service report, a
// completion text, a review ask, a charge, or a second invoice. The invoice
// is the customer-facing artifact. Dark by default: GATE_INVOICE_ISSUED_CLOSES_VISIT.
//
// The closeout itself is the canonical completion path in quiet (backfill)
// posture, so the service record, tracker state, tier snapshot, and the
// linked invoice's reuse all come from ONE mechanism — nothing is
// reimplemented here. This module only decides WHICH visit (the one the
// invoice is explicitly linked to — never inferred) and asks for the closeout.
const db = require('../models/db');
const logger = require('./logger');
const { isEnabled, reportAfterPayLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');

// A visit the technician has NOT started (job-status.js live vocabulary,
// minus the in-progress states). A NULL status counts too — see
// isLiveVisitStatus.
const OPEN_VISIT_STATUSES = ['pending', 'confirmed'];

// A visit whose technician ARRIVED and never closed it out (owner ruling
// 2026-10-04). The GPS arrival moves nearly every worked visit to on_site,
// so refusing on_site left the closeout with nothing to close: from the gate
// flip (2026-09-24) to 2026-10-04 it closed no visit at all. An arrived visit
// closes like an unstarted one once its day has passed; on its own day only
// money received closes it, and with GATE_REPORT_AFTER_PAY on only a payment
// that does not hold it for its report (see issuedCloseoutVisitRefusal). en_route stays with
// its technician on the visit day, and closes after the day passes only when
// paid in person by Tap-to-Pay (owner 2026-12-02, *add tap rule*). The r9 P1 concern (#4127: a quiet closeout would complete a
// visit whose job timer is still running) is answered by its real condition
// instead of by the status: a visit with a RUNNING job timer stays open
// (visitJobTimerRunning) — this module never writes payroll time.
const ARRIVED_VISIT_STATUSES = ['on_site'];
const EN_ROUTE_VISIT_STATUS = 'en_route';
const TAP_TO_PAY_COLLECTED_VIA = ['terminal_tap_to_pay', 'terminal_card_reader', 'tap_to_pay', 'card_present'];
const TAP_TO_PAY_WALLET_METHODS = ['apple_pay', 'google_pay'];

// ONE null-tolerant predicate for "the technician has not started this
// visit" (Codex round 16 P2 #4131) — a NULL status is a live visit (the
// repository's live-visit convention; the picker links invoices to such
// legacy rows), so it must pass exactly like pending/confirmed everywhere
// this decision is made.
function isLiveVisitStatus(status) {
  return status == null || OPEN_VISIT_STATUSES.includes(String(status));
}

function isArrivedVisitStatus(status) {
  return status != null && ARRIVED_VISIT_STATUSES.includes(String(status));
}

function isEnRouteVisitStatus(status) {
  return status != null && String(status) === EN_ROUTE_VISIT_STATUS;
}

// Direct Tap-to-Pay / Stripe Terminal proof on the invoice row itself.
// Wallets (apple_pay / google_pay) NEVER qualify from collected_via alone —
// a reopened Terminal invoice settled later via online wallet must verify
// card_present on its paid payments row first.
function isDirectTapToPayInvoice(invoice) {
  const pm = String(invoice?.payment_method || '').toLowerCase();
  if (pm === 'card_present') return true;
  if (TAP_TO_PAY_WALLET_METHODS.includes(pm)) return false;
  const via = String(invoice?.collected_via || '').toLowerCase();
  if (!TAP_TO_PAY_COLLECTED_VIA.includes(via)) return false;
  return !pm || TAP_TO_PAY_COLLECTED_VIA.includes(pm);
}

function settledEventDayFromMeta(rawMetadata) {
  let meta = rawMetadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { return null; }
  }
  const ms = meta?.settled_event_at ? new Date(meta.settled_event_at).getTime() : NaN;
  return Number.isFinite(ms) ? etDateString(new Date(ms)) : null;
}

async function settledEventDayFromPayments(conn, invoice) {
  const chargeId = invoice?.stripe_charge_id || null;
  const piId = invoice?.stripe_payment_intent_id || null;
  if (!chargeId && !piId) return null;
  const row = await conn('payments')
    .where('status', 'paid')
    .where((q) => {
      if (chargeId) q.where('stripe_charge_id', chargeId);
      if (piId) q.orWhere('stripe_payment_intent_id', piId);
    })
    .whereRaw("metadata->>'settled_event_at' ~ '^\\d{4}-\\d{2}-\\d{2}[T ]'")
    .orderBy('created_at', 'desc')
    .first('metadata');
  return row ? settledEventDayFromMeta(row.metadata) : null;
}

async function walletPaidCardPresent(conn, invoice) {
  const pm = String(invoice?.payment_method || '').toLowerCase();
  if (!TAP_TO_PAY_WALLET_METHODS.includes(pm) || !invoice?.stripe_payment_intent_id) return false;
  const row = await conn('payments')
    .where({ stripe_payment_intent_id: invoice.stripe_payment_intent_id, status: 'paid' })
    .whereRaw("metadata->>'payment_method' = 'card_present'")
    .first('id');
  return Boolean(row);
}

// Full Tap-to-Pay proof + verified collection ET day (owner 2026-12-02, *add tap rule*):
// requires a currently settled invoice (paid/prepaid), rejects online wallets
// even when stale collected_via remains, prefers verified Stripe settled_event_at,
// and never lets admin reconcile timestamps impersonate same-day or post-visit taps.
async function tapToPayProofForInvoice(conn, invoice, trigger) {
  const none = { tapToPay: false, collectionDay: null };
  if (trigger !== 'paid' || !invoice || !SETTLED_INVOICE_STATUSES.includes(String(invoice.status || ''))) return none;
  const qualified = isDirectTapToPayInvoice(invoice) || await walletPaidCardPresent(conn, invoice);
  if (!qualified) return none;
  const eventDay = await settledEventDayFromPayments(conn, invoice);
  if (eventDay) return { tapToPay: true, collectionDay: eventDay };
  const reconciled = Boolean(invoice.reconciled_at) || Boolean(invoice.collected_via);
  return { tapToPay: true, collectionDay: reconciled ? null : invoiceIssuedDay(invoice, 'paid') };
}

async function invoicePaidByTapToPay(conn, invoice, trigger) {
  return (await tapToPayProofForInvoice(conn, invoice, trigger)).tapToPay;
}

function tapToPayInvoiceSql() {
  const viaList = TAP_TO_PAY_COLLECTED_VIA.map((v) => `'${v}'`).join(', ');
  const walletList = TAP_TO_PAY_WALLET_METHODS.map((v) => `'${v}'`).join(', ');
  return `(
    LOWER(COALESCE(i.payment_method, '')) = 'card_present'
    OR (
      LOWER(COALESCE(i.collected_via, '')) IN (${viaList})
      AND LOWER(COALESCE(i.payment_method, '')) IN ('', ${viaList})
    )
    OR (
      LOWER(COALESCE(i.payment_method, '')) IN (${walletList})
      AND i.stripe_payment_intent_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM payments p
        WHERE p.stripe_payment_intent_id = i.stripe_payment_intent_id
          AND p.status = 'paid'
          AND p.metadata->>'payment_method' = 'card_present'
      )
    )
  )`;
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const m = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

// The ET day the invoice's own row says it was settled (trigger 'paid':
// paid_at) or last delivered (any other trigger: the newest of sent_at /
// sms_sent_at / email_sent_at). Null when the row carries no such stamp — the
// caller then has only "now" to go on.
function invoiceIssuedDay(invoice, trigger) {
  if (!invoice) return null;
  const stamps = trigger === 'paid'
    ? [invoice.paid_at]
    : [invoice.sent_at, invoice.sms_sent_at, invoice.email_sent_at];
  const times = stamps.map((value) => (value ? new Date(value).getTime() : NaN)).filter(Number.isFinite);
  return times.length ? etDateString(new Date(Math.max(...times))) : null;
}

// invoiceIssuedDay plus the one stamp that lives on another row: a payer
// statement delivers its children as ONE document, so a child invoice
// carries no delivery stamp of its own — the statement's sent_at is its
// delivery proof (its paid_at is copied onto every child at settlement, so
// the 'paid' trigger needs nothing extra). Used by the resolver and by the
// completion's locked recheck, so both read the same proof.
async function issuedDayForInvoice(conn, invoice, trigger) {
  if (!invoice) return null;
  if (trigger === 'paid' || !invoice.payer_statement_id) return invoiceIssuedDay(invoice, trigger);
  const statement = await conn('payer_statements').where({ id: invoice.payer_statement_id }).first('sent_at');
  return invoiceIssuedDay({ ...invoice, sent_at: newestStamp(invoice.sent_at, statement?.sent_at) }, trigger);
}

function newestStamp(...values) {
  const times = values.map((value) => (value ? new Date(value).getTime() : NaN)).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)) : null;
}

// THE status + day rule, shared by the unlocked resolver, the canonical
// completion's locked recheck and (as SQL prefilters) the retry sweeps, so
// they can never drift apart. Returns null when the visit may close, else
// the reason it stays open.
//  - ARRIVED (on_site): the technician was there. A past day closes on a
//    send or a payment; today closes only on money received (a send proves
//    nothing about today — the office picker sends pre-completion invoices
//    before the tech arrives, Codex P1 r7 #4131). With GATE_REPORT_AFTER_PAY
//    on (owner 2026-11-19, *report after pay*), today does not close a visit
//    a payment holds for its report (`heldForReport`: the visit's live hold
//    names this invoice, or this payment would record it; see
//    reportAfterPayHold): the visit stays with its technician, whose
//    completion reuses the paid invoice, and the daily retry sweep closes it
//    on that payment once its day has passed. Left out, `heldForReport` is
//    false: the visit closes as with the gate off.
//  - UNSTARTED (pending / confirmed / NULL): nobody is known to have gone, so
//    the INVOICE must carry the proof: it was settled / delivered on a LATER
//    ET day than the visit (`issuedDay`, from the invoice's own stamps).
//    Settled or delivered on or before the visit day, it is a PREPAYMENT:
//    the day passing does not turn that into evidence the visit happened (it
//    may have been rained out and never moved), and closing it would take
//    the stop away from its technician (owner ruling 2026-10-04, replacing
//    the "payment closes any same-day visit" rule of #4127). Because the
//    proof is a durable stamp and not the clock at call time, a live
//    trigger, a redelivered webhook and a retry sweep days later all reach
//    the SAME verdict — there is no separate guard for unattended passes to
//    forget (pre-push audit: five findings on such guards). With no stamp on
//    the row the call time stands in, which is the live trigger's "past day".
//  - An ALLOWLIST (pre-push audit P1, slice 6): a missing trigger or one this
//    module has never heard of fails CLOSED on a same-day visit.
//  - Future or unparseable dates, same-day en_route, non-Tap-to-Pay en_route,
//    and every terminal status never close. Past-day en_route or unstarted
//    visits settled by Tap-to-Pay on or after their visit ET day close once
//    the day has passed (owner 2026-12-02, *add tap rule*).
function sameDayVisitRefusal(arrived, enRoute, { trigger, heldForReport }) {
  if (enRoute) return 'visit_en_route';
  return arrived && trigger === 'paid' && heldForReport !== true ? null : 'visit_scheduled_today';
}

function pastDayVisitRefusal(day, { today, issuedDay, enRoute, tapPaid, tapCollectionDay }) {
  if (tapPaid) {
    const tapDay = tapCollectionDay !== undefined ? tapCollectionDay : issuedDay;
    if (!tapDay || tapDay > today) return enRoute ? 'visit_en_route' : 'visit_prepaid';
    return day <= tapDay ? null : 'visit_prepaid';
  }
  // Never later than the call: a stamp from the future proves nothing yet.
  const proofDay = issuedDay && issuedDay < today ? issuedDay : today;
  return day < proofDay ? null : 'visit_prepaid';
}

function issuedCloseoutVisitRefusal(status, scheduledDate, { today = etDateString(), trigger = null, issuedDay = null, heldForReport = false, tapToPay = false, tapCollectionDay } = {}) {
  const arrived = isArrivedVisitStatus(status);
  const enRoute = isEnRouteVisitStatus(status);
  const tapPaid = tapToPay === true && trigger === 'paid';
  if (!arrived && !isLiveVisitStatus(status) && !(enRoute && tapPaid)) return `visit_${status}`;
  const day = dateOnly(scheduledDate);
  if (!day || day > today) return 'visit_in_future';
  if (day === today) return sameDayVisitRefusal(arrived, enRoute, { trigger, heldForReport });
  return arrived ? null : pastDayVisitRefusal(day, { today, issuedDay, enRoute, tapPaid, tapCollectionDay });
}

// A job timer still running on this visit means its technician is working
// it right now (GitHub r9 P1 #4127): the visit stays theirs, on any day and
// in any status. The timer ends on its own (the technician stops it, leaves
// the geofence, clocks out, or the 14-hour auto clock-out fires), and the
// next send / payment / sweep then finds the visit eligible. The closeout
// only READS time_entries; closing or re-timing an entry is payroll's.
async function visitJobTimerRunning(conn, visitId) {
  const running = await conn('time_entries')
    .where({ job_id: visitId, entry_type: 'job', status: 'active' })
    .first('id');
  return Boolean(running);
}

// The visit this invoice names — directly (scheduled_service_id, the only
// link the Invoices page writes at creation) or through its service record
// (service_record_id → service_records.scheduled_service_id). A record-only
// link means a completion already ran for that visit and the canonical
// completion refuses a second one (service_already_completed), so there is
// nothing to close — but the visit IS linked, so it is resolved and handed
// back for the refusal audit (GitHub r11 P2 #4127). An unattached office
// invoice is never paired by inference (owner ruling 2026-09-07).
async function linkedVisitForInvoice(conn, invoice) {
  if (invoice.scheduled_service_id) {
    const svc = await conn('scheduled_services').where({ id: invoice.scheduled_service_id }).first();
    return svc ? { svc } : { reason: 'no_visit' };
  }
  if (!invoice.service_record_id) return { reason: 'not_linked' };
  const record = await conn('service_records').where({ id: invoice.service_record_id }).first('scheduled_service_id');
  const visit = record?.scheduled_service_id
    ? await conn('scheduled_services').where({ id: record.scheduled_service_id }).first()
    : null;
  return { reason: 'record_linked_only', ...(visit ? { visit } : {}) };
}

// The two refusals that need a read beyond the visit row. Only the verdict
// itself is a refusal; a failed read inside either probe is an outage,
// rethrown carrying the visit (`linkedVisit`) so it lands in the caller's
// failure audit (code 'error') against this visit instead of being misfiled
// as a refusal (GitHub r6 P2 #4127).
//  - Packet ownership: a saved grouped closeout owns the visit's billing.
//  - Project-backed profile (requiresProject / projectBacked: special
//    projects, rodent exclusion, …): completes ONLY through the project's
//    close route; the canonical completion refuses it outright, so it is
//    excluded here with its own audited reason (GitHub r5 P2 #4127).
//    Resolved STRICT — an unverifiable profile must surface as an error, never
//    synthesize the generic profile and let a project-backed visit through.
async function probeVisitRefusal(conn, svc) {
  try {
    const { assertScheduledInvoiceNotPacketOwned } = require('./scheduled-invoice-mint');
    await assertScheduledInvoiceNotPacketOwned(conn, svc.id);
  } catch (err) {
    if (err?.code === 'VISIT_PACKET_OWNS_BILLING') return 'packet_owned';
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { linkedVisit: svc });
  }
  let profile;
  try {
    const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');
    profile = await resolveCompletionProfileForScheduledService(svc, conn, { strict: true });
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { linkedVisit: svc });
  }
  return (profile?.requiresProject || profile?.projectBacked) ? 'project_backed' : null;
}

// GATE_REPORT_AFTER_PAY (owner 2026-11-19, *report after pay*): a payment on
// an arrived visit's own day, while the paid invoice is the visit's only bill
// and the visit's completion sends the customer a report, HOLDS the visit open
// for its technician's report instead of closing it.
// The hold is DECIDED ONCE, by a closeout of that payment (its pay rail's, or
// a retry sweep's), where the closeout would otherwise close the visit, and
// RECORDED as an audit_log row on the visit (no migration; the closeout pins
// its record_payment target the same way). Two limits keep the cards that
// approve a closeout as they are with the gate off (pre-push audit rounds
// 8-11): a payment the Intelligence Bar's record_payment card approved never
// holds (reportAfterPayWouldHold), and a receipt resend, which retries a
// close, never records a hold (closeOutVisitForIssuedInvoice `recordHold`).
// Every reader reads the hold's row: the resolver and the completion's locked
// recheck, the completion's invoice choice, both retry sweeps and the
// Dispatch row. None re-derives the decision from stamps, because each stamp
// can change after the payment (pre-push audit rounds 2-7: an arrival
// backdated by the completion, a webhook's processing time, a bill added or
// voided since). A hold is LIVE while the invoice it names is still settled
// with the same payment (paid_at, to the millisecond) and still linked to the
// visit; the earliest live hold wins. A payment undone, refunded or moved
// leaves no live hold, and every reader then acts as with the gate off. Gate
// off: every reader reads nothing and acts as before the gate, so turning it
// off stops new holds and releases the recorded ones (the next sweep closes a
// held visit on its payment, as the payment would have).
const REPORT_AFTER_PAY_HOLD_ACTION = 'visit.report_after_pay_held';

// An invoice's paid_at in whole milliseconds, as text: the hold records it,
// and the live-hold test compares it, in SQL on both sides.
const paidAtMsSql = (column) => `(FLOOR(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint)::text`;

// The payment a closeout is running for, as its invoice row names it: paid_at
// in whole milliseconds, or null. A closeout carries it from the row it loaded
// to the hold's write and to the completion's locked recheck; both compare it
// with the row they read, through this same function (paymentReversed).
const paidAtMsOf = (invoice) => (invoice?.paid_at ? new Date(invoice.paid_at).getTime() : null);

// The live holds (hold row `h`, the invoice `hi` it names). The invoice is
// joined through the visit's own invoices (scheduled_service_id, indexed), so
// a lookup reads only that visit's rows.
function liveHoldsQuery(conn) {
  return conn('audit_log as h')
    .join('invoices as hi', 'hi.scheduled_service_id', 'h.resource_id')
    .where({ 'h.action': REPORT_AFTER_PAY_HOLD_ACTION, 'h.resource_type': 'scheduled_services' })
    .whereRaw("hi.id::text = h.metadata->>'invoiceId'")
    .whereIn('hi.status', SETTLED_INVOICE_STATUSES)
    .whereRaw(`${paidAtMsSql('hi.paid_at')} = h.metadata->>'paidAtMs'`);
}

// liveHoldsQuery as one SQL condition on the sweeps' visit `s`.
function liveHoldOnVisitSql() {
  return `EXISTS (SELECT 1 FROM audit_log h JOIN invoices hi ON hi.scheduled_service_id = h.resource_id
    WHERE h.action = '${REPORT_AFTER_PAY_HOLD_ACTION}' AND h.resource_type = 'scheduled_services' AND h.resource_id = s.id
      AND hi.id::text = h.metadata->>'invoiceId' AND hi.status IN (${SETTLED_INVOICE_STATUSES.map((status) => `'${status}'`).join(', ')})
      AND ${paidAtMsSql('hi.paid_at')} = h.metadata->>'paidAtMs')`;
}

// The visit's live hold: the invoice row it names, plus the payment it was
// decided on (`hold_paid_at_ms`), or null. Gate off: null, read nothing.
// Throws on a failed read; each caller says what that means for it.
async function reportAfterPayHold(conn, visitId) {
  if (!visitId || !reportAfterPayLive()) return null;
  const row = await liveHoldsQuery(conn).where('h.resource_id', visitId)
    .orderBy('h.created_at', 'asc').orderBy('h.id', 'asc')
    .first('hi.*', conn.raw("h.metadata->>'paidAtMs' as hold_paid_at_ms"));
  return row || null;
}

// A visit held on another invoice's payment is that payment's: no other
// invoice's closeout closes or holds it. The resolver, the hold's write and
// the completion's locked recheck all ask this one question.
const heldOnOtherInvoice = (held, invoiceId) => Boolean(held) && String(held.id) !== String(invoiceId);

// Would the payment on `invoice` hold `visit` now? The hold's own conditions,
// read-only: the gate is on, the technician has arrived (on_site), it is the
// visit's own ET day, no record_payment card approved the payment, the
// invoice is the visit's only bill (completionInvoicesOnVisits: every live
// row, plus a refunded one), and the visit's completion sends the customer a
// report. A visit with another bill on it closes on the
// payment, as with the gate off, and the closeout pins the paid invoice by id.
// A payment the Intelligence Bar's record_payment card approved carries that
// card's pin (approvedPaidCloseoutTargetFor: the visit the card said the
// payment completes, or 'none'), written in the payment's own transaction. It
// holds nothing, so what the card said stands on every path, as with the gate
// off (pre-push audit rounds 8-11: a card that deferred its close met the
// hold in a new way each round).
// The report is what the hold waits for (pre-push audit round 12): a visit
// whose completion sends the customer none closes on its payment, as with the
// gate off. The answer is the completion's own: its profile, resolved STRICT
// as probeVisitRefusal resolves it (a failed read throws and never becomes the
// generic profile), and its delivery posture
// (resolveCompletionDeliveryPosture, with the specialty report kill). No
// report: an internal-only consultation, a profile whose delivery is
// internal-only or disabled, and a project-backed visit, which the canonical
// completion refuses. `visit` must carry the columns the profile is resolved
// from (service_id, service_type, service_key_snapshot, is_recurring). So a
// recorded hold says a report is owed, and the Dispatch badge reads the hold
// alone (reportAfterPayHeldVisitIds).
// The resolver asks this, and the payment's closeout asks it again under the
// visit's mint lock when it records the hold.
// Owner ruling 2026-12-02 (*close quick calls*): quick/non-chemical visits
// (Bee/Wasp, Trapping, Exclusion, Sanitation, Web Sweep) close right away
// on same-day payment instead of holding overnight under GATE_REPORT_AFTER_PAY.
// Chemical pest, lawn, tree & shrub, termite, rodent bait, and inspection
// visits keep holding for their technician's service report.
const REPORT_AFTER_PAY_SKIP_FINDINGS_TYPES = new Set([
  'rodent_trapping',
  'rodent_exclusion',
  'rodent_sanitation',
  'wildlife_trapping',
]);
const REPORT_AFTER_PAY_SKIP_SERVICE_KEYS = new Set([
  'bee_wasp_removal',
  'honey_bee_removal',
  'mud_dauber_removal',
  'area_addon_web_sweep',
  'rodent_trapping',
  'rodent_trapping_followup',
  'rodent_trapping_exclusion',
  'rodent_trapping_sanitation',
  'rodent_trapping_exclusion_sanitation',
  'rodent_exclusion',
  'rodent_exclusion_only',
  'rodent_wire_mesh',
  'rodent_bird_box',
  'rodent_dead_animal_removal',
  'rodent_sanitation_light',
  'rodent_sanitation_standard',
  'rodent_sanitation_heavy',
  'rodent_trap_check_additional',
  'trap_only_retainer_monthly',
  'trap_only_retainer_plus',
  'trap_only_retainer_standard',
  'wildlife_trapping',
]);
const REPORT_AFTER_PAY_SKIP_NAME_RE = /^(?:bee\s*\/\s*wasp\s+nest\s+removal|honey\s+bee\s+removal|mud\s+dauber\s+nest\s+removal|web\s+sweep)(?:\s+service)?$/i;

function isReportAfterPayHoldSkippedService(profile, visit = null) {
  if (profile?.findingsType && REPORT_AFTER_PAY_SKIP_FINDINGS_TYPES.has(String(profile.findingsType))) return true;
  const key = String(profile?.serviceKey || visit?.service_key_snapshot || '').trim();
  if (key && REPORT_AFTER_PAY_SKIP_SERVICE_KEYS.has(key)) return true;
  const name = String(profile?.serviceName || visit?.service_type || '').trim();
  return !key && REPORT_AFTER_PAY_SKIP_NAME_RE.test(name);
}

async function reportAfterPayWouldHold(conn, { visit, invoice, today }) {
  if (!reportAfterPayLive() || !isArrivedVisitStatus(visit?.status) || dateOnly(visit?.scheduled_date) !== today) return false;
  if (await approvedPaidCloseoutTargetFor(conn, invoice.id)) return false;
  const { completionInvoicesOnVisits } = require('./completion-invoice-candidate');
  const ids = (await completionInvoicesOnVisits(conn, [visit.id])).map((row) => String(row.id));
  if (!ids.length || !ids.every((id) => id === String(invoice.id))) return false;
  const Profiles = require('./service-completion-profiles');
  const profile = await Profiles.resolveCompletionProfileForScheduledService(visit, conn, { strict: true });
  if (profile.requiresProject || profile.projectBacked) return false;
  if (isReportAfterPayHoldSkippedService(profile, visit)) return false;
  return !Profiles.resolveCompletionDeliveryPosture({
    typedFindingsType: profile.findingsType || null,
    completionMode: profile.completionMode,
    profileDeliveryMode: profile.deliveryMode,
    specialtyDeliveryDisabled: process.env.SPECIALTY_REPORT_DELIVERY_DISABLED === 'true',
    profileCategory: profile.category,
  }).suppressCustomerComms;
}

// The hold's write: the payment's closeout records it under the visit's mint
// lock, which every invoice writer of the visit and the issued closeout's
// completion take. It reads the visit's hold, the visit and the invoice again
// and records the row only if this payment holds the visit now. `paidAtMs` is
// the payment the closeout loaded (paidAtMsOf). Returns true when the visit is
// held on this payment (recorded now, or before). Returns a refusal code when
// the visit stays open for another reason: 'visit_paid_on_other_invoice' (held
// on another invoice's payment) or 'visit_payment_reversed' (the payment is
// gone: undone or charged back after the closeout read it, round 8, or undone
// and made again, round 11: the invoice then carries another payment, and
// that payment's own closeout decides for it). Returns null when this payment
// no longer holds the visit (a bill added, the visit moved or closed, its
// completion no longer sends a report, the gate off): the closeout then judges
// the visit as with the gate off, and its completion re-reads the hold and the
// payment under its own locks. The visit is read whole: the report condition
// resolves its completion profile from the row's identity columns. A failed
// read or write throws.
async function recordReportAfterPayHold(conn, { visitId, invoiceId, today, paidAtMs = null }) {
  if (!reportAfterPayLive()) return null;
  return conn.transaction(async (trx) => {
    await require('./scheduled-invoice-mint').acquireScheduledInvoiceMintLock(trx, visitId);
    const held = await reportAfterPayHold(trx, visitId);
    if (heldOnOtherInvoice(held, invoiceId)) return 'visit_paid_on_other_invoice';
    if (held) return true;
    const visit = await trx('scheduled_services').where({ id: visitId }).first();
    const invoice = await trx('invoices').where({ id: invoiceId })
      .first('id', 'status', 'scheduled_service_id', 'paid_at', trx.raw(`${paidAtMsSql('paid_at')} as paid_at_ms`));
    if (!visit || !invoice || String(invoice.scheduled_service_id) !== String(visitId)) return null;
    if (!invoice.paid_at_ms || paymentReversed(invoice, { trigger: 'paid', paidAtMs })) return 'visit_payment_reversed';
    if (!(await reportAfterPayWouldHold(trx, { visit, invoice, today }))) return null;
    await require('./audit-log').recordAuditEvent({
      actor_type: 'system',
      action: REPORT_AFTER_PAY_HOLD_ACTION,
      resource_type: 'scheduled_services',
      resource_id: visitId,
      metadata: { invoiceId: String(invoiceId), paidAtMs: invoice.paid_at_ms, day: today },
      critical: true,
      trx,
    });
    return true;
  });
}

// GATE_REPORT_AFTER_PAY (pre-push audit rounds 8, 9 and 11): a close on a
// payment, and a hold on one, need THAT payment still standing on the invoice
// row read under the lock: on the visit's own day, and after it, where the
// next day's sweep closes a held visit on its payment (round 9). A payment
// undone or charged back after the closeout's unlocked reads leaves the visit
// open, and so does one undone and made again: `paidAtMs` is the payment the
// closeout loaded (paidAtMsOf), and a row that carries another payment is that
// payment's to decide, by its own closeout or by the card that approved it
// (round 11). The completion refuses `issued_visit_payment_reversed`, which
// the retry sweep asks again, with the trigger and the pin the invoice's state
// then proves. Every paid rail runs the closeout only once the invoice is
// settled (a part payment runs none), so an unsettled row here is a payment
// that is gone. Gate off: false, so the close is as before the gate.
function paymentReversed(invoice, { trigger, paidAtMs = null } = {}) {
  if (trigger !== 'paid' || !reportAfterPayLive()) return false;
  if (!SETTLED_INVOICE_STATUSES.includes(String(invoice?.status))) return true;
  return paidAtMs != null && paidAtMsOf(invoice) !== paidAtMs;
}

// The completion's read of the hold: the held invoice, linked to the service
// record by the same statement that re-checks it under the invoice's row lock
// (still settled with the same payment, still linked to the visit). A payment
// undone between the read and the link leaves the visit unheld, and the
// completion then chooses its invoice as with the gate off (pre-push audit
// round 7). Returns the linked row, or null. Gate off: null. Throws on a
// failed read or write: the completion fails closed.
async function linkReportAfterPayHold(conn, { visitId, serviceRecordId, technicianId = null }) {
  const held = await reportAfterPayHold(conn, visitId);
  if (!held) return null;
  const [linked] = await conn('invoices')
    .where({ id: held.id, scheduled_service_id: visitId })
    .whereIn('status', SETTLED_INVOICE_STATUSES)
    .whereRaw(`${paidAtMsSql('paid_at')} = ?`, [String(held.hold_paid_at_ms)])
    .update({ service_record_id: serviceRecordId, technician_id: technicianId || held.technician_id || null, updated_at: new Date() })
    .returning('*');
  return linked || null;
}

// The visits among `visitIds` that a live hold keeps open, as a Set of ids;
// empty with the gate off. The Dispatch row's "Paid, report not sent" badge
// reads it and nothing else. Never the row's newest bill: a bill added after
// the payment is the office's and must not hide the report still owed. Never
// the visit's profile: a hold is recorded only where the completion sends the
// customer a report (reportAfterPayWouldHold), so the badge and the hold
// cannot disagree (pre-push audit round 12).
async function reportAfterPayHeldVisitIds(conn, visitIds) {
  const ids = [...new Set((visitIds || []).filter(Boolean).map(String))];
  if (!ids.length || !reportAfterPayLive()) return new Set();
  const rows = await liveHoldsQuery(conn).whereIn('h.resource_id', ids).distinct('h.resource_id as id');
  return new Set(rows.map((row) => String(row.id)));
}

// The visit this invoice bills, or null with the reason it was left alone.
// Every "no" keeps the visit open: a future date, a visit already closed, a
// grouped stop (the whole visit closes together), or a visit whose billing a
// saved grouped closeout owns. Once the linked visit row is in hand, every
// refusal carries it as `visit` so the caller can audit the refusal — and
// resume its OWN partially committed closeout on a completed one (see
// resumableIssuedCloseoutAttempt), never anyone else's. Read-only: it never
// records a hold (GATE_REPORT_AFTER_PAY), so the probes and the closeout
// share one judgment.
// GATE_REPORT_AFTER_PAY: a visit held on another invoice's payment closes on
// that payment only (`visit_paid_on_other_invoice`). One held on this payment
// stays open for the rest of its day (issuedCloseoutVisitRefusal's
// `heldForReport`), and so does one this payment would hold
// (reportAfterPayWouldHold) when the caller records no hold: the read-only
// probes, and a receipt resend's closeout. deferSameDay (a closeout that may
// record the hold: every pay rail's, and the retry sweeps'): the visit this
// payment would hold is judged as the sweep will judge it after its day:
// neither the same-day rule nor a running job timer (it ends before then, and
// the sweep checks it again) keeps it open, and every other refusal still
// does. The answer carries `deferred: true`: the closeout records the hold
// there (holdForReport). noHold (the record_payment card's probe, asked
// before its payment exists): that payment will carry the card's pin and hold
// nothing, so the visit is judged as with the gate off. A hold already
// recorded still counts.
async function resolveVisitForIssuedInvoice(conn, invoice, { today = etDateString(), trigger = null, deferSameDay, noHold } = {}) {
  if (!invoice) return { svc: null, reason: 'no_invoice' };
  const linked = await linkedVisitForInvoice(conn, invoice);
  if (!linked.svc) return { svc: null, reason: linked.reason, ...(linked.visit ? { visit: linked.visit } : {}) };
  const { svc } = linked;
  const leaveOpen = (reason) => ({ svc: null, reason, visit: svc });
  // Every read from here on is against a visit already in hand: a failed
  // one is an outage of THIS visit's closeout, rethrown carrying the visit
  // (`linkedVisit`) so the caller audits it as a failure (code 'error') —
  // the row the retry sweeps look for. Without the visit the failure had
  // nothing to be audited against and no sweep could ever retry it
  // (pre-push audit P1; probeVisitRefusal already did this for its two reads).
  try {
    // Status, day and the invoice's own proof decide together
    // (issuedCloseoutVisitRefusal): a NULL status is a live visit (Codex P2 r8
    // #4131), an arrived visit closes on a past day or on money received
    // today, and a visit nobody arrived at closes only on an invoice settled
    // or delivered after its day.
    const issuedDay = await issuedDayForInvoice(conn, invoice, trigger);
    const tapProof = await tapToPayProofForInvoice(conn, invoice, trigger);
    const held = await reportAfterPayHold(conn, svc.id);
    if (heldOnOtherInvoice(held, invoice.id)) return leaveOpen('visit_paid_on_other_invoice');
    const holdable = !noHold && trigger === 'paid' && await reportAfterPayWouldHold(conn, { visit: svc, invoice, today });
    // A visit this payment would hold: the closeout that records the hold
    // (deferSameDay) passes the same-day rule and skips the job timer; every
    // other caller reads the visit as held for its day.
    const deferred = deferSameDay && holdable;
    const refusedByState = issuedCloseoutVisitRefusal(svc.status, svc.scheduled_date, {
      today,
      trigger,
      issuedDay,
      heldForReport: holdable ? !deferSameDay : Boolean(held),
      tapToPay: tapProof.tapToPay,
      tapCollectionDay: tapProof.collectionDay,
    });
    if (refusedByState) return leaveOpen(refusedByState);
    if (!deferred && await visitJobTimerRunning(conn, svc.id)) return leaveOpen('visit_timer_running');
    if (svc.visit_id) {
      const { openMembers } = require('./visit-groups');
      if ((await openMembers(conn, svc.visit_id)).length >= 2) return leaveOpen('grouped_visit');
    }
    const refusal = await probeVisitRefusal(conn, svc);
    return refusal ? leaveOpen(refusal) : { svc, reason: null, visit: svc, deferred };
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { linkedVisit: svc });
  }
}

// The canonical completion commits status='completed' before its post-commit
// work (invoice back-link, tracker, tier snapshot) and parks a crashed run as
// a resumable attempt keyed by idempotency key. A later send/payment of the
// same invoice must reach that resume instead of reading "already completed"
// (pre-push P1) — but only for THIS closeout's own attempt, never a panel's.
async function resumableIssuedCloseoutAttempt(conn, { serviceId, idempotencyKey }) {
  const CompletionAttempts = require('./completion-attempts');
  const attempt = await conn('service_completion_attempts')
    .where({ service_id: serviceId, idempotency_key: idempotencyKey })
    .orderBy('updated_at', 'desc')
    .first('id', 'status');
  if (!attempt || attempt.status === 'succeeded' || attempt.status === 'failed') return false;
  const state = await CompletionAttempts.completionStatusForService({ serviceId, idempotencyKey }, conn);
  return state.state === 'resumable';
}

// Durable provenance of a quiet closeout: the record it committed carries
// structured_notes.issuedInvoiceCloseout (frozen requestReview: false). The
// delivery / payment paths consult it before enrolling a review ask
// (pre-push P1 r7): a closeout that committed its record but failed in its
// post-commit work reports closed: false, and if the invoice is already
// paid by the time of the fresh linkage read, the at-delivery ask would
// otherwise enroll against the very record that promised never to send it.
async function issuedCloseoutOwnsRecord(serviceRecordId, conn = db) {
  if (!serviceRecordId) return false;
  const record = await conn('service_records').where({ id: serviceRecordId }).first('structured_notes');
  if (!record) return false;
  let notes = record.structured_notes;
  if (typeof notes === 'string') {
    try { notes = JSON.parse(notes); } catch { return false; }
  }
  return Boolean(notes && typeof notes === 'object' && notes.issuedInvoiceCloseout);
}

// Payer-statement surfaces (GitHub r9 P1 #4127): a NET-terms statement
// delivers and settles its accrued child invoices as one document, so the
// individual-send hooks never see them. Statement delivery (markStatementSent)
// and settlement (the reconcile route and the Stripe webhook, AFTER their
// money transaction commits — the closeout takes its own row locks) run the
// closeout for every linked child. Best-effort, sequential, never throws.
async function closeOutVisitsForStatement(statementId, { trigger, actorTechnicianId = null, actorRole = null, conn = db } = {}) {
  let invoiceIds = [];
  try {
    // Every LINKED child — directly or through its service record — so a
    // record-only link reaches the resolver and is audited (GitHub r12 P2 #4127).
    invoiceIds = (await conn('invoices').where({ payer_statement_id: statementId })
      .where((q) => q.whereNotNull('scheduled_service_id').orWhereNotNull('service_record_id'))
      .select('id')).map((r) => r.id);
  } catch (err) {
    logger.error(`[invoice-issued-closeout] statement ${statementId}: child invoice lookup failed — no closeouts run: ${err.message}`);
    return { attempted: 0, closed: 0, failed: [] };
  }
  let closed = 0;
  const failed = [];
  for (const invoiceId of invoiceIds) {
    const out = await closeOutVisitForIssuedInvoice({ invoiceId, trigger, actorTechnicianId, actorRole, conn });
    if (out?.closed) closed += 1;
    else if (out?.reason === 'error') failed.push(invoiceId);
  }
  if (failed.length) {
    // A settled statement has no later send or payment to retry through
    // (GitHub r10 P2 #4127) — the failure is recorded on each child's
    // audit row and picked up by retrySettledStatementCloseouts.
    logger.warn(`[invoice-issued-closeout] statement ${statementId} ${trigger}: ${failed.length} child closeout(s) failed — ${failed.join(', ')}; the daily settled-statement sweep retries them`);
  }
  return { attempted: invoiceIds.length, closed, failed };
}

const CLOSEOUT_AUDIT_ACTIONS = ['visit.completed_on_invoice_issued', 'visit.completion_on_invoice_issued_refused'];
// This closeout's own completion attempt for the child invoice, committed but
// not finished (the canonical completion parks it under invoice-issued:<id>).
const OWN_PARKED_ATTEMPT_SQL = "EXISTS (SELECT 1 FROM service_completion_attempts a WHERE a.service_id = s.id AND a.idempotency_key = 'invoice-issued:' || i.id::text AND a.status NOT IN ('succeeded', 'failed'))";

// The durable retry for settlement closeouts (GitHub r10 P2 #4127). A
// statement settled with no prior delivery closeout (a finalized statement
// paid by check, say) runs its child closeouts exactly once, after the money
// transaction commits — and a child that failed there with a transient error,
// or never ran because the process died between the commit and the closeout,
// has no reachable retry: the statement is `paid`, so the reconcile route,
// the statement send and the webhook all refuse a second pass. The audit row
// every closeout writes is the persisted record of that failure; this sweep
// (the daily payer-statement scheduler tick) re-runs the closeout for each
// linked child of a recently settled statement whose visit is still open and
// not in the future — or already COMPLETED with this closeout's own attempt
// still parked (the canonical completion commits status='completed' before
// its post-commit work; a crash there leaves the attempt resumable and the
// tracker / snapshot work owed; pre-push P1 r10). An OPEN visit is retried
// only when its latest paid-trigger closeout audit is missing or an error: a
// child refused for a real reason (grouped, packet-owned, project-backed,
// moved) carries a non-error refusal row and is left alone — the sweep never
// re-audits an intentional no-op. An owned parked attempt outranks that
// filter (pre-push P1 r10 ×2): a settlement that ran while the delivery
// closeout was still running audited `visit_completed`, and if that worker
// then died the parked attempt is the truth, not the audit row. System
// actor: nobody is behind a retry.
// The rule's status + day admission, as SQL, for both sweeps (candidate
// invoice `i`, visit `s`): an unstarted visit on a past day; an arrived one on
// a past day, or today when the invoice / statement is SETTLED (`settledSql`,
// a boolean SQL expression — a send never closes a same-day visit) and, with
// GATE_REPORT_AFTER_PAY on, no live hold keeps the visit for its report
// (liveHoldOnVisitSql; a visit with no hold yet is admitted, and its closeout
// decides) — or a visit already completed with THIS closeout's own attempt
// still parked.
function retryableVisitFilter(q, today, settledSql, tapToPaySql = null) {
  const reportAfterPay = reportAfterPayLive();
  return q
    .where((open) => {
      open
        .where((unstarted) => unstarted.where((live) => live.whereIn('s.status', OPEN_VISIT_STATUSES).orWhereNull('s.status')).where('s.scheduled_date', '<', today))
        .orWhere((arrived) => arrived.whereIn('s.status', ARRIVED_VISIT_STATUSES)
          .where((day) => day.where('s.scheduled_date', '<', today)
            .orWhere((sameDay) => {
              sameDay.where('s.scheduled_date', '=', today).whereRaw(settledSql);
              if (reportAfterPay) sameDay.whereRaw(`NOT ${liveHoldOnVisitSql()}`);
            })));
      if (tapToPaySql) {
        open.orWhere((enRoute) => enRoute
          .where('s.status', EN_ROUTE_VISIT_STATUS)
          .where('s.scheduled_date', '<', today)
          .whereRaw(settledSql)
          .whereRaw(tapToPaySql));
      }
    })
    .orWhere((done) => done.where('s.status', 'completed').whereRaw(OWN_PARKED_ATTEMPT_SQL));
}

// Which audited refusal a sweep may reconsider. The question is not "was
// that refusal temporary" — that needed a list of codes, and the list kept
// missing one (pre-push audit, five findings) — but "is it about the STATE
// the visit, its timer or the system was in". State changes, and the
// sweeps' candidate filters plus the closeout's own rule re-decide it on
// current state, so a stale verdict costs one re-read and can never close
// anything the rule does not admit:
//  - every `visit_*` reason of issuedCloseoutVisitRefusal and the resolver
//    (visit_in_future, visit_en_route, visit_scheduled_today, visit_prepaid,
//    visit_timer_running, visit_paid_on_other_invoice, and the historical
//    visit_on_site that every arrived visit got before 2026-10-04);
//  - a race under the completion's row lock (`issued_visit_*`);
//  - a failure: `error`, or any 5xx the completion RETURNED rather than
//    threw (a failed profile / prepay read answers 503 with its own code).
// NOT reconsidered — these are about what the visit IS, and stay until a
// person changes it: grouped_visit, packet_owned, project_backed,
// record_linked_only, invoice_void, and every 4xx verdict of the completion
// with another code.
function isTransientRefusal(meta) {
  const code = String(meta?.code || '');
  return code === 'error' || code.startsWith('visit_') || code.startsWith('issued_visit_') || Number(meta?.status) >= 500;
}

// A receipt resend card's refusal (refuseUnapprovedTarget). It says what that one card approved, so it is no verdict for a
// retry: no sweep reads it, and the row under it, or none, decides as if that resend had not run. Read as a person's decision
// it blocked a send's retry after an undone payment; read as a refusal of the moment it hid a person's decision under it
// (pre-push audit, one finding each).
const RESEND_CARD_REFUSAL_CODE = 'visit_not_on_card';

// The latest closeout audit row for this (visit, invoice): `trigger` narrows
// it to one trigger, null reads any; a resend card's refusal is never read.
// Returns { action, meta } or null; throws on a failed read (the caller
// skips the row and the next pass re-reads).
async function latestCloseoutAudit(conn, { visitId, invoiceId, trigger = null, ignoreCodes = [] }) {
  const unread = [RESEND_CARD_REFUSAL_CODE, ...ignoreCodes];
  const query = conn('audit_log')
    .where({ resource_type: 'scheduled_services', resource_id: visitId })
    .whereIn('action', CLOSEOUT_AUDIT_ACTIONS)
    .whereRaw("metadata->>'invoiceId' = ?", [String(invoiceId)])
    .whereRaw(`COALESCE(metadata->>'code', '') NOT IN (${unread.map(() => '?').join(', ')})`, unread);
  if (trigger) query.whereRaw("metadata->>'trigger' = ?", [trigger]);
  const last = await query.orderBy('created_at', 'desc').first('action', 'metadata');
  if (!last) return null;
  let meta = last.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = {}; } }
  return { action: last.action, meta: meta || {} };
}

// Refusals that only a bar SEND's approval can produce (the card named a different visit). They say nothing about a settled
// invoice's closeout, which the pin never covers (pinDecisionFor), so the sweep does not let one block a paid retry.
const SEND_ONLY_REFUSAL_CODES = ['approved_target_mismatch'];

const refusedForTheMoment = (last) => Boolean(last) && last.action === 'visit.completion_on_invoice_issued_refused' && isTransientRefusal(last.meta);

// The visit an Intelligence Bar send's card said would be closed (a visit id) or 'none', kept as audit rows on the
// INVOICE (no new column). The send's own closeout is handed the target directly; these rows let the retry sweep, which
// re-enters with no caller, enforce the same target. Two rows make a pin:
//   - the PIN, written inside the send claim, carries the claim token and the target;
//   - the DELIVERY row, written when that claim's delivery finalized, carries the same token and the newest delivery
//     stamp the delivery left on the invoice.
// The sweep honors a pin only when its delivery row exists and the invoice's newest delivery stamp is still the one the
// delivery row recorded. A claim that ended without a delivery has no delivery row, and any later send (a page send, a
// second bar send) moves the stamp or carries its own token, so the pin never reaches another send's episode.
const CLOSEOUT_PIN_ACTION = 'invoice.send_closeout_target_approved';
const CLOSEOUT_PIN_DELIVERED_ACTION = 'invoice.send_closeout_target_delivered';
const CLOSEOUT_PIN_RETIRED_ACTION = 'invoice.send_closeout_target_retired';
const newestDeliveryMs = (row) => {
  const stamps = [row?.sent_at, row?.sms_sent_at, row?.email_sent_at].filter(Boolean).map((v) => new Date(v).getTime());
  return stamps.length ? Math.max(...stamps) : null;
};
const parseMeta = (meta) => {
  if (typeof meta !== 'string') return meta || {};
  try { return JSON.parse(meta); } catch { return {}; }
};
async function recordApprovedCloseoutTarget(invoiceId, approvedTarget, { conn = db, claimToken = null, actorTechnicianId = null, approvedVisit = null } = {}) {
  const { recordAuditEvent } = require('./audit-log');
  await recordAuditEvent({
    actor_type: actorTechnicianId ? 'admin' : 'system',
    actor_id: actorTechnicianId,
    action: CLOSEOUT_PIN_ACTION,
    resource_type: 'invoices',
    resource_id: invoiceId,
    metadata: { invoiceId: String(invoiceId), approvedTarget, ...(approvedVisit ? { approvedVisit } : {}), claimToken: claimToken ? String(claimToken) : null },
    critical: true,
    trx: conn,
  });
}

// A payment's pin (the Intelligence Bar's record_payment card): the visit the card said the payment's closeout would complete, or
// 'none'. Written IN the settlement transaction, so it commits with the payment or not at all, under the token `paid:<paid_at ms>`
// (a settled invoice has no send claim). The retry sweep honors it for that payment only (approvedPaidCloseoutTargetFor), so a later
// payment of a reopened invoice is judged as always. No target (the Invoices page) writes nothing.
const paidPinToken = (paidAt) => `paid:${new Date(paidAt).getTime()}`;
// approvedVisit (optional): the facts of the carded visit { serviceType, date, status, updatedAtMs }, kept in the same pin so the retry
// sweep re-asserts them too (see approvedVisitChanged).
async function recordApprovedPaidCloseoutTarget(invoiceId, approvedTarget, { conn = db, actorTechnicianId = null, approvedVisit = null } = {}) {
  if (!approvedTarget) return;
  const invoice = await conn('invoices').where({ id: invoiceId }).first('paid_at');
  if (!invoice?.paid_at) throw new Error('the paid invoice has no paid_at to bind the closeout pin to');
  await recordApprovedCloseoutTarget(invoiceId, approvedTarget, { conn, claimToken: paidPinToken(invoice.paid_at), actorTechnicianId, approvedVisit });
}
async function approvedPaidCloseoutTargetFor(conn, invoiceId) {
  const invoice = await conn('invoices').where({ id: invoiceId }).first('paid_at');
  if (!invoice?.paid_at) return null;
  const pin = await conn('audit_log').where({ resource_type: 'invoices', resource_id: invoiceId, action: CLOSEOUT_PIN_ACTION })
    .whereRaw("metadata->>'claimToken' = ?", [paidPinToken(invoice.paid_at)]).orderBy('created_at', 'desc').first('metadata');
  const meta = pin ? parseMeta(pin.metadata) : {};
  return meta.approvedTarget ? { target: meta.approvedTarget, ...(meta.approvedVisit ? { visit: meta.approvedVisit } : {}) } : null;
}

// The claim's delivery finalized: the pin written under this claim token is now the invoice's delivery episode.
async function recordApprovedCloseoutDelivery(invoiceId, claimToken, { conn = db, actorTechnicianId = null } = {}) {
  const { recordAuditEvent } = require('./audit-log');
  const stamps = await conn('invoices').where({ id: invoiceId }).first('sent_at', 'sms_sent_at', 'email_sent_at');
  await recordAuditEvent({
    actor_type: actorTechnicianId ? 'admin' : 'system',
    actor_id: actorTechnicianId,
    action: CLOSEOUT_PIN_DELIVERED_ACTION,
    resource_type: 'invoices',
    resource_id: invoiceId,
    metadata: { invoiceId: String(invoiceId), claimToken: claimToken ? String(claimToken) : null, deliveredAtMs: newestDeliveryMs(stamps) },
    critical: true,
    trx: conn,
  });
}

// A pin whose claim ended without a delivery (the claim was handed back): written by the sender, so the sweep can tell
// that pin is finished business and not a delivery whose marker went missing.
async function recordApprovedCloseoutRetired(invoiceId, claimToken, { conn = db } = {}) {
  const { recordAuditEvent } = require('./audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: CLOSEOUT_PIN_RETIRED_ACTION,
    resource_type: 'invoices',
    resource_id: invoiceId,
    metadata: { invoiceId: String(invoiceId), claimToken: claimToken ? String(claimToken) : null },
    // Critical: a retirement that did not land leaves an unbound pin, so the failure must reach the caller.
    critical: true,
    trx: conn,
  });
}

// A pin with no delivery and no retirement that nothing holds any more: the claim token is not the invoice's live claim
// (status 'sending' under that token) and the pin is older than the stale-claim window (invoice.js STALE_SENDING_SQL, 10 minutes).
// Such a pin is finished business: a live claim would still hold the invoice, and a stale one is parked for review.
const CLOSEOUT_PIN_STALE_MS = 10 * 60 * 1000;
function pinNoLongerHeld(invoice, token, pinCreatedAt, now = Date.now()) {
  const holds = invoice && invoice.status === 'sending' && invoice.send_claim_token && String(invoice.send_claim_token) === String(token);
  const created = pinCreatedAt ? new Date(pinCreatedAt).getTime() : NaN;
  return !holds && Number.isFinite(created) && now - created > CLOSEOUT_PIN_STALE_MS;
}

// What the sweep may do for an invoice's CURRENT delivery episode:
//   { target }   the newest delivery row whose recorded stamp is still the invoice's newest stamp names the claim token
//                that delivered it; the pin written under that token carries the target.
//   { unbound }  the newest pin has no delivery row at all and was not retired: its claim may have delivered with no
//                marker, so the sweep must not close anything the card did not approve (fail closed) - until nothing holds
//                the pin any more (pinNoLongerHeld), when it counts as retired and the invoice is judged as any page send.
//   null         no pin, a retired pin, or a pin whose episode a later send replaced (a page send is judged as always).
// Throws on a failed read (the sweep skips the row and the next pass re-reads).
async function approvedCloseoutTargetFor(conn, invoiceId) {
  const current = newestDeliveryMs(await conn('invoices').where({ id: invoiceId }).first('sent_at', 'sms_sent_at', 'email_sent_at'));
  if (current === null) return null;
  const ofInvoice = (action) => conn('audit_log').where({ resource_type: 'invoices', resource_id: invoiceId, action });
  const deliveries = await ofInvoice(CLOSEOUT_PIN_DELIVERED_ACTION).orderBy('created_at', 'desc').limit(5).select('metadata');
  const episode = (deliveries || []).map((row) => parseMeta(row.metadata)).find((meta) => meta.claimToken && meta.deliveredAtMs === current);
  if (episode) {
    const pin = await ofInvoice(CLOSEOUT_PIN_ACTION).whereRaw("metadata->>'claimToken' = ?", [String(episode.claimToken)])
      .orderBy('created_at', 'desc').first('metadata');
    const target = pin ? parseMeta(pin.metadata).approvedTarget : null;
    return target ? { target } : null;
  }
  const newest = await ofInvoice(CLOSEOUT_PIN_ACTION).whereRaw("COALESCE(metadata->>'claimToken', '') NOT LIKE 'paid:%'").orderBy('created_at', 'desc').first('metadata', 'created_at');
  const token = newest ? parseMeta(newest.metadata).claimToken : null;
  if (!token) return null;
  const finished = (await ofInvoice(CLOSEOUT_PIN_DELIVERED_ACTION).whereRaw("metadata->>'claimToken' = ?", [String(token)]).first('metadata'))
    || (await ofInvoice(CLOSEOUT_PIN_RETIRED_ACTION).whereRaw("metadata->>'claimToken' = ?", [String(token)]).first('metadata'));
  if (finished) return null;
  const live = await conn('invoices').where({ id: invoiceId }).first('status', 'send_claim_token');
  return pinNoLongerHeld(live, token, newest.created_at) ? null : { unbound: true };
}

// The sweeps' PREFILTER for the prepayment rule (issuedCloseoutVisitRefusal,
// `visit_prepaid`): a visit nobody arrived at whose invoice / statement was
// NOT settled or delivered on a later ET day than the visit. The closeout
// would refuse it by the same rule, from the invoice's own stamps, on its
// fresh read and again under the completion's lock — this only keeps the
// sweep from re-auditing that refusal every day. Correctness lives in the
// rule, not here.
function prepaidAndNobodyArrived(row) {
  if (isArrivedVisitStatus(row.visit_status)) return false;
  if (row.is_tap_to_pay && SETTLED_INVOICE_STATUSES.includes(String(row.invoice_status || ''))) {
    return !row.tap_collected_on_or_after_service_day;
  }
  return !row.issued_after_service_day;
}

// `column` settled / delivered on a later ET day than the visit's day.
const settledAfterServiceDaySql = (column) => `((${column}) AT TIME ZONE 'America/New_York')::date > s.scheduled_date`;

// A statement the payer HAS but has not settled (NET terms: weeks, or never),
// and one that is settled.
const DELIVERED_STATEMENT_STATUSES = ['sent', 'viewed', 'processing'];

// The statement children's sweep: the same retry as retryIssuedInvoiceCloseouts,
// for invoices that are delivered and settled through their payer statement
// (the name predates GitHub r5 P1 #5886, when only SETTLED statements were
// swept; a delivered, unpaid statement's children had no retry for a `sent`
// closeout that failed or was refused while a timer ran). A child is retried
// when its closeout never ran — the statement's delivery or settlement is the
// only trigger it gets — or was refused for a state that has since changed.
// Trigger and proof come from the statement: 'paid' + paid_at when settled,
// else 'sent' + sent_at.
async function retrySettledStatementCloseouts({ conn = db, today = etDateString(), sinceDays = 7 } = {}) {
  if (!isEnabled('invoiceIssuedClosesVisit')) return { candidates: 0, retried: 0, closed: 0 };
  const since = new Date(Date.now() - sinceDays * 86400000);
  const STATEMENT_ISSUED_AT_SQL = "CASE WHEN ps.status = 'paid' THEN ps.paid_at ELSE ps.sent_at END";
  let rows = [];
  try {
    rows = await conn('payer_statements as ps')
      .join('invoices as i', 'i.payer_statement_id', 'ps.id')
      .join('scheduled_services as s', 's.id', 'i.scheduled_service_id')
      .where((issued) => issued
        .where((settled) => settled.where('ps.status', 'paid').where('ps.paid_at', '>=', since))
        .orWhere((delivered) => delivered.whereIn('ps.status', DELIVERED_STATEMENT_STATUSES).where('ps.sent_at', '>=', since)))
      .where((q) => retryableVisitFilter(q, today, "ps.status = 'paid'"))
      .orderBy(['ps.id', 'i.id'])
      .select('ps.id as statement_id', 'ps.status as statement_status', 'i.id as invoice_id', 's.id as visit_id', 's.status as visit_status',
        conn.raw(`${OWN_PARKED_ATTEMPT_SQL} as own_attempt_parked`), conn.raw(`${settledAfterServiceDaySql(STATEMENT_ISSUED_AT_SQL)} as issued_after_service_day`));
  } catch (err) {
    logger.error(`[invoice-issued-closeout] statement retry: candidate lookup failed: ${err.message}`);
    return { candidates: 0, retried: 0, closed: 0 };
  }
  let retried = 0;
  let closed = 0;
  for (const row of rows) {
    const trigger = row.statement_status === 'paid' ? 'paid' : 'sent';
    if (!row.own_attempt_parked) {
      if (prepaidAndNobodyArrived(row)) continue;
      let last;
      try {
        last = await latestCloseoutAudit(conn, { visitId: row.visit_id, invoiceId: row.invoice_id, trigger });
      } catch (err) {
        logger.error(`[invoice-issued-closeout] statement retry: audit lookup failed for invoice ${row.invoice_id}: ${err.message}`);
        continue;
      }
      // Never ran for THIS trigger, or refused for a state that changed; a
      // refusal about what the visit is is left alone.
      if (last && !refusedForTheMoment(last)) continue;
    }
    retried += 1;
    const out = await closeOutVisitForIssuedInvoice({ invoiceId: row.invoice_id, trigger, conn, today });
    if (out?.closed) closed += 1;
  }
  if (retried) logger.info(`[invoice-issued-closeout] statement retry: ${rows.length} open linked child(ren), ${retried} retried, ${closed} closed`);
  return { candidates: rows.length, retried, closed };
}

// Statuses of an invoice the customer HAS (delivered, not yet settled), and of
// one that is settled. A draft or scheduled invoice is neither.
const DELIVERED_INVOICE_STATUSES = ['sent', 'viewed', 'overdue'];
const SETTLED_INVOICE_STATUSES = ['paid', 'prepaid'];
// The SAME stamp invoiceIssuedDay reads, as SQL (pre-push audit P1): a
// settled invoice's paid_at; otherwise the NEWEST delivery stamp (Postgres
// GREATEST ignores NULLs). A settled row with no paid_at falls back to its
// newest delivery so it is still windowed.
const NEWEST_DELIVERY_SQL = 'GREATEST(i.sent_at, i.sms_sent_at, i.email_sent_at)';
const ISSUED_AT_SQL = `CASE WHEN i.status IN ('paid', 'prepaid') THEN COALESCE(i.paid_at, ${NEWEST_DELIVERY_SQL}) ELSE ${NEWEST_DELIVERY_SQL} END`;
const ISSUED_AFTER_SERVICE_DAY_SQL = settledAfterServiceDaySql(ISSUED_AT_SQL);
const TAP_SETTLED_EVENT_AT_SQL = `(
  SELECT CASE
    WHEN p.metadata->>'settled_event_at' ~ '^\\d{4}-\\d{2}-\\d{2}[T ]' THEN (p.metadata->>'settled_event_at')::timestamptz
    ELSE NULL
  END
  FROM payments p
  WHERE p.status = 'paid'
    AND (
      (i.stripe_charge_id IS NOT NULL AND p.stripe_charge_id = i.stripe_charge_id)
      OR (i.stripe_payment_intent_id IS NOT NULL AND p.stripe_payment_intent_id = i.stripe_payment_intent_id)
    )
    AND p.metadata->>'settled_event_at' ~ '^\\d{4}-\\d{2}-\\d{2}[T ]'
  ORDER BY p.created_at DESC
  LIMIT 1
)`;
const TAP_COLLECTION_AT_SQL = `CASE WHEN i.reconciled_at IS NOT NULL OR i.collected_via IS NOT NULL THEN ${TAP_SETTLED_EVENT_AT_SQL} ELSE COALESCE(${TAP_SETTLED_EVENT_AT_SQL}, i.paid_at) END`;
const TAP_COLLECTED_DAY_SQL = `((${TAP_COLLECTION_AT_SQL}) AT TIME ZONE 'America/New_York')::date`;

async function loadRetryCandidates(conn, today, sinceDays) {
  const tapSql = tapToPayInvoiceSql();
  return conn('invoices as i')
    .join('scheduled_services as s', 's.id', 'i.scheduled_service_id')
    .whereNull('i.payer_statement_id')
    .whereIn('i.status', [...SETTLED_INVOICE_STATUSES, ...DELIVERED_INVOICE_STATUSES])
    .whereRaw(`${ISSUED_AT_SQL} >= ?`, [new Date(Date.now() - sinceDays * 86400000)])
    .where((q) => retryableVisitFilter(q, today, "i.status IN ('paid', 'prepaid')", tapSql))
    .orderBy('i.id')
    .select('i.id as invoice_id', 'i.status as invoice_status', 's.id as visit_id', 's.status as visit_status',
      conn.raw(`${OWN_PARKED_ATTEMPT_SQL} as own_attempt_parked`),
      conn.raw(`${ISSUED_AFTER_SERVICE_DAY_SQL} as issued_after_service_day`),
      conn.raw(`(${TAP_COLLECTED_DAY_SQL} >= s.scheduled_date AND ${TAP_COLLECTED_DAY_SQL} <= ?::date) as tap_collected_on_or_after_service_day`, [today]),
      conn.raw(`${tapSql} as is_tap_to_pay`));
}

// Does the visit's own state say this candidate should not be retried? A parked attempt of this closeout is always resumed;
// otherwise a prepaid-and-nobody-arrived visit is left to a person, and so is one whose latest audit row is a real refusal.
// An audit lookup that fails skips the row (logged), as the sweep always did.
async function skipByVisitState(conn, row, trigger) {
  if (row.own_attempt_parked) return false;
  if (prepaidAndNobodyArrived(row)) return true;
  try {
    const last = await latestCloseoutAudit(conn, { visitId: row.visit_id, invoiceId: row.invoice_id, ...(trigger === 'paid' ? { ignoreCodes: SEND_ONLY_REFUSAL_CODES } : {}) });
    return Boolean(last) && !refusedForTheMoment(last);
  } catch (err) {
    logger.error(`[invoice-issued-closeout] issued-invoice retry: audit lookup failed for invoice ${row.invoice_id}: ${err.message}`);
    return true;
  }
}

// What the invoice's closeout pin says the sweep may do. A bar send's card named the visit this closeout may close (or none):
// the sweep keeps to it. A settled invoice (trigger 'paid') keeps to the target its payment's pin names (a bar record_payment card),
// and is retried as the payment rails always do when there is no such pin.
//   { action: 'skip', reason }   close nothing (pin lookup failed, or a pin with no delivery marker and no retirement: the
//                                sweep cannot tell what the card approved)
//   { action: 'honor', target }  close only the visit the card named
//   { action: 'unpinned' }       no pin: the ordinary retry
async function pinDecisionFor(conn, row, trigger) {
  let pinned;
  try {
    pinned = await (trigger === 'sent' ? approvedCloseoutTargetFor : approvedPaidCloseoutTargetFor)(conn, row.invoice_id);
  } catch (err) {
    logger.error(`[invoice-issued-closeout] issued-invoice retry: pin lookup failed for invoice ${row.invoice_id}: ${err.message}`);
    return { action: 'skip', reason: 'pin_lookup_failed' };
  }
  if (pinned?.unbound) return { action: 'skip', reason: 'pin_unbound' };
  return pinned?.target ? { action: 'honor', target: pinned.target, ...(pinned.visit ? { visit: pinned.visit } : {}) } : { action: 'unpinned' };
}

// An unbound pin is audited once per sweep that meets it.
async function recordUnboundPin(row) {
  logger.warn(`[invoice-issued-closeout] issued-invoice retry: invoice ${row.invoice_id} has an approved closeout pin with no delivery marker; skipped`);
  try {
    await require('./audit-log').recordAuditEvent({
      actor_type: 'system', action: 'invoice.closeout_pin_unbound', resource_type: 'invoices', resource_id: row.invoice_id,
      metadata: { invoiceId: String(row.invoice_id), visitId: row.visit_id ? String(row.visit_id) : null },
    });
  } catch (auditErr) {
    logger.error(`[invoice-issued-closeout] unbound pin audit failed for invoice ${row.invoice_id}: ${auditErr.message}`);
  }
}

// One candidate: the trigger the invoice's own state proves, the visit-state skip, the pin decision, then the closeout.
// Returns { retried, closed } (zeros for a skip).
async function retryOneIssuedInvoice(row, { conn, today }) {
  const skipped = { retried: 0, closed: 0 };
  const trigger = SETTLED_INVOICE_STATUSES.includes(String(row.invoice_status)) ? 'paid' : 'sent';
  if (await skipByVisitState(conn, row, trigger)) return skipped;
  const decision = await pinDecisionFor(conn, row, trigger);
  if (decision.action === 'skip') {
    if (decision.reason === 'pin_unbound') await recordUnboundPin(row);
    return skipped;
  }
  const out = await closeOutVisitForIssuedInvoice({
    invoiceId: row.invoice_id, trigger, conn, today, ...(decision.action === 'honor' ? { approvedTarget: decision.target, approvedVisit: decision.visit } : {}),
  });
  return { retried: 1, closed: out?.closed ? 1 : 0 };
}

// THE durable retry for every invoice outside a statement (GitHub r1 P1 and
// r3 P1 ×2 #5886). Every rail — the Stripe webhook, cash / check / reconcile,
// the prepaid route, each send path — runs the closeout once, best-effort,
// after the delivery or the money commits. Whatever stops that one run (a
// transient failure, a process that died first, an audit row that could not
// be written, a job timer that was still running) has no reachable retry:
// nothing sends or settles that invoice a second time. So this sweep does not
// reconstruct what each rail did. It reads the durable state — a delivered or
// settled invoice still linked to an OPEN visit — and asks the closeout
// again, with the trigger the invoice's own state proves ('paid' when
// settled, else 'sent'). Runs daily (scheduler: invoice-issued-closeout-retry).
//
// Two tiers, by how much the state itself proves:
//  - ARRIVED (on_site): the technician was there and the invoice is out. That
//    is the whole rule, so the visit is retried whether or not a closeout ever
//    ran — never-ran, unaudited and refused-for-the-moment alike.
//  - UNSTARTED (pending / confirmed / NULL), past day: nobody is known to have
//    gone, so the invoice must carry the proof — delivered / settled on a
//    later ET day than the visit (prepaidAndNobodyArrived). A prepayment
//    whose day simply passed is left to a person. Past that guard it is
//    retried when its closeout never ran, or ran and was refused for the
//    moment.
// A visit already completed with this closeout's own attempt parked is
// resumed. A real refusal (grouped, packet-owned, project-backed, en_route)
// carries a non-transient audit row and is left alone.
async function retryIssuedInvoiceCloseouts({ conn = db, today = etDateString(), sinceDays = 7 } = {}) {
  const none = { candidates: 0, retried: 0, closed: 0 };
  if (!isEnabled('invoiceIssuedClosesVisit')) return none;
  let rows = [];
  try {
    rows = await loadRetryCandidates(conn, today, sinceDays);
  } catch (err) {
    logger.error(`[invoice-issued-closeout] issued-invoice retry: candidate lookup failed: ${err.message}`);
    return none;
  }
  let retried = 0;
  let closed = 0;
  for (const row of rows) {
    const out = await retryOneIssuedInvoice(row, { conn, today });
    retried += out.retried;
    closed += out.closed;
  }
  if (retried) logger.info(`[invoice-issued-closeout] issued-invoice retry: ${rows.length} candidate(s), ${retried} retried, ${closed} closed`);
  return { candidates: rows.length, retried, closed };
}

// One audit row per linked-visit outcome — completed, refused with the
// reason, or FAILED (a thrown resumability lookup / completion, including the
// supported post-commit failure whose visit may already be completed and
// back-linked) — so rollout diagnostics tell an intentional no-op from a
// failure (GitHub r5 P2 #4127). The operator behind the send / payment is
// the actor; an automated trigger (scheduled sends, collections, the Zelle
// reconciler) is the system — never the visit's technician. The recorded
// actor_type follows the AUTHENTICATED staff role (GitHub r7 P2): a
// technician-triggered closeout (the prepaid route) is audited as
// 'technician', never folded into 'admin' — callers that don't carry a role
// (every admin-only route) keep the prior 'admin' default.
async function auditCloseoutOutcome(run, { closed, visitId, resumed = false, status = null, code = null, error = null }) {
  const actorType = run.actorTechnicianId ? (run.actorRole === 'technician' ? 'technician' : 'admin') : 'system';
  try {
    const { recordAuditEvent } = require('./audit-log');
    await recordAuditEvent({
      actor_type: actorType,
      actor_id: run.actorTechnicianId || null,
      action: closed ? 'visit.completed_on_invoice_issued' : 'visit.completion_on_invoice_issued_refused',
      resource_type: 'scheduled_services',
      resource_id: visitId,
      metadata: { invoiceId: run.invoice?.id || run.invoiceId, trigger: run.trigger, resumed, status, code, ...(error ? { error } : {}) },
      // critical: the helper's default swallows a failed insert, which would
      // report a row that does not exist. The retry sweeps act on this row,
      // so its absence must be visible here (the catch below returns false).
      critical: true,
    });
    return true;
  } catch (auditErr) {
    logger.warn(`[invoice-issued-closeout] audit write failed for visit ${visitId}: ${auditErr.message}`);
    return false;
  }
}

// Phase 1 — a voided invoice closes nothing, UNLESS this closeout already
// committed on it and still owes side effects (pre-push P1 r7): the canonical
// completion lets that committed attempt resume past the void (its posture is
// frozen, nothing can be minted), so the wrapper must reach the resume too
// instead of stranding the tracker / snapshot work behind 'no_invoice' on
// every later send or payment. A linked visit left open by the void is
// audited like every other refusal (GitHub r7 P2 #4127). Returns the refusal
// result, or null to continue.
async function refuseVoidedInvoice(run) {
  const { invoice, conn } = run;
  if (String(invoice.status) !== 'void') return null;
  if (invoice.scheduled_service_id
    && await resumableIssuedCloseoutAttempt(conn, { serviceId: invoice.scheduled_service_id, idempotencyKey: run.idempotencyKey })) return null;
  // The linkage is resolved the same way as for a live invoice — a record-only
  // link names a visit too, and its void refusal is audited against it
  // (GitHub r12 P2 #4127). A direct link whose visit row is gone still
  // audits against the id the invoice carries.
  const linked = await linkedVisitForInvoice(conn, invoice);
  const visitId = linked.svc?.id || linked.visit?.id || invoice.scheduled_service_id || null;
  if (!visitId) return { closed: false, reason: 'no_invoice' };
  run.linkedVisitId = visitId;
  logger.info(`[invoice-issued-closeout] ${run.label} → visit ${visitId} left open (invoice_void)`);
  const audited = await auditCloseoutOutcome(run, { closed: false, visitId, code: 'invoice_void' });
  return { closed: false, reason: 'invoice_void', visitId, audited };
}

// Phase 2 — which visit, if any: the linked open visit, or this closeout's
// OWN resumable attempt on a completed one. A linked visit left open on
// purpose (already closed, future, grouped, packet-owned, record-linked) is
// recorded like a refused completion (GitHub r1 P2); an invoice with no visit
// link has nothing to audit against — the send / payment itself is logged.
// Sets run.svc / run.resuming and returns null to continue, else the refusal.
// GATE_REPORT_AFTER_PAY: a visit the payment would hold resolves as `deferred`
// for the hold phase below, unless this closeout records no hold (a receipt
// resend, `recordHold` false): that visit is then left open for its day.
async function resolveCloseoutTarget(run) {
  const resolved = await resolveVisitForIssuedInvoice(run.conn, run.invoice, { today: run.today, trigger: run.trigger, deferSameDay: run.recordHold });
  run.linkedVisitId = resolved.visit?.id || null;
  if (resolved.svc) {
    run.svc = resolved.svc;
    run.deferred = resolved.deferred === true;
    return null;
  }
  if (resolved.reason === 'visit_completed'
    && await resumableIssuedCloseoutAttempt(run.conn, { serviceId: resolved.visit.id, idempotencyKey: run.idempotencyKey })) {
    run.svc = resolved.visit;
    run.resuming = true;
    return null;
  }
  if (resolved.visit) {
    logger.info(`[invoice-issued-closeout] ${run.label} → visit ${resolved.visit.id} left open (${resolved.reason})`);
    const audited = await auditCloseoutOutcome(run, { closed: false, visitId: resolved.visit.id, code: resolved.reason });
    return { closed: false, reason: resolved.reason, visitId: resolved.visit.id, audited };
  }
  // No linked visit: nothing to audit against, and nothing a sweep could close.
  return { closed: false, reason: resolved.reason, visitId: null };
}

// An approved target (the Intelligence Bar's send card: the visit id it said would be closed, or 'none'):
// the closeout runs only for that visit. A different live visit is left open and audited as a refusal that
// the retry sweeps do not reconsider (a person decides). A send with no approved target is unchanged.
// A receipt resend's card names a target for its own run only (`targetBindsRetries: false`): the payment is not
// the resend's. A visit that card did not name is left open under RESEND_CARD_REFUSAL_CODE, which no retry
// sweep reads: each decides that visit as if the resend had not run.
// The carded visit's facts (a record_payment card pins them): the closeout also runs only for that visit AS THE CARD SHOWED IT, compared
// here on the resolved row and again by the completion under the visit lock (approvedVisit). A visit edited, rescheduled, reclassified
// or cancelled since is left open: `approved_visit_changed`, not retried by the sweeps (a person decides; the payment stays recorded).
const visitFactsOf = (svc) => ({
  serviceType: svc.service_type || null, date: dateOnly(svc.scheduled_date), status: svc.status ?? null, updatedAtMs: svc.updated_at ? new Date(svc.updated_at).getTime() : null,
});
function approvedVisitChanged(svc, approved) {
  if (!approved) return false;
  const live = visitFactsOf(svc);
  return ['serviceType', 'date', 'status', 'updatedAtMs'].some((key) => (approved[key] === undefined ? false : (approved[key] ?? null) !== live[key]));
}
async function refuseUnapprovedTarget(run) {
  // Not for a proven resume of THIS invoice's own committed attempt: the completion already ran, so the visit no longer reads as the card
  // showed it (completed, newer edit time) and the post-commit work (invoice back-link, tracker, snapshot) must be allowed to finish. The
  // target-id check below still holds.
  if (run.approvedVisit && !run.resuming && run.svc.id === run.approvedTarget && approvedVisitChanged(run.svc, run.approvedVisit)) {
    logger.warn(`[invoice-issued-closeout] ${run.label} → approved_visit_changed: visit ${run.svc.id} changed since the card; left open`);
    const audited = await auditCloseoutOutcome(run, { closed: false, visitId: run.svc.id, code: 'approved_visit_changed' });
    return { closed: false, reason: 'approved_visit_changed', visitId: run.svc.id, audited };
  }
  if (!run.approvedTarget || run.svc.id === run.approvedTarget) return null;
  const code = run.targetBindsRetries ? 'approved_target_mismatch' : RESEND_CARD_REFUSAL_CODE;
  logger.warn(`[invoice-issued-closeout] ${run.label} → ${code}: approved ${run.approvedTarget}, live visit ${run.svc.id}; left open`);
  const audited = await auditCloseoutOutcome(run, { closed: false, visitId: run.svc.id, code });
  return { closed: false, reason: code, visitId: run.svc.id, approvedTarget: run.approvedTarget, audited };
}

// Phase 2c — GATE_REPORT_AFTER_PAY: a visit this payment holds (the
// resolver's `deferred`; never a payment a record_payment card approved, and
// never on a receipt resend). Where the gate off would close it, the closeout
// records the hold instead (recordReportAfterPayHold) and leaves the visit
// open, audited `visit_scheduled_today`; the retry sweep closes it on this
// payment once its day has passed. It runs after the approved-target refusal,
// so a visit a card did not name is never held. The locked re-read can leave
// the visit open for another reason, with its own code: held on another
// invoice's payment, or this payment undone, charged back or replaced by
// another since the closeout loaded its invoice (pre-push audit rounds 8 and
// 11: that visit stays open, never closed or held on a payment that is gone).
// If it finds the payment no longer holds the visit (a bill added, the visit
// moved or closed, the gate off), the visit closes as with the gate off: the
// completion re-checks the day, the job timer, the hold and the payment under
// its own locks.
async function holdForReport(run) {
  if (!run.deferred) return null;
  const held = await recordReportAfterPayHold(run.conn, { visitId: run.svc.id, invoiceId: run.invoice.id, today: run.today, paidAtMs: run.paidAtMs });
  if (!held) return null;
  const code = held === true ? 'visit_scheduled_today' : held;
  logger.info(`[invoice-issued-closeout] ${run.label} → visit ${run.svc.id} ${held === true ? 'held for its report' : 'left open'} (${code})`);
  const audited = await auditCloseoutOutcome(run, { closed: false, visitId: run.svc.id, code });
  return { closed: false, reason: code, visitId: run.svc.id, audited };
}

// Phase 3 — the canonical completion in its quiet backfill posture: no
// completion SMS, no report, no review ask, no charge; the linked invoice is
// reused, none minted.
//
// The actor is the operator, or nobody: an automated trigger must not be
// written up (job_status_history, tracker audit, activity_log) as the visit's
// technician closing it out (GitHub r2 P2) — the service record takes its
// technician from the visit regardless. techRole here is AUTHORIZATION
// POSTURE, not audit identity (GitHub r7 P2 #4127): the quiet backfill
// closeout must run the same way whichever staff role triggered it (a
// technician reaches this via /api/admin/schedule/:id/prepaid), so it stays
// 'admin' regardless of actorRole — the TRUE staff role is recorded in
// auditCloseoutOutcome (actor_type), never here.
async function runQuietCloseout(run) {
  const { completeScheduledService } = require('./complete-scheduled-service');
  const result = await completeScheduledService({
    serviceId: run.svc.id,
    body: {
      visitOutcome: 'completed',
      backfill: true,
      sendCompletionSms: false,
      requestReview: false,
      invoiceAlreadySent: true,
      idempotencyKey: run.idempotencyKey,
    },
    actor: { techRole: 'admin', technicianId: run.actorTechnicianId || null, technician: null },
    idempotencyKey: run.idempotencyKey,
    issuedInvoiceCloseout: {
      invoiceId: run.invoice.id,
      trigger: run.trigger,
      ...(run.approvedVisit && !run.resuming ? { expectedVisit: run.approvedVisit } : {}),
      // GATE_REPORT_AFTER_PAY: the payment this closeout loaded; the completion refuses a locked invoice row that carries another one.
      ...(run.paidAtMs != null ? { paidAtMs: run.paidAtMs } : {}),
    },
  });
  const outcome = completionOutcome(result);
  const line = `[invoice-issued-closeout] ${run.label} → visit ${run.svc.id} ${outcome.closed ? `completed${run.resuming ? ' (resumed)' : ''}` : `NOT completed (${outcome.status} ${outcome.code || outcome.error || ''})`}`;
  if (outcome.closed) logger.info(line); else logger.warn(line);
  const audited = await auditCloseoutOutcome(run, { closed: outcome.closed, visitId: run.svc.id, resumed: run.resuming, status: outcome.status, code: outcome.code });
  return { closed: outcome.closed, reason: outcome.closed ? null : (outcome.code || `status_${outcome.status}`), visitId: run.svc.id, resumed: run.resuming, audited };
}

// The canonical completion's { status, body } read once, in one shape.
function completionOutcome(result) {
  const body = (result && result.body) || {};
  const status = (result && result.status) || null;
  return { closed: status === 200 && body.success === true, status, code: body.code || null, error: body.error || null };
}

const issuedCloseoutIdempotencyKey = (invoiceId) => `invoice-issued:${invoiceId}`;

// Read-only: the visit closeOutVisitForIssuedInvoice would complete (or finish
// resuming) for this invoice right now, or null — gate off, no linked visit, or
// any refusal. The same resolver and resume probe the closeout runs, writing
// no audit row, for the Intelligence Bar card to disclose the effect before it
// happens. A probe that cannot read throws; the caller treats that as unknown.
// GATE_REPORT_AFTER_PAY: a probe records no hold, so a visit a payment holds,
// or would hold, reads as no close today, which is what a receipt resend's own
// closeout does (`recordHold` false): its card shows what its run does.
// noHold (the record_payment card only, asked before its payment exists): the
// payment that card records carries the card's pin and holds nothing
// (reportAfterPayWouldHold), so the probe names the visit it closes now, as
// with the gate off.
async function issuedCloseoutTarget(invoice, { trigger = 'paid', conn = db, today = etDateString(), noHold = false } = {}) {
  if (!isEnabled('invoiceIssuedClosesVisit')) return null;
  const resolved = await resolveVisitForIssuedInvoice(conn, invoice, { today, trigger, noHold });
  let visit = resolved.svc;
  let resuming = false;
  if (!visit && resolved.reason === 'visit_completed'
    && await resumableIssuedCloseoutAttempt(conn, { serviceId: resolved.visit.id, idempotencyKey: issuedCloseoutIdempotencyKey(invoice.id) })) {
    visit = resolved.visit;
    resuming = true;
  }
  return visit ? { visitId: visit.id, serviceType: visit.service_type || null, date: dateOnly(visit.scheduled_date), updatedAt: visit.updated_at || null, status: visit.status ?? null, resuming } : null;
}

async function loadCloseoutInvoice(run) {
  run.invoice = await run.conn('invoices').where({ id: run.invoiceId }).first();
  if (!run.invoice) return false;
  // GATE_REPORT_AFTER_PAY: the payment this closeout runs for (holdForReport, runQuietCloseout). Null with the gate off.
  run.paidAtMs = run.trigger === 'paid' && reportAfterPayLive() ? paidAtMsOf(run.invoice) : null;
  run.label = `invoice ${run.invoice.invoice_number || run.invoice.id} ${run.trigger}`;
  run.idempotencyKey = issuedCloseoutIdempotencyKey(run.invoice.id);
  return true;
}

// A throw anywhere after the linked visit row is in hand (a probe carries it
// as `linkedVisit`) is audited as that visit's failed outcome — the completion
// may have committed and back-linked before throwing; its attempt stays
// resumable and the next send / payment of this invoice, the resend-receipt
// route, or the settled-statement sweep retries it.
async function auditCloseoutFailure(run, err) {
  const visitId = run.linkedVisitId || (err && err.linkedVisit && err.linkedVisit.id) || null;
  logger.error(`[invoice-issued-closeout] failed for invoice ${run.invoiceId}${visitId ? ` (visit ${visitId})` : ''}: ${err.message}`);
  // `audited` (on EVERY outcome that has a linked visit — refusals, failures
  // and completions alike): the audit row exists. The retry sweeps act on
  // that row, so an outcome that is not closed and not audited has nothing
  // durable recording that a closeout may still be owed; a caller with a
  // redelivery mechanism (the Stripe webhook) must use it. False here too
  // when the failure came before any visit was in hand (pre-push audit P1).
  const audited = visitId
    ? await auditCloseoutOutcome(run, { closed: false, visitId, resumed: run.resuming, code: 'error', error: String(err.message || err).slice(0, 500) })
    : false;
  return { closed: false, reason: 'error', error: err.message, visitId, audited };
}

// Entry point for the send and record-payment paths. Best-effort by
// contract: the invoice was already delivered / the payment already
// recorded, so a refused or failed closeout is logged and reported, never
// thrown back into the send. `trigger` is 'sent' | 'paid'. `actorRole` is
// the AUTHENTICATED staff role behind actorTechnicianId (req.techRole —
// 'admin' | 'technician'), used ONLY for the audit identity — see
// auditCloseoutOutcome and runQuietCloseout. Bounded phases share one
// `run` context (GitHub r11 P2 #4127): void refusal → target resolution →
// the approved-target refusal → (GATE_REPORT_AFTER_PAY) the hold → the quiet
// canonical completion. `recordHold` (GATE_REPORT_AFTER_PAY): false from a
// receipt resend, which retries a payment's close and is not that payment's
// closeout. It records no hold, so a visit the payment would hold stays open
// for its day with none recorded, and the resend card's preview, which reads
// the same resolver through issuedCloseoutTarget, shows what the run does
// (pre-push audit round 11). `targetBindsRetries`: false from that resend's
// card, whose `approvedTarget` limits its own run only (refuseUnapprovedTarget).
async function closeOutVisitForIssuedInvoice({ invoiceId, trigger, actorTechnicianId = null, actorRole = null, conn = db, today = etDateString(), approvedTarget = null, approvedVisit = null, recordHold = true, targetBindsRetries } = {}) {
  if (!isEnabled('invoiceIssuedClosesVisit')) return { closed: false, reason: 'gate_off' };
  if (!invoiceId || !['sent', 'paid'].includes(trigger)) return { closed: false, reason: 'bad_input' };
  const run = { invoiceId, trigger, actorTechnicianId, actorRole, conn, today, approvedTarget: approvedTarget || null, approvedVisit: approvedVisit || null, recordHold: recordHold !== false, targetBindsRetries: targetBindsRetries !== false, invoice: null, paidAtMs: null, linkedVisitId: null, svc: null, resuming: false, deferred: false, label: null, idempotencyKey: null };
  try {
    if (!(await loadCloseoutInvoice(run))) return { closed: false, reason: 'no_invoice' };
    const refused = (await refuseVoidedInvoice(run)) || (await resolveCloseoutTarget(run)) || (await refuseUnapprovedTarget(run)) || (await holdForReport(run));
    return refused || await runQuietCloseout(run);
  } catch (err) {
    return auditCloseoutFailure(run, err);
  }
}

module.exports = {
  issuedCloseoutOwnsRecord,
  closeOutVisitsForStatement,
  retrySettledStatementCloseouts,
  retryIssuedInvoiceCloseouts,
  pinDecisionFor,
  visitJobTimerRunning,
  OPEN_VISIT_STATUSES,
  ARRIVED_VISIT_STATUSES,
  EN_ROUTE_VISIT_STATUS,
  isLiveVisitStatus,
  isArrivedVisitStatus,
  isEnRouteVisitStatus,
  isDirectTapToPayInvoice,
  tapToPayProofForInvoice,
  invoicePaidByTapToPay,
  issuedCloseoutVisitRefusal,
  reportAfterPayHold,
  heldOnOtherInvoice,
  recordReportAfterPayHold,
  paymentReversed,
  linkReportAfterPayHold,
  reportAfterPayHeldVisitIds,
  REPORT_AFTER_PAY_HOLD_ACTION,
  REPORT_AFTER_PAY_SKIP_FINDINGS_TYPES,
  REPORT_AFTER_PAY_SKIP_SERVICE_KEYS,
  isReportAfterPayHoldSkippedService,
  approvedVisitChanged,
  invoiceIssuedDay,
  issuedDayForInvoice,
  resolveVisitForIssuedInvoice,
  resumableIssuedCloseoutAttempt,
  closeOutVisitForIssuedInvoice,
  issuedCloseoutTarget,
  recordApprovedCloseoutTarget,
  recordApprovedPaidCloseoutTarget,
  recordApprovedCloseoutDelivery,
  recordApprovedCloseoutRetired,
  pinNoLongerHeld,
  CLOSEOUT_PIN_STALE_MS,
};
