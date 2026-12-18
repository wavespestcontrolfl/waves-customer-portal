const crypto = require("crypto");
const db = require("../models/db");
const logger = require("./logger");
const {
  etParts,
  parseETDateTime,
  addETDays,
  etDateString,
} = require("../utils/datetime-et");
const { shortenOrPassthrough, existingShortUrlFor, allShortUrlsFor } = require("./short-url");

// How long a composer's pre-provider claim ('sending' + claimed_at) counts
// as live: the ask gates block every canonical one-off path for this long,
// and claimInlineForSend reconciles (never blindly reclaims) a claim older
// than this. Comfortably past any provider HTTP timeout.
const INLINE_CLAIM_STALE_MS = 10 * 60 * 1000;
const { sendCustomerMessage } = require("./messaging/send-customer-message");
const { renderSmsTemplate } = require("./sms-template-renderer");
const { firstNameFrom, isServiceContactRole } = require("./customer-contact");

// The trust a review text's leg carries (codex #6363 r33 P2): the resolved
// slot-1 contact's leg is 'service_contact_authorized', so sendCustomerMessage's
// contact-choices boundary re-check (contactPhoneDeclinesText) holds a
// contact who turned texts off — or whom the holder removed — between the
// recipient's resolution and the provider handoff; the holder's own leg keeps
// 'phone_matches_customer'.
function reviewSmsTrust(contact) {
  return isServiceContactRole(contact?.role) ? "service_contact_authorized" : "phone_matches_customer";
}

function isFixedDay0CadenceStep(techVoice, sequenceStep) {
  return techVoice && !(Number(sequenceStep) > 0) && !require("../config/feature-gates").reviewAskDay0CommsLive?.();
}

function heldTouchSkipReason(heldTouch) {
  return heldTouch?.kind === "friction" ? "ask_held_friction" : "ask_held_repeat";
}

async function precheckCommsFriction({ actualChannel, noLinkSend, customer, sequenceId, sequenceStep, voiceVisit, scheduledServiceId, serviceType, voiceTechName, techName, serviceDate }) {
  if (actualChannel !== "sms" || noLinkSend || sequenceId == null || !customer?.id) return false;
  const Drafter = require("./review-ask-drafter");
  if (typeof Drafter.holdIfRecentFriction !== "function") return false;
  return Drafter.holdIfRecentFriction({
    customer,
    sequenceId,
    sequenceStep,
    serviceRecordId: voiceVisit?.serviceRecordId || null,
    scheduledServiceId,
    serviceType: voiceVisit?.serviceType || serviceType,
    serviceDate: voiceVisit?.serviceDate || serviceDate,
    techName: voiceVisit ? voiceTechName : techName,
    channel: "sms",
  });
}
const TWILIO_NUMBERS = require("../config/twilio-numbers");
const {
  reserveForRequest,
  releaseUnsent: releaseUnsentReservation,
  promote: promoteReviewSmsReservation,
  countStaleUnresolved: countStaleUnresolvedReservations,
  releasePending: releasePendingReservations,
} = require("./messaging/review-ask-reservation");

// An explicit 'uncertain' deliveryOutcome (the provider handoff crossed the
// SDK boundary with no definitive accept/reject) is never safe to release
// for an automatic retry — the customer may already hold the text. Checked
// as its own predicate, NOT via sms-auto-send's isAmbiguousProviderOutcome:
// that helper's legacy fallback treats a bare retryable/deferred result (no
// deliveryOutcome at all) as ambiguous too, which would flip this file's own
// pre-tri-state convention — retryable here has always meant "requeue for
// cron retry", not "hold for reconciliation" — into a silent regression. A
// missing/undefined deliveryOutcome must keep exactly its old
// retryable-or-deferred handling (codex #4338 P1).
function isExplicitlyUncertainOutcome(result) {
  return !!result && result.deliveryOutcome === "uncertain";
}

// Neutral technician labels for customer copy when no name resolves — never a
// person's name (Field Team Program: the visiting tech is whoever the row says).
// The SMS form is 9 characters so every {tech}-bearing template stays inside
// one GSM-7 segment at its documented worst case (12-char first name + the
// 43-char shortened link); email has no segment budget.
const TECH_FALLBACK = "Your technician";
const TECH_FALLBACK_SMS = "Your tech";
// Legacy (non-cadence) post-service ask: a separate text this long after
// completion when the operator picks no timing.
const LEGACY_REVIEW_DELAY_MINUTES = 120;
// The Automatic Day-0 ask is due this many minutes after enrollment (the
// report text, or the payment that lifts the unpaid-invoice hold), for every
// service line.
const REVIEW_AFTER_REPORT_DELAY_MINUTES = 10;

/**
 * When is the Automatic Day-0 ask due, given what is known about the report
 * text? `anchor` = { status, at }:
 *   sent  the completion text went out at `at` (default now)   -> max(now, at) + 10 min
 *   paid  enrolled at payment; that text went out long before  -> now + 10 min
 * Anything else (no anchor) returns null: the caller keeps the smart send
 * window, so an ask never rides ahead of a report text nobody can confirm.
 */
function afterReportDueAt(anchor, nowMs = Date.now()) {
  const delayMs = REVIEW_AFTER_REPORT_DELAY_MINUTES * 60000;
  if (anchor?.status === "paid") return new Date(nowMs + delayMs);
  if (anchor?.status !== "sent") return null;
  const atMs = new Date(anchor.at || nowMs).getTime();
  return new Date(Math.max(nowMs, Number.isFinite(atMs) ? atMs : nowMs) + delayMs);
}
// The report-text anchor read from a service record's structured_notes: only a
// completion text that went out as a TEXT (SMS/MMS) at completion. A text the
// send window held for the morning (completionSmsDeferredTo, whatever became of
// its replay), one routed to the customer App (sentSmsChannel 'push',
// GATE_CUSTOMER_APP_NOTIFICATIONS), and a failed, blocked, skipped or missing
// text give null: the smart window, exactly as with the gate off. A missing
// channel is the pre-App shape (always SMS/MMS).
function reportTextAnchorFromNotes(notes, { atPayment = false } = {}) {
  const n = notes && typeof notes === "object" ? notes : {};
  if (n.completionSmsStatus !== "sent" || n.completionSmsDeferredTo) return null;
  if (n.sentSmsChannel && n.sentSmsChannel !== "sms" && n.sentSmsChannel !== "mms") return null;
  if (atPayment) return { status: "paid", at: new Date().toISOString() };
  return { status: "sent", at: n.sentSmsAt || new Date().toISOString() };
}
// structured_notes as an object (a string column value is parsed; bad JSON
// reads as empty).
function structuredNotesObject(raw) {
  if (typeof raw !== "string") return raw || {};
  try { return JSON.parse(raw); } catch { return {}; }
}

// GATE_REVIEW_ASK_RESULTS_VISIT (owner 2026-11-20, Tech Rewards Plan D6 R2): lawn and
// tree & shrub results are not visible after the first visit, so an early ask wastes the
// customer's one ask. A recurring lawn customer is first asked on the 3rd completed lawn
// visit, a recurring tree & shrub customer on the 2nd. Keys are toQualifyingKeys lines.
const RESULTS_VISIT_MIN = { lawn_care: 3, tree_shrub: 2 };
function reviewAskResultsVisitOn() {
  const gates = require("../config/feature-gates");
  return typeof gates.reviewAskResultsVisitLive === "function" && gates.reviewAskResultsVisitLive();
}
/**
 * Pure rule: the skip reason for a recurring visit, or null to ask. A null or unknown
 * count asks (a skip is the new behavior, so an unread count fails toward today's).
 */
function resultsVisitSkip({ serviceLine, completedCount, gateOn = reviewAskResultsVisitOn() } = {}) {
  if (!gateOn) return null;
  const min = RESULTS_VISIT_MIN[serviceLine];
  if (!min || !Number.isFinite(completedCount)) return null;
  return completedCount < min ? "results_not_yet" : null;
}
// Visit outcomes that mean no treatment was performed (the completion service's own list).
const RESULTS_VISIT_UNPERFORMED = new Set(["inspection_only", "customer_declined", "incomplete"]);
// ALL qualifying service keys of one visit row, by catalog identity (service_type plus the joined
// catalog key and name). A combined row names several; a commercial row names none.
function resultsVisitKeys(row) {
  const { qualifyingKeysForRow, toQualifyingKeys } = require("./waveguard-existing-services");
  const { isCommercialServiceRow } = require("./self-booking-plan-sync");
  if (isCommercialServiceRow(row)) return [];
  const combo = require("./visit-prep-combo-types");
  // An explicit combined label ("Lawn Care + Pest Control") keeps every line it names even when
  // the catalog names one.
  let keys = combo.isComboServiceType(row.service_type)
    ? [...new Set([...qualifyingKeysForRow(row), ...toQualifyingKeys(row.service_type)])]
    : qualifyingKeysForRow(row);
  // A standalone pest segment in the service_type or the catalog name is a pest service whatever
  // the catalog link says ("Pest Control + Lawn Care + Rodent Control" on a lawn catalog row).
  const labels = [row.service_type, row.service_name];
  const standalonePest = labels.some(combo.hasStandalonePestSegment);
  if (standalonePest && !keys.includes("pest_control")) keys = [...keys, "pest_control"];
  // Pest drops only on a positive plant-pest match: a label says pest and every pest word sits in
  // a plant-line segment ("Tree & Shrub Pest Control" = ONE plant treatment). Fail toward asking.
  const plantPestOnly = !standalonePest && labels.some((l) => /pest/i.test(String(l || "")));
  return plantPestOnly && keys.some((k) => RESULTS_VISIT_MIN[k]) ? keys.filter((k) => k !== "pest_control") : keys;
}
// Whether the visit's treatment was performed: no linked record, or any record not marked
// incomplete, declined or inspection only.
function resultsVisitPerformed(notesList) {
  return !notesList.length || notesList.some((n) => !RESULTS_VISIT_UNPERFORMED.has(n.visitOutcome));
}
// Completed performed visits per threshold line that come BEFORE cur: an earlier day, or the
// same day and earlier in compareSameDayVisits order (an indeterminate order counts nothing).
function resultsVisitPriorCounts(rows, cur, keys) {
  const curDay = etDayWindow(cur.scheduled_date, 0).anchorStr;
  const counts = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const r of rows) {
    const day = etDayWindow(r.scheduled_date, 0).anchorStr;
    if (day > curDay || (day === curDay && compareSameDayVisits(r, cur) >= 0)) continue;
    for (const k of resultsVisitKeys(r)) if (k in counts) counts[k] += 1;
  }
  return counts;
}
// service_records.structured_notes lists by visit id. Throws on a failed read.
async function resultsVisitNotesByVisit(visitIds) {
  const byVisit = new Map();
  if (!visitIds.length) return byVisit;
  const recs = await db("service_records").whereIn("scheduled_service_id", visitIds).select("scheduled_service_id", "structured_notes");
  for (const r of recs) {
    const list = byVisit.get(r.scheduled_service_id) || [];
    list.push(structuredNotesObject(r.structured_notes));
    byVisit.set(r.scheduled_service_id, list);
  }
  return byVisit;
}
// The visits closed together with this one (a combined completion packet), this visit included.
async function resultsVisitMemberIds(visitId) {
  const own = await db("visit_completion_packet_items").where({ scheduled_service_id: visitId }).first("packet_id");
  if (!own?.packet_id) return [visitId];
  const items = await db("visit_completion_packet_items").where({ packet_id: own.packet_id }).select("scheduled_service_id");
  return [...new Set([visitId, ...items.map((i) => i.scheduled_service_id).filter(Boolean)])];
}
// One member's verdict: true = skip it, false = it asks. A member that is not recurring, names
// no qualifying key, or has any key without a threshold asks; otherwise every key is a
// threshold line and the member skips only while each is below its count.
async function resultsVisitMemberSkips(customerId, cur, ownNotes) {
  const keys = resultsVisitKeys(cur);
  if (cur.is_recurring !== true || !cur.scheduled_date || !keys.length || keys.some((k) => !RESULTS_VISIT_MIN[k])) return false;
  const rows = await db("scheduled_services as s").leftJoin("services as sv", "s.service_id", "sv.id")
    .where({ "s.customer_id": customerId, "s.status": "completed", "s.is_recurring": true })
    .where("s.id", "!=", cur.id)
    .whereRaw("s.is_callback IS DISTINCT FROM true")
    .where("s.scheduled_date", "<=", etDayWindow(cur.scheduled_date, 0).anchorStr)
    .select("s.id", "s.service_type", "s.scheduled_date", "s.window_start", "s.created_at", "sv.service_key", "sv.name as service_name");
  const notes = await resultsVisitNotesByVisit(rows.map((r) => r.id));
  const performed = rows.filter((r) => resultsVisitPerformed(notes.get(r.id) || []));
  const prior = resultsVisitPriorCounts(performed, cur, keys);
  const self = cur.is_callback !== true && resultsVisitPerformed(ownNotes) ? 1 : 0;
  return keys.every((k) => resultsVisitSkip({ serviceLine: k, completedCount: prior[k] + self, gateOn: true }));
}
/**
 * THE verdict: the skip reason for a sendable plan, or null to ask. Every member of a combined
 * completion is judged and the ask stays when ANY member asks or any member record carries a
 * "customer asked for the link". Throws on any read failure; resultsVisitSkipFor catches it,
 * logs and asks.
 */
async function resultsVisitVerdict({ customerId, serviceRecordId = null, scheduledServiceId = null }) {
  let visitId = scheduledServiceId;
  if (!visitId && serviceRecordId) {
    const sr = await db("service_records").where({ id: serviceRecordId }).first("scheduled_service_id");
    visitId = sr?.scheduled_service_id || null;
  }
  if (!visitId) return null;
  const ids = await resultsVisitMemberIds(visitId);
  const notes = await resultsVisitNotesByVisit(ids);
  if ([...notes.values()].flat().some((n) => n.customerRequestedReview && typeof n.customerRequestedReview === "object")) return null;
  const members = await db("scheduled_services as s").leftJoin("services as sv", "s.service_id", "sv.id").whereIn("s.id", ids)
    .select("s.id", "s.service_type", "s.scheduled_date", "s.window_start", "s.created_at", "s.is_recurring", "s.is_callback", "sv.service_key", "sv.name as service_name");
  // A member that vanished between the two reads was never judged: throw to the log-and-ask fallback.
  if (members.length !== new Set(ids.map(String)).size) throw new Error(`packet members changed (${members.length} of ${ids.length})`);
  for (const m of members) {
    if (!(await resultsVisitMemberSkips(customerId, m, notes.get(m.id) || []))) return null;
  }
  return "results_not_yet";
}
// The one entry every path calls once it holds a sendable plan: the legacy ask, the cadence
// plan (every plan the resolver returns, and its first-send re-resolve) and the completion-text
// link. Gate off, or an explicit customerRequested choice, asks. A failed read logs and asks.
async function resultsVisitSkipFor(ctx) {
  if (!reviewAskResultsVisitOn() || ctx.customerRequested) return null;
  try {
    return await resultsVisitVerdict(ctx);
  } catch (err) {
    logger.warn(`[review] results-visit check failed (customerId=${ctx.customerId}): ${err.message}`);
    return null;
  }
}

// First name from the technician row when an ask carries technician_id but no
// tech_name (override callers, legacy rows). Null when unknown.
async function technicianFirstName(technicianId) {
  if (!technicianId) return null;
  try {
    const row = await db("technicians").where({ id: technicianId }).first("name");
    return firstNameFrom(row?.name) || null;
  } catch (err) {
    logger.warn(`[review-request] technician name lookup failed: ${err.message}`);
    return null;
  }
}
const { publicPortalUrl } = require("../utils/portal-url");
const OUTREACH = require("./review-outreach-templates");
const ASK_TOUCH_SQL = OUTREACH.ASK_TOUCH_SQL;
const ASK_HISTORY = require("./review-ask-history");
const { ASK_SPACING_MS, deliveredAskRows, lastDeliveredAskAt } = ASK_HISTORY;
const REVIEW_RETRY_PERSISTENCE_FAILED = "review_retry_persistence_failed";
// codex #4331 P1 (structural pass, finding 1): a reservation-write failure
// on the FRESH-CREATE immediate-send path (sendSMS's freshCreate flag) has
// no valid scheduled_for to fall back to — the row was created with
// scheduled_for=null (shouldSendImmediately in _createGated), so restoring
// it there leaves a pending row processScheduled can never select AND the
// Intelligence Bar's 30-day preflight blocks a fresh retry for this
// customer. Thrown instead of returned so it reaches _createGated's
// existing persistence-failure cleanup (which deletes/parks the row this
// very call created), the same contract REVIEW_RETRY_PERSISTENCE_FAILED
// already has.
const REVIEW_RESERVATION_PERSISTENCE_FAILED = "review_reservation_persistence_failed";
const CAP_TOUCH_SQL = OUTREACH.CAP_TOUCH_SQL;
// Trapping-family catalog keys (owner ruling 2026-08-06: "rodent/wildlife
// should be deemed multiple visits") — multi-treatment REVIEW-CADENCE
// semantics only. Deliberately NOT merged into TWO_TREATMENT_PACKAGE_KEYS:
// its other consumers (admin-dispatch follow-up alert, typed follow-up
// obligations) encode exactly-two-visit package semantics that open-ended
// trapping programs do not share. Keys mirror the prod services catalog —
// every rodent trapping row plus rodent_exclusion, whose catalog name is
// "Rodent Exclusion & Trapping Service" (7-day return visit standard).
// Generic return-check SKUs: the included trap check and its paid sibling
// (rodent_trap_check_additional, $95 visit 3+ — owner ruling 2026-09-26).
// Both are follow-ups by catalog definition, never a program's opener.
const GENERIC_TRAP_CHECK_KEYS = new Set(["rodent_trapping_followup", "rodent_trap_check_additional"]);
const RODENT_TRAPPING_SERIES_KEYS = new Set([
  "rodent_trapping",
  ...GENERIC_TRAP_CHECK_KEYS,
  "rodent_trapping_exclusion",
  "rodent_trapping_exclusion_sanitation",
  "rodent_trapping_sanitation",
  "rodent_exclusion",
]);
const TRAPPING_MULTI_TREATMENT_KEYS = new Set([...RODENT_TRAPPING_SERIES_KEYS, "wildlife_trapping"]);
// Rodent BASE bookings (everything but the generic return-check SKU): an
// unlinked future booking under one of these is a NEW program's opener at
// booking level, before any report exists to declare it (codex #3243 r18
// P2). Wildlife is excluded — its checks share the base key.
const BASE_OPENER_KEYS = new Set([...RODENT_TRAPPING_SERIES_KEYS].filter((k) => !GENERIC_TRAP_CHECK_KEYS.has(k)));
// ...but plain rodent_trapping ALSO covers trap-check visits (the schema
// makes the tech's trap_visit_type authoritative — codex #3243 r23 P2), so
// booking-level opener inference is conclusive only for the combo packages
// (sold as initial programs) and undeclarable exclusion.
const BOOKING_OPENER_KEYS = new Set([...BASE_OPENER_KEYS].filter((k) => k !== "rodent_trapping"));
// Types whose reports genuinely CANNOT declare a position (no
// trap_visit_type on the schema): only these bound completed history as
// booking-level openers — a report-less base rodent row may simply be a
// follow-up whose report doesn't exist yet (codex #3243 r20 P1).
const UNDECLARABLE_OPENER_KEYS = new Set(["rodent_exclusion"]);
// Series position crosses keys only within ONE service line (codex #3243 r2
// P2): a wildlife job must not read as a rodent program's prior/next visit.
// Wildlife has a single catalog row, so it matches only itself; the rodent
// SKUs cross-match because the return check has its own row.
function trappingSeriesKeysFor(serviceKey) {
  return serviceKey === "wildlife_trapping" ? ["wildlife_trapping"] : [...RODENT_TRAPPING_SERIES_KEYS];
}
// Position-window policy (codex #3243 r15 P2): plain exclusion carries no
// trap_visit_type to declare a series boundary, and its return visit runs
// ~7 days — so its tight 2x-interval window IS the boundary signal, and a
// new exclusion program a few weeks later never inherits the old one's
// position. Check-based programs stretch across weeks and keep the 30-day
// floor (r2).
function trappingWindowDaysFor(serviceKey, intervalDays) {
  if (serviceKey === "rodent_exclusion") return Math.min(60, intervalDays * 2);
  return Math.min(60, Math.max(30, intervalDays * 2));
}
// Premise identity helpers live in the canonical stamped-address module
// (codex #3243 r21 P1 — one implementation shared with GPS/tracking).
const { premiseStampConflicts, inheritReferenceUnit } = require("./stamped-address");
// Premise predicate for trapping history (codex #3243 r2+r3+r5 P2): a linked
// NON-primary property (rental, second home) is strict; the primary premise
// spans BOTH legacy NULL rows and rows carrying the backfilled primary
// property id — call-booked visits stamp the primary row's id while older
// rows for the same address carry NULL (same equivalence the re-service
// premise classifier documents in call-recording-processor). BUT NULL also
// means an UNMATCHED caller-stated address, distinguished only by the
// stamped service_address_* fields — so when BOTH rows carry stamps and
// they differ, they are different premises regardless of the NULL fallback.
// Takes the enrolling visit ROW, returns a predicate over candidate rows
// ({property_id, service_address_line1, service_address_zip}), applied
// JS-side. Fail-open to customer-wide matching — scoping is a refinement,
// not a guarantee.
async function trappingPremiseMatcher(customerId, visit) {
  // FAIL CLOSED (codex #3243 r7 P2): a lookup error here must propagate —
  // resolveSequencePlanForEnrollment's retry/plan_resolution_failed path
  // suppresses the uncertain enrollment, and the exemption walk's own catch
  // degrades to NO exemption (fewer sends). A customer-wide fallback would
  // instead let another property's visit rewrite this one's cadence.
  if (visit.property_id) {
    const prop = await db("customer_properties")
      .where({ id: visit.property_id })
      .select("id", "is_primary", "address_line1", "address_line2", "city", "zip")
      .first();
    if (prop && !prop.is_primary) {
      // Accept the property id OR a canonically equal stamp (codex #3243
      // r8 P2): a rental's earlier visits can PREDATE its property row —
      // property recording is feature-gated while address stamping is not —
      // so the opener carries only NULL + the stamped address. Positive
      // street match against the property's own address is required; an
      // unstamped legacy row is the primary premise, never the rental.
      const { streetKey } = require("./customer-properties");
      const propStamp = {
        service_address_line1: prop.address_line1,
        service_address_line2: prop.address_line2,
        service_address_city: prop.city,
        service_address_zip: prop.zip,
      };
      const propStreet = streetKey(prop.address_line1);
      return (row) => {
        if (row.property_id === visit.property_id) return true;
        if (row.property_id != null || !propStreet) return false;
        const rowN = inheritReferenceUnit(row, propStamp);
        return streetKey(rowN?.service_address_line1) === propStreet
          && !premiseStampConflicts(rowN, propStamp);
      };
    }
  }
  // Primary-or-NULL visit. NULL is ambiguous — legacy primary OR an
  // unmatched caller-stated address (codex #3243 r6 P2; the linkage
  // migration adds the stamp columns WITHOUT backfilling legacy rows) —
  // so a lone stamp is judged against the customer's on-file primary
  // address before the NULL fallback applies.
  const cust = await db("customers").where({ id: customerId }).select("address_line1", "address_line2", "city", "zip").first();
  const primaryStamp = {
    service_address_line1: cust?.address_line1,
    service_address_line2: cust?.address_line2,
    service_address_city: cust?.city,
    service_address_zip: cust?.zip,
  };
  const primary = await db("customer_properties").where({ customer_id: customerId, is_primary: true }).select("id").first();
  const primaryId = primary?.id || null;
  // Missing stamped units inherit the primary's unit before any conflict
  // decision (codex #3243 r12 P2) — phone extractions often omit line 2.
  const { streetKey: streetKeyFn } = require("./customer-properties");
  const visitN = inheritReferenceUnit(visit, primaryStamp);
  // The relaxed-requirements migration allows customers with NO primary
  // street at all (codex #3243 r14 P2) — with no street identity to judge
  // against, a stamped visit is an UNMATCHED premise, never mergeable with
  // unstamped legacy rows.
  const primaryHasStreet = !!streetKeyFn(primaryStamp.service_address_line1);
  if (premiseStampConflicts(visitN, primaryStamp)
    || (!primaryHasStreet && !!streetKeyFn(visitN?.service_address_line1))) {
    // The visit is a stamped UNMATCHED premise (a rental the property
    // table doesn't know): only rows stamped with the SAME address are
    // the same series — unstamped legacy rows are the primary, not it.
    return (row) => {
      if (!streetKeyFn(row?.service_address_line1)) return false;
      // A stamp that reads as the PRIMARY premise — matches the on-file
      // address with no unit evidence of its own — is the primary, not
      // this unmatched premise (r10 preserved: a sub-unit never merges
      // with the whole-street primary). Classified AGAINST THE PRIMARY
      // FIRST with the primary's unit inherited (codex #3243 r17 P2): a
      // unit-omitting phone stamp of an "Apt 3" primary must read as the
      // primary, not inherit the visit's "Apt 4" and join the rental.
      const { unitKey, streetEmbeddedUnitKey } = require("./customer-properties");
      const rowUnit = unitKey(row.service_address_line2) || streetEmbeddedUnitKey(row.service_address_line1);
      if (primaryHasStreet && !rowUnit
        && !premiseStampConflicts(inheritReferenceUnit(row, primaryStamp), primaryStamp)) {
        return false;
      }
      // Between two stamps of the SAME unmatched premise, an omitted unit
      // inherits (codex #3243 r15 P2 — phone extractions often skip it).
      const rowN = inheritReferenceUnit(row, visitN);
      return !premiseStampConflicts(rowN, visitN);
    };
  }
  // The visit IS the primary premise: legacy NULL rows and rows carrying
  // the backfilled primary id match; a row stamped with a DIFFERENT
  // address than the primary does not, whatever its property_id — and with
  // NO primary street identity on file, a stamped row is uncertain and
  // never merges into the unstamped premise.
  return (row) => {
    const rowN = inheritReferenceUnit(row, primaryStamp);
    if (!primaryHasStreet && streetKeyFn(rowN?.service_address_line1)) return false;
    return !premiseStampConflicts(rowN, primaryStamp)
      && !premiseStampConflicts(rowN, visitN)
      && (row.property_id == null
        || row.property_id === visit.property_id
        || (primaryId != null && row.property_id === primaryId));
  };
}
// Order two visits sharing a scheduled_date (codex #3243 r5 P2: trap setup
// and same-day capture/removal). window_start is a time-of-day string and
// compares lexically; created_at breaks ties. 0 = indeterminate.
function compareSameDayVisits(a, b) {
  if (a?.window_start && b?.window_start) {
    const x = String(a.window_start);
    const y = String(b.window_start);
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a?.created_at && b?.created_at) {
    const x = new Date(a.created_at).getTime();
    const y = new Date(b.created_at).getTime();
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
const { toE164 } = require("../utils/phone");
const { runExclusive, wasLockSkipped } = require("../utils/cron-lock");
const ClickGuard = require("./review-click-guard");

// GBP review links per location — derived from the canonical office map
// (config/locations.js) so a GBP link change lands everywhere at once instead
// of drifting across the three copies this module/satisfaction.js used to hold.
const { WAVES_LOCATIONS } = require("../config/locations");
const REVIEW_LINKS = Object.fromEntries(
  WAVES_LOCATIONS.filter((l) => l.googleReviewUrl).map((l) => [l.id, l.googleReviewUrl]),
);

// Review routing goes through the ONE resolver in config/locations.js
// (city → zip → nearest office → the id stored on the ask). This module used to
// keep its own city table, routes/satisfaction.js kept a second one, and
// routes/review-gate.js resolved by geography alone — three answers for the same
// question, which is how a Palmetto customer could be sent to the Parrish
// profile by the tokenized link and the Bradenton profile by the follow-up text.
const { resolveReviewLocationId } = require("../config/locations");

function resolveLocation(customer) {
  // nearest_location_id rides along as the resolver's LAST-RESORT stored id:
  // it only applies when city, ZIP, and coordinates all miss (the
  // tracking-number-lead case — an area-label "city" with the true office
  // stored on the row). It must never outrank the address signals; as pure
  // straight-line geography it is exactly what mis-routed downtown Sarasota.
  return resolveReviewLocationId(customer || {}, {
    storedLocationId: (customer && customer.nearest_location_id) || null,
  });
}

function generateToken() {
  return crypto.randomBytes(32).toString("hex");
}

// Shape of every live review_requests.token: 64-hex from generateToken, plus
// the legacy 32-char url-safe rows. Public routers gate on this BEFORE any DB
// read so malformed probes get the same generic 404 as unknown tokens.
const REVIEW_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;


// pg DATE columns deserialize as 'YYYY-MM-DD' strings or UTC-midnight Dates;
// new Date(...) + etDateString would shift them to the PREVIOUS Eastern day
// (the documented timestamptz trap — AGENTS.md; codex #3235 r12 P1). The
// drafter's etCalendarDayOf is the single source for reading them literally.
function etDayWindow(value, backDays) {
  const { etCalendarDayOf } = require("../utils/datetime-et");
  const day = etCalendarDayOf(value || new Date());
  const floorMs = Date.parse(`${day}T00:00:00Z`) - backDays * 86400000;
  return { anchorStr: day, floorStr: new Date(floorMs).toISOString().slice(0, 10) };
}

// Rolling window for the 3-delivered-asks cap (owner policy 2026-07-30:
// a never-engaging customer may get a fresh cadence at most every ~6 months).
const ASK_CAP_WINDOW_DAYS = 180;

// Canonical opening paragraph for the cadence email — the template's
// {{intro_paragraph}} default when no personalized draft verified. Keep in
// lockstep with the seed copy in
// migrations/20260806000001_review_email_intro_paragraph.js.
// Same span as the review cooldown ("received a review request in the last
// 30 days"): an inline row texted inside it is the one an Email-only Quick
// Link would otherwise be refused for.
const INLINE_EMAIL_RETRY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// One retry for a bookkeeping write that IS a send-once guard or the
// delivery record: a lost stamp leaves a delivered ask invisible to the
// gates or the analytics for good. Returns whether a write landed; the
// second failure is an error, never a shrug.
// A 4xx from SendGrid is a DEFINITE rejection — not accepted, safe to retry
// after a fix — where a 5xx / network failure MAY have been accepted (r16 P2).
// The semantics live with the transport (sendgrid-mail.js).
const isDefiniteProviderRejection = (err) => require("./sendgrid-mail").isDefiniteRejection(err);

// What an email_messages status proves about the ASK, which is not the same
// question the library's dedupe set answers (Codex #4311 r41 P1).
// Delivered, or acted on by the recipient — the ask reached them.
const EMAIL_DELIVERY_EVIDENCE = new Set([
  "sent", "delivered", "opened", "clicked", "unsubscribed", "spam_report", "spamreport", "complained",
]);
// Terminal non-delivery: the provider refused or the mailbox rejected it, so
// the customer never received the ask and nothing may be marked sent.
const EMAIL_NON_DELIVERY_EVIDENCE = new Set(["blocked", "dropped", "bounced", "bounce"]);

// Where the stranded-send sweep stopped last run, so successive runs rotate
// through the whole backlog instead of re-reading the same unresolvable head.
let strandedSweepCursor = null;

// Inline rows past the point where another solicitation would be a second
// ask: the customer already answered (or the row was stopped). `opened`
// stays eligible for the owed email leg (r16 P2); these do not (r17 P2).
const INLINE_RETRY_TERMINAL_STATUSES = ["completed", "stopped", "suppressed", "failed", "rated"];
// A NON-PROMOTER draft score (/rate/:token/score stores score + category with
// no submitted_at) is a response too — the cadence stops on it
// (_runSequenceStep "responded"), so the owed email leg must not follow
// it either (GH Codex #3856 r19 P2).
function notNonPromoterDraft(q) {
  return q.whereNull("score").orWhere({ category: "promoter" });
}

async function stampWithRetry(makeQuery, label) {
  try {
    await makeQuery();
    return true;
  } catch (firstErr) {
    logger.warn(`[review] ${label} failed, retrying once: ${firstErr.message}`);
    try {
      await makeQuery();
      return true;
    } catch (err) {
      logger.error(`[review] ${label} LOST after retry: ${err.message}`);
      return false;
    }
  }
}

const GENERIC_EMAIL_INTRO = OUTREACH.GENERIC_EMAIL_INTRO;

/**
 * Build the (shortened) review link for an ask. Behind GATE_REVIEW_DIRECT_LINK
 * the link is the tracked server redirect that stamps the open/click on the
 * review_requests row and 302s STRAIGHT to the location's Google review form —
 * the 1-10 rate page produced zero Google click-throughs in four months, so
 * the gate removes that friction. Gate off = the tokenized /rate/<token> page,
 * exactly the pre-rollout behavior.
 */
function unshortenedReviewUrl(token) {
  const { isEnabled } = require("../config/feature-gates");
  const domain = publicPortalUrl();
  return isEnabled("reviewDirectLink")
    ? `${domain}/api/rate/${token}/go`
    : `${domain}/rate/${token}`;
}

async function buildReviewUrl(request, customerId) {
  // One deterministic URL per request row — reuse the earliest minted code
  // so every insert of the SAME reused row carries the SAME short link. The
  // /sms claim gate matches the body against existingShortUrlFor (the
  // earliest code); a second insert minting a fresh code would slip past
  // that linkInBody check and send unclaimed and unmarked. Lookup failure
  // falls through to a fresh mint (never block building the link).
  try {
    const existing = await existingShortUrlFor({
      kind: "review",
      entityType: "review_requests",
      entityId: request.id,
    });
    if (existing) return existing;
  } catch {
    /* fall through to mint */
  }
  const longUrl = unshortenedReviewUrl(request.token);
  return shortenOrPassthrough(longUrl, {
    kind: "review",
    entityType: "review_requests",
    entityId: request.id,
    customerId,
  });
}

/**
 * ET-wall-clock weekday shift: a send scheduled for Sat/Sun moves to Monday
 * 10:00 AM ET (±15 min jitter). Weekday sends pass through untouched.
 */
function shiftToWeekdayMorning(date) {
  let p = etParts(date);
  if (p.dayOfWeek !== 0 && p.dayOfWeek !== 6) return date;
  let shifted = date;
  while (p.dayOfWeek === 0 || p.dayOfWeek === 6) {
    shifted = addETDays(shifted, 1);
    p = etParts(shifted);
  }
  const minute = Math.floor(Math.random() * 31); // 10:00–10:30, spread the batch
  const naive = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}T10:${String(minute).padStart(2, "0")}`;
  return parseETDateTime(naive);
}

const REVIEW_DELAYED_CUTOFF_START_HOUR_ET = 9;
const REVIEW_DELAYED_CUTOFF_END_HOUR_ET = 17; // owner 2026-12-18: delayed/cold SMS stops at 5 PM ET

function clampDelayedReviewSendET(date, { weekdaysOnly = false } = {}) {
  const base = date instanceof Date ? date : new Date(date);
  const p = etParts(base);
  let target = base;
  if (p.hour < REVIEW_DELAYED_CUTOFF_START_HOUR_ET) {
    target = parseETDateTime(`${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}T10:00`);
  } else if (p.hour >= REVIEW_DELAYED_CUTOFF_END_HOUR_ET) {
    const next = etParts(addETDays(base, 1));
    target = parseETDateTime(`${next.year}-${String(next.month).padStart(2, "0")}-${String(next.day).padStart(2, "0")}T10:00`);
  }
  return weekdaysOnly ? shiftToWeekdayMorning(target) : target;
}
function applyDelayedSmsCutoffET(date, step, dayOffset = 1) {
  const isSms = String(step?.channel || "sms").toLowerCase() === "sms";
  if (dayOffset > 0 && isSms) return clampDelayedReviewSendET(date, { weekdaysOnly: Boolean(step?.weekdaysOnly) });
  return step?.weekdaysOnly ? shiftToWeekdayMorning(date) : date;
}
function isEveningCutoffExempt(seq, now = new Date()) {
  if (!seq) return true;
  if (Number(seq.current_step || 0) !== 0 || Number(seq.touches_sent || 0) !== 0) return false;
  if (seq.customer_requested || (seq.started_by && seq.started_by !== "post_service" && seq.started_by !== "yearly")) return true;
  return parseDecision(seq.decision)?.reason === "after_report" && Boolean(seq.started_at) && etDateString(new Date(seq.started_at)) === etDateString(now);
}
function eveningCutoffRetryAt(seq, step, now = new Date(), resolvedChannel = null) {
  const isSms = String(resolvedChannel || step?.channel || "sms").toLowerCase() === "sms";
  if (!isSms || isEveningCutoffExempt(seq, now)) return null;
  return etParts(now).hour >= REVIEW_DELAYED_CUTOFF_END_HOUR_ET ? clampDelayedReviewSendET(now, { weekdaysOnly: Boolean(step?.weekdaysOnly) }) : null;
}
function resolveChannelAndCutoff({ intended, allowed, strictChannel, reviewBlocked, emailBlocked, smsBlocked, eveningCutoff }) {
  const other = { sms: "email", email: "sms" }[intended];
  const actualChannel = allowed[intended] ? intended : (!strictChannel && allowed[other] ? other : null);
  if (!actualChannel) {
    const optedOut = reviewBlocked || (intended === "email" ? emailBlocked : smsBlocked);
    return { outcome: { ok: false, reason: optedOut ? "opted_out" : "no_contact", blocked: optedOut, terminal: true } };
  }
  if (eveningCutoff && actualChannel === "sms") {
    const retryAt = eveningCutoffRetryAt(eveningCutoff.seq, eveningCutoff.step, new Date(), actualChannel);
    if (retryAt) return { outcome: { ok: false, deferred: true, reason: "evening_cutoff", nextAllowedAt: retryAt } };
  }
  return { actualChannel };
}
function persistTimingOverrideContext({ firstTouchAtOverride, customReviewDelayDays, delayMinutes, askContext }) {
  const customOverride = Boolean(firstTouchAtOverride || customReviewDelayDays != null || (delayMinutes !== undefined && delayMinutes !== null));
  const effectiveAskContext = customOverride
    ? { ...(askContext && typeof askContext === "object" ? askContext : {}), customTimingOverride: true }
    : askContext;
  return { customOverride, effectiveAskContext };
}
async function applyCheckinReplyHold(seq, plan) {
  const replyHold = await require("./review-results-checkin").evaluateCheckinReplyHold({ db, seq, plan });
  if (!replyHold?.hold) return null;
  await db("review_sequences").where({ id: seq.id, status: "active" })
    .update({ next_run_at: replyHold.retryAt, decision: sequenceDecision({ reason: "checkin_reply_hold", plannedAt: replyHold.retryAt, nextEvalAt: replyHold.retryAt, detail: replyHold.detail }), updated_at: new Date() });
  return { ran: false, deferred: true, reason: "checkin_reply_hold", retryAt: replyHold.retryAt };
}
async function applyPreSendStepHolds(service, { seq, plan, step, stepIsAsk, skipStep }) {
  if (stepIsAsk && require("../config/feature-gates").isEnabled("reviewAskTechVoice")) {
    const held = await require("./review-ask-holds").askHold(seq, { shiftRetry: step.weekdaysOnly ? shiftToWeekdayMorning : null });
    if (held) return service._applyAskHold[held.kind].call(service, seq, held, skipStep);
  }
  if (stepIsAsk) {
    const replyHeld = await applyCheckinReplyHold(seq, plan);
    if (replyHeld) return replyHeld;
  }
  const eveningRetryAt = eveningCutoffRetryAt(seq, step);
  if (eveningRetryAt) {
    await db("review_sequences").where({ id: seq.id, status: "active" })
      .update({ next_run_at: eveningRetryAt, decision: sequenceDecision({ reason: "evening_cutoff", plannedAt: eveningRetryAt, nextEvalAt: eveningRetryAt }), updated_at: new Date() });
    return { ran: false, deferred: true, reason: "evening_cutoff", retryAt: eveningRetryAt };
  }
  return null;
}

function sequenceStepSig(s = {}) {
  return [s.day, s.channel, s.templateKey, Boolean(s.weekdaysOnly), Boolean(s.strictChannel), s.sendHourET ?? ''].join('|');
}

function sameSequencePlan(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((s, i) => sequenceStepSig(s) === sequenceStepSig(b[i]));
}

async function persistReresolvedPlan(seq, currentPlan, re) {
  const targetPlan = re?.plan ? require("./post-visit-followup").reapplyStoredComposerOverrides(re.plan, seq.ask_context) : null;
  if (!targetPlan || sameSequencePlan(targetPlan, currentPlan)) return { plan: currentPlan, deferred: null };
  const firstStep = targetPlan[0] || null;
  const deferTo = firstStep && Number(firstStep.day) > 0 && firstStep.sendHourET
    ? baseNextTouchAt(seq.started_at || new Date(), firstStep, firstStep.day, new Date())
    : null;
  const deferFuture = deferTo && deferTo.getTime() > Date.now();
  await db("review_sequences").where({ id: seq.id, status: "active" }).update({
    plan: JSON.stringify(targetPlan),
    series_final: re.seriesFinal === true,
    ...(deferFuture ? { next_run_at: deferTo, decision: sequenceDecision({ reason: "results_checkin", plannedAt: deferTo, nextEvalAt: deferTo }) } : {}),
    updated_at: new Date(),
  });
  seq.series_final = re.seriesFinal === true;
  return { plan: targetPlan, deferred: deferFuture ? { ran: false, deferred: true, reason: "results_checkin", retryAt: deferTo } : null };
}
/**
 * When the next sequence touch should fire. Base schedule is
 * started_at + step.day days; four corrections:
 *  - catch-up: a base time already in the past fires in ~60s, EXCEPT
 *  - the 3-day rule: a later step never fires sooner than 72h after the
 *    touch that just went out (`now` is the send moment);
 *  - evening cutoff (owner 2026-12-18): follow-up SMS steps never land
 *    outside 9:00 AM–5:00 PM ET (shifted to 10:00 AM ET);
 *  - weekdaysOnly steps land Mon-Fri (ET) — Sat/Sun shifts to Monday 10 AM.
 */
function baseNextTouchAt(startedAt, step, dayOffset, now) {
  const anchor = step?.anchorAt || startedAt;
  if (step?.sendHourET) {
    return require("./review-results-checkin").computeCheckinStepSendAtET({ baseDate: anchor, dayOffset, sendHourET: step.sendHourET, now });
  }
  return new Date(new Date(anchor).getTime() + dayOffset * 86400000);
}

function nextTouchRunAt({ startedAt, step, previousStep = null, now = new Date() }) {
  const dayOffset = Number(step?.day) || 0;
  let at = baseNextTouchAt(startedAt, step, dayOffset, now);
  if (at <= now) at = new Date(now.getTime() + 60000);
  // The 3-day rule spaces ASKS from the last ASK: a private no-link check-in
  // an admin plan places on a later day keeps its own day (codex #4141 r2),
  // and an ask that follows a check-in is not pushed 72 h past the check-in
  // (codex #4141 r4 P2) — the runner's delivered-ask re-check is the
  // authority at dispatch. No previousStep = the step just sent was an ask.
  const previousWasAsk = previousStep == null || OUTREACH.isAskTemplate(previousStep.templateKey);
  if (dayOffset > 0 && previousWasAsk && OUTREACH.isAskTemplate(step?.templateKey)) {
    const minAt = new Date(now.getTime() + ASK_SPACING_MS);
    if (at < minAt) at = minAt;
  }
  return applyDelayedSmsCutoffET(at, step, dayOffset);
}

/**
 * The cadence's scheduling decision as the Reviews page and the completion
 * panel show it (owner directive 2026-09-07): one reason code, the planned
 * send (null while waiting), the next time the runner looks again, and
 * whether the owner has anything to do — a routine deferral is
 * ownerAction 'none', never a send/drop question.
 */
function sequenceDecision({ reason, plannedAt = null, nextEvalAt = null, ownerAction = "none", enrollmentReason = null, detail = null }) {
  return JSON.stringify({
    reason,
    plannedAt: plannedAt ? new Date(plannedAt).toISOString() : null,
    nextEvalAt: nextEvalAt ? new Date(nextEvalAt).toISOString() : null,
    ownerAction,
    at: new Date().toISOString(),
    // A parked series final keeps the enrollment's own reason so redemption
    // re-labels the active sequence honestly (codex #4140 r1).
    ...(enrollmentReason ? { enrollmentReason } : {}),
    // What a review-ask hold saw (the held draft, the customer's words, the
    // overdue invoice), for the review page.
    ...(detail ? { detail } : {}),
  });
}
// A send claim (next_run_at NULL on an active row) older than this is not a
// live send — same horizon the deferred-final sweep uses for a stale lease.
const SEND_CLAIM_STALE_MS = 15 * 60 * 1000;
function claimIsStale(row) {
  const t = row.updated_at ? new Date(row.updated_at).getTime() : 0;
  return !t || Date.now() - t > SEND_CLAIM_STALE_MS;
}
function parseDecision(v) {
  if (!v) return null;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return null; }
}

// Service types whose Day-0 ask waits for the customer to see the result
// (calculateReviewSendPlan): same afternoon before 3 PM, else next morning.
const JITTER_MAX_MINUTES = 15;
const RESULTS_FIRST_SERVICE_WORDS = ["mosquito", "waveguard", "lawn", "turf", "tree", "shrub", "dethatch"];

/**
 * Smart review send-time calculator.
 * Instead of a flat 90-180 min delay, pick the moment the customer is most
 * likely relaxed, on their phone, and has experienced the result of the service.
 *
 * @param {Date} completedAt - when the service was completed
 * @param {string} serviceType - e.g. 'pest_control', 'lawn_care', 'mosquito'
 * @returns {Date} optimal send timestamp
 */
// The smart-window rule as a PLAN: the send time plus the bucket that names
// the rule behind it. Two kinds of answer come out of the rules below —
// "anchored" (a wall-clock hour on a calendar day: 10 AM tomorrow, 4:30 PM
// today) and "relative" (N minutes after completion). The completion panel
// previews the plan and re-checks it at submit; a relative answer is
// re-derived from a new Date() on every request, so comparing instants
// would never match twice (codex #4140 r4 P1). `bucket` is equal for two
// previews that mean the same thing.
function calculateReviewSendPlan(completedAt, serviceType, { jitter: withJitter = true } = {}) {
  // Read ET wall-clock — server runs UTC, so getHours/getDay would be 4-5h off.
  const { hour, dayOfWeek: day } = etParts(completedAt);

  // ±15 min jitter so messages don't all land at the same second. Off for
  // the completion panel's preview (same rules, stable answer).
  const jitter = () => (withJitter ? Math.floor(Math.random() * (2 * JITTER_MAX_MINUTES + 1)) - JITTER_MAX_MINUTES : 0);

  // Last writer wins: normalizeReviewSendWindow may turn a relative answer
  // into an anchored one (9 AM / 5 PM fences).
  let kind = "anchored";
  let relativeMinutes = null;

  // Build a Date at ET hour H of `date`'s ET calendar day (respecting DST).
  function atHour(date, targetHour) {
    kind = "anchored";
    relativeMinutes = null;
    const p = etParts(date);
    const h = Math.floor(targetHour);
    const m = Math.round((targetHour - h) * 60) + jitter();
    const mm = Math.max(0, Math.min(59, m));
    const naive = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    return parseETDateTime(naive);
  }

  function nextDayAtHour(date, targetHour) {
    return atHour(addETDays(date, 1), targetHour);
  }

  // Bucket on the UNJITTERED time, then jitter inside the window only —
  // jitter must never move a send across the 9 AM / 5 PM boundary, or the
  // jitter-free preview the completion panel shows would name a different
  // day than enrollment picks (codex #4140 r3).
  function normalizeReviewSendWindow(sendAt) {
    const p = etParts(sendAt);
    if (p.hour < 9) return atHour(sendAt, 10);
    if (p.hour >= 17) return nextDayAtHour(sendAt, 10);
    const jittered = new Date(sendAt.getTime() + jitter() * 60000);
    const j = etParts(jittered);
    return j.hour >= 9 && j.hour < 17 ? jittered : sendAt;
  }

  function addMins(date, mins) {
    kind = "relative";
    relativeMinutes = mins;
    return new Date(date.getTime() + mins * 60000);
  }

  const at = (() => {
  const LATE_AFTERNOON = 16.5; // 4:30 PM — last review-request window
  const MORNING = 10; // 10:00 AM

  const svc = (serviceType || "").toLowerCase();

  // ── Service-type overrides ──────────────────────────────────

  // Mosquito / WaveGuard: delay until evening when they're outside enjoying
  // the yard. Lawn care / tree & shrub: let them see the results first. Same
  // rule for both: this afternoon before 3 PM, otherwise next morning.
  if (RESULTS_FIRST_SERVICE_WORDS.some((w) => svc.includes(w))) {
    if (hour < 15) return atHour(completedAt, LATE_AFTERNOON);
    return nextDayAtHour(completedAt, MORNING);
  }

  // WDO / first-time inspections: high anxiety → high relief, capture it fast
  if (svc.includes("wdo")) {
    const send = addMins(completedAt, 90);
    return normalizeReviewSendWindow(send);
  }

  // ── Day-of-week overrides ──────────────────────────────────

  // Saturday service → Sunday 10:30 AM
  if (day === 6) {
    return atHour(addETDays(completedAt, 1), 10.5);
  }

  // Friday afternoon → Saturday 10 AM
  if (day === 5 && hour >= 14) {
    return nextDayAtHour(completedAt, 10);
  }

  // ── Default time-of-day logic ──────────────────────────────

  if (hour >= 7 && hour < 12) return normalizeReviewSendWindow(addMins(completedAt, 120)); // morning: 2-hour delay
  if (hour >= 12 && hour < 15) return normalizeReviewSendWindow(addMins(completedAt, 90)); // early afternoon: 90 min
  // 3 PM onward, or before 7 AM — next morning 10 AM
  return nextDayAtHour(completedAt, MORNING);
  })();

  const p = etParts(at);
  const pad = (n) => String(n).padStart(2, "0");
  const dayKey = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const bucket = kind === "relative"
    ? `relative:${dayKey}:+${relativeMinutes}m`
    : `anchored:${dayKey}T${pad(p.hour)}:${pad(p.minute)}`;
  // The eligibility RANGE a jitter-free answer stands for (codex #4140 r14
  // P2): live enrollment adds up to ±15 min — an anchored answer's minute is
  // clamped inside its hour (atHour), a relative one moves freely. The
  // completion panel names the cadence ticks either end lands on.
  // A relative answer keeps its jitter only inside the 9 AM–5 PM fences
  // (normalizeReviewSendWindow falls back to the unjittered instant). Keep
  // valid interior minute samples even when an endpoint crosses a fence.
  const hourStart = new Date(at.getTime());
  hourStart.setUTCMinutes(0, 0, 0); // ET offsets are whole hours
  const insideFences = (d) => { const h = etParts(d).hour; return h >= 9 && h < 17; };
  let earliestAt = new Date(at.getTime() - JITTER_MAX_MINUTES * 60000);
  let latestAt = new Date(at.getTime() + JITTER_MAX_MINUTES * 60000);
  if (kind === "anchored") {
    earliestAt = new Date(Math.max(earliestAt.getTime(), hourStart.getTime()));
    latestAt = new Date(Math.min(latestAt.getTime(), hourStart.getTime() + 59 * 60000));
  } else {
    earliestAt = at;
    latestAt = at;
    for (let offset = -JITTER_MAX_MINUTES; offset <= JITTER_MAX_MINUTES; offset++) {
      const sample = new Date(at.getTime() + offset * 60000);
      if (!insideFences(sample)) continue;
      if (sample < earliestAt) earliestAt = sample;
      if (sample > latestAt) latestAt = sample;
    }
  }
  return { at, kind, bucket, earliestAt, latestAt };
}

// processReviewSequences runs every 5 minutes on its own offset (:04 ... :59;
// scheduler.js — kept in step by review-sequences.test.js). A cadence row's
// next_run_at is when it becomes ELIGIBLE; the text goes out at the first tick
// on or after it. The Reviews page shows that tick, not the eligibility
// instant (codex #4140 r4 P2).
const REVIEW_EVERY_5_TICK_MINUTES = [4, 9, 14, 19, 24, 29, 34, 39, 44, 49, 54, 59];
// The minutes processReviewSequences runs on: one table for the cron
// filter, the Reviews page ticks and the completion panel preview.
function reviewCadenceTickMinutes() {
  return REVIEW_EVERY_5_TICK_MINUTES;
}
// The legacy (cadences-off) path: processScheduled runs on the scheduler's
// `*/15` cron (kept in step by review-sequences.test.js), and a legacy row's
// scheduled_for is rebuilt from a later Date.now() after the target became a
// whole-minute delay, so "tomorrow 8:00" is eligible just after 8:00 and
// texts at 8:15. The panel shows that tick too (codex #4140 r18 P2).
const LEGACY_REVIEW_TICK_MINUTES = [0, 15, 30, 45];
// The tick the Reviews page shows for a step: an SMS step's tick must also
// clear the 8 AM–8 PM send window while GATE_SMS_SEND_WINDOW is on — a
// 7:50 PM row's 8:14 PM tick is refused by checkSendWindow and held to the
// next morning, so the displayed plan is the first tick after the window
// reopens (codex #4140 r11 P2). Email steps are not windowed. A no-link
// check-in labelled "email" is forced to SMS by sendOutreachTouch, so only
// an ask step's own "email" channel is email here.
function nextSendTickFor(step, from) {
  return isEmailAskStep(step) ? nextCadenceTickAt(from) : windowedSmsTickAt(from);
}
// The tick an ask step lands on if it swaps to the OTHER channel at send
// time ({ fallbackChannel, fallbackTickAt }); both null when the step is not
// an ask (a check-in is always SMS) or the other channel's tick is the same.
function fallbackTickFor(step, from) {
  const none = { fallbackChannel: null, plannedChannel: null, fallbackTickAt: null };
  if (!from || !OUTREACH.isAskTemplate(step?.templateKey)) return none;
  const emailTick = nextCadenceTickAt(from);
  const smsTick = windowedSmsTickAt(from);
  if (!emailTick || !smsTick || smsTick.getTime() === emailTick.getTime()) return none;
  // Both channel names are spelled here (text/email) so the page renders
  // them without deciding anything.
  return isEmailAskStep(step)
    ? { fallbackChannel: "text", plannedChannel: "email", fallbackTickAt: smsTick }
    : { fallbackChannel: "email", plannedChannel: "text", fallbackTickAt: emailTick };
}
function isEmailAskStep(step) {
  return String(step?.channel || "sms").toLowerCase() === "email" && OUTREACH.isAskTemplate(step?.templateKey);
}
function windowedSmsTickAt(from) {
  const tick = nextCadenceTickAt(from);
  if (!tick || !require("../config/feature-gates").isEnabled("smsSendWindow")) return tick;
  const { isWithinSendWindowET, nextSendWindowOpenET } = require("./messaging/send-window");
  return isWithinSendWindowET(tick) ? tick : nextCadenceTickAt(nextSendWindowOpenET(tick));
}
function nextCadenceTickAt(from) {
  const d = from instanceof Date ? from : new Date(from);
  if (Number.isNaN(d.getTime())) return null;
  const minute = d.getUTCMinutes();
  const pastTheMinute = d.getUTCSeconds() > 0 || d.getUTCMilliseconds() > 0;
  const tick = new Date(d.getTime());
  tick.setUTCSeconds(0, 0);
  // Minutes are zone-independent (every ET offset is a whole hour).
  const tickMinutes = reviewCadenceTickMinutes();
  const next = tickMinutes.find((m) => m > minute || (m === minute && !pastTheMinute));
  if (next != null) {
    tick.setUTCMinutes(next);
  } else {
    tick.setUTCHours(tick.getUTCHours() + 1, tickMinutes[0]);
  }
  return tick;
}

async function retryReviewRequestAfterTemplateMiss(requestId) {
  const retryAt = new Date(Date.now() + 5 * 60 * 1000);
  await db("review_requests").where({ id: requestId }).update({
    status: "pending",
    scheduled_for: retryAt,
  });
  return retryAt;
}

// The caller-facing shape of a sendSMS outcome that did NOT deliver: held
// (deferred, with the time the retry owner looks again) or failed without a
// queued retry (failed, no time — nothing will send it).
// Anything short of { sent: true } is unsent (codex #4156 r2 P2): a policy
// block (opt-out, suppression list) and a bare return (no consented
// recipient, deleted or already-reviewed customer, row no longer pending)
// both leave the row suppressed with no retry owner, so they are failures
// the caller must not describe as queued.
function unsentOutcome(outcome) {
  if (!outcome) return { sent: false, failed: "suppressed", nextAllowedAt: null };
  if (outcome.blocked) return { sent: false, failed: "blocked", code: outcome.code || null, nextAllowedAt: null };
  // A refusal never reached the provider, so it is reported by its own
  // reason rather than as a held send (codex #4331 P1). approved_phone_drift
  // is the exception only because its callers throw immediately below.
  if (outcome.refused) return { sent: false, failed: outcome.refused, nextAllowedAt: null };
  // An uncertain provider handoff or a claim another sender already holds is
  // NOT a queued retry (codex P1): sendSMS leaves the row exactly as the
  // in-flight attempt found it — no scheduled_for — for the stranded-send
  // reconciliation (or the claim's owner) to resolve, not for
  // processScheduled, which only selects status='pending' rows with a
  // scheduled_for. Falling through to the generic deferred shape below told
  // callers a text "will go out automatically" that no cron pass can ever
  // pick up. Reported with its own `uncertain` marker so every caller can
  // tell the operator the honest state instead.
  if (outcome.uncertain || outcome.claimLost) {
    return { sent: false, uncertain: true, reason: outcome.reason || null, nextAllowedAt: null };
  }
  return outcome.failed
    ? { sent: false, failed: outcome.failed, nextAllowedAt: null }
    : { sent: false, deferred: outcome.deferred, nextAllowedAt: outcome.nextAllowedAt || null };
}
// Only a real send, the drift refusal its callers convert into a thrown 409,
// or the discovery that an earlier attempt already delivered this ask, may
// skip the unsent-outcome assignment. Every other refusal
// (send_fence_unstored, request_not_sendable, send_state_unverified) means
// the provider was never called — reporting those as delivered told
// /tech-trigger sent:true for a text that never left (codex #4331 P1).
// already_delivered is the opposite error: the customer HAS the ask (the row
// was only just repaired to say so), and reporting it as an unsent failure
// sends staff chasing the customer through another channel over a text that
// already landed (pre-push P1 on this merge).
const deliveredOrDrifted = (outcome) => !!outcome
  && (outcome.sent === true
    || outcome.refused === "approved_phone_drift"
    || outcome.refused === "already_delivered");

// The caller-facing shape for that discovery: delivered, but on an earlier
// attempt, so staff copy can say so rather than implying a text just left.
const alreadyDeliveredOutcome = () => ({ sent: true, alreadyDelivered: true });

// Callers must check isExplicitlyUncertainOutcome(result) BEFORE this: an
// uncertain provider handoff (no SID, or an unrecognized post-handoff
// error) must never fall through to an automatic retry here even when
// retryable happens to be unset — the customer may already hold the text.
// This stays keyed on the legacy retryable/deferred flags for a definitive
// not_sent result (a 429 etc.), matching the tri-state contract.
function retryAtForDeferredSend(result) {
  if (!result || !(result.retryable || result.deferred)) {
    return null;
  }
  const nextAllowedAt = result.nextAllowedAt
    ? new Date(result.nextAllowedAt)
    : null;
  if (nextAllowedAt && !Number.isNaN(nextAllowedAt.getTime())) {
    return nextAllowedAt;
  }
  return new Date(Date.now() + 5 * 60 * 1000);
}

const REVIEW_SEND_UNCERTAIN_REASON =
  "SMS delivery may have occurred, but no automatic retry was queued. Check the SMS delivery log before sending another review request.";

// Distinguishes a genuinely UNAVAILABLE verification read (a transient DB
// error — the scheduled_for WRITE may well have already succeeded; only
// its confirmation failed) from a CONFIRMED absence (the row is not
// pending, or carries no scheduled_for at all) by THROWING on the former
// instead of swallowing both into the same `null` (codex #4331 P2).
// Collapsing them used to let a caller with a THIRD, riskier "nothing is
// queued at all" branch (sendGatedAsk, below) treat an unrelated read
// blip exactly like a confirmed-missing schedule — reporting outcome:
// 'error' when the row may in fact still be due, which let the
// satisfaction route expose the bare Google review URL while
// processScheduled still owned the pending row and would later text its
// tokenized ask (an untracked click followed by a second solicitation).
// Callers that already treat both cases the same way (the outreach retry
// path a few hundred lines down) opt back into that with a bare
// `.catch(() => null)` at the call site — unchanged behavior there.
async function persistedReviewRetryAt(requestId) {
  if (!requestId) return null;
  let row;
  try {
    row = await db("review_requests")
      .where({ id: requestId, status: "pending" })
      .whereNotNull("scheduled_for")
      .first("scheduled_for");
  } catch (err) {
    throw Object.assign(
      new Error(`Retry verification unavailable (requestId=${requestId}): ${err.message}`),
      { cause: err, code: "RETRY_VERIFICATION_UNAVAILABLE" },
    );
  }
  if (!row?.scheduled_for || Number.isNaN(new Date(row.scheduled_for).getTime())) return null;
  return row.scheduled_for;
}

// Direct-outreach reservation insert (sendOutreachTouch -> _sendOutreachSms)
// now goes through the seam's reserveForRequest below (codex #4331
// structural pass) rather than a local INSERT (rule 19: extend the
// canonical path).

// The request-row lock (the conditional status UPDATE below) is taken
// FIRST and held through the reservation write — the seam's reserveForRequest
// idempotently reuses an unresolved reservation already on this request
// instead of ever inserting a second one (codex #4331 P2, structural pass,
// finding 2: a retry after a lost COMMIT acknowledgement used to double-
// reserve). Lifecycle owned by messaging/review-ask-reservation.js.
async function reserveSendableReviewSms({ request, to, body }) {
  return db.transaction(async (trx) => {
    const stillSendable = await trx("review_requests")
      .where({ id: request.id, status: "pending" }).update({ status: "pending" });
    if (!stillSendable) return null;
    return reserveForRequest({ trx, request, to, body, fromPhone: TWILIO_NUMBERS.getOutboundNumber(request.location_id) });
  });
}

// A pending ask with an ACTIVE send reservation: its sms_log evidence row is
// still 'sending', so a dispatcher holds (or crashed holding) the provider
// handoff — it is sendable or retryable and must never be superseded or
// treated as stoppable. Used as the callback of whereExists / whereNotExists
// (`this` is the subquery builder); shared by supersedeQueuedAsks,
// _reservedPendingAsk and so stopFutureAsks.
function activeSendReservation() {
  this.select(1).from("sms_log")
    .whereRaw("sms_log.metadata->>'review_request_id' = review_requests.id::text")
    .whereRaw("sms_log.metadata->>'review_ask_reservation' = 'true'")
    .where("sms_log.status", "sending");
}

// Queued asks an enrollment replaces. Exported for the PostgreSQL test: the
// in-flight carve-out is a correlated NOT EXISTS on JSON metadata, which the
// unit suite's query mock cannot evaluate.
function supersedeQueuedAsks(customerId) {
  return db.transaction(async (trx) => {
    // Lock candidate requests FIRST, then check reservations in a separate
    // READ COMMITTED statement. An UPDATE started while reserveSendableReviewSms
    // holds a row lock can otherwise retain a pre-reservation snapshot for
    // its NOT EXISTS subquery even after it waits for the row to commit.
    const candidates = await trx("review_requests")
      .where({ customer_id: customerId, status: "pending" })
      .whereNull("sms_sent_at")
      .whereNotNull("scheduled_for")
      .whereRaw(ASK_TOUCH_SQL)
      .orderBy("id")
      .select("id")
      .forUpdate();
    if (!candidates.length) return 0;
    return trx("review_requests")
      .whereIn("id", candidates.map((row) => row.id))
      .where({ status: "pending" })
      .whereNull("sms_sent_at")
      .whereNotExists(activeSendReservation)
      .update({ status: "suppressed" });
  });
}

// A resolved review-ask reservation for THIS request is proof the provider
// accepted that ask, even when the request row never recorded it.
async function reviewAskDeliveryEvidence(requestId, customerId) {
  if (!requestId || !customerId) return null;
  try {
    const rows = await db("sms_log")
      .where({ customer_id: customerId, direction: "outbound" })
      .whereIn("status", ["sent", "delivered"])
      .whereRaw("metadata->>'review_request_id' = ?", [String(requestId)])
      .select("id", "created_at", "metadata");
    // Re-checked in JS: the reservation marker and the request id both have
    // to match, and a caller must never act on a neighbouring row.
    return rows.find((row) => {
      let meta = row.metadata;
      try { meta = typeof meta === "string" ? JSON.parse(meta) : meta || {}; } catch { return false; }
      return meta?.review_ask_reservation === true && String(meta.review_request_id) === String(requestId);
    }) || null;
  } catch (err) {
    // An unreadable sms_log is already fail-closed downstream: the ask
    // spacing lookup a few lines below reads the same table and holds the
    // send for 30 minutes when it cannot answer. Reporting "no evidence"
    // here keeps that single, established hold instead of adding a second
    // refusal shape for the same outage.
    logger.warn(`[review] delivered-ask evidence lookup failed (requestId=${requestId}): ${err.message}`);
    return null;
  }
}

// The same evidence for many requests in ONE query (the review page lists up
// to 200 outcomes): Map of request id -> its sms_log row. `requests` are
// { id, customer_id }. An unreadable sms_log reads as no evidence, as above.
async function reviewAskDeliveryEvidenceFor(requests) {
  const wanted = new Map((requests || []).filter((r) => r?.id && r?.customer_id).map((r) => [String(r.id), r.customer_id]));
  const found = new Map();
  if (!wanted.size) return found;
  try {
    const accepted = await db("sms_log")
      .where({ direction: "outbound" })
      .whereIn("customer_id", [...new Set(wanted.values())])
      .whereIn("status", ["sent", "delivered"])
      .whereRaw("metadata->>'review_request_id' = ANY(?)", [[...wanted.keys()]])
      .select("id", "customer_id", "created_at", "metadata");
    // Oldest first: a request's evidence is its first accepted send.
    accepted.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    for (const row of accepted) {
      let meta = row.metadata;
      try { meta = typeof meta === "string" ? JSON.parse(meta) : meta || {}; } catch { continue; }
      const requestId = String(meta?.review_request_id);
      // The reservation marker, the request id and its customer all have to match.
      if (meta?.review_ask_reservation !== true || wanted.get(requestId) !== row.customer_id || found.has(requestId)) continue;
      found.set(requestId, row);
    }
  } catch (err) {
    logger.warn(`[review] delivered-ask evidence batch lookup failed (requests=${wanted.size}): ${err.message}`);
  }
  return found;
}

// promoteReviewSmsReservation (turn an accepted-but-unstamped reservation
// into durable delivery evidence) now lives in messaging/review-ask-
// reservation.js as `promote` — imported above. releaseReviewSmsReservation
// (delete this request's reservation once nothing usable stands behind it)
// is likewise the seam's releaseUnsent, called by requestId below.

function parseFutureClampedDate(raw) {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(Math.max(parsed.getTime(), Date.now()));
}

function checkinFirstTouch(plan, completedAt, customReviewDelayDays) {
  const firstStep = Array.isArray(plan) ? plan[0] : null;
  if (!firstStep || !(Number(firstStep.day) > 0) || !firstStep.sendHourET || customReviewDelayDays != null) return null;
  const firstTouchAt = require("./review-results-checkin").computeCheckinStepSendAtET({
    baseDate: completedAt ? new Date(completedAt) : new Date(),
    dayOffset: firstStep.day,
    sendHourET: firstStep.sendHourET,
  });
  return { firstTouchAt, timingReason: "results_checkin" };
}

function resolvePostServiceFirstTouch({ delayMinutes, firstTouchAtOverride, customReviewDelayDays, reportTextAnchor, completedAt, svcType, plan = null, isBackfill = false }) {
  const overrideAt = parseFutureClampedDate(firstTouchAtOverride);
  if (overrideAt) return { firstTouchAt: overrideAt, timingReason: "operator_timing" };
  const explicitDelay = Number(delayMinutes);
  if (delayMinutes !== undefined && delayMinutes !== null && Number.isFinite(explicitDelay)) {
    return { firstTouchAt: new Date(Date.now() + Math.max(0, explicitDelay) * 60000), timingReason: "operator_timing" };
  }
  const checkin = checkinFirstTouch(plan, completedAt, customReviewDelayDays);
  if (checkin) return checkin;
  // Backdated late office closeouts must follow the 9 AM–5 PM smart send window
  // (never fire at 6 PM via after_report; owner 2026-12-18 "same-day ok").
  if (!isBackfill) {
    const reportDueAt = afterReportDueAt(reportTextAnchor);
    if (reportDueAt !== null) return { firstTouchAt: reportDueAt, timingReason: "after_report" };
  }
  if (customReviewDelayDays === 0) return { firstTouchAt: new Date(), timingReason: "smart_window" };
  const baseAt = completedAt ? new Date(completedAt) : new Date();
  return { firstTouchAt: calculateReviewSendPlan(baseAt, svcType).at, timingReason: "smart_window" };
}

// ══════════════════════════════════════════════════════════════
// Owner ruling 2026-12-07 ("do ll 4"): defer an unsent post-service review ask
// while the customer has an unpaid failed-payment invoice, WITHOUT advancing
// the sequence step so it sends automatically once payment settles.
const PAYMENT_FAILED_DEFER_WINDOW_MS = 72 * 3600000;
const PAYMENT_FAILED_RECHECK_MS = 15 * 60000;
async function paymentFailedDeferUntil(seq) {
  if (!seq?.customer_id || seq.started_by !== "post_service" || Number(seq.touches_sent || 0) !== 0 || seq.customer_requested) return null;
  if (Date.now() - new Date(seq.started_at || 0).getTime() > PAYMENT_FAILED_DEFER_WINDOW_MS) return null;
  const cutoff = new Date(Date.now() - PAYMENT_FAILED_DEFER_WINDOW_MS);
  const hit = await require("./review-ask-drafter").recentUnpaidPaymentFailureFriction(seq.customer_id, cutoff);
  return hit ? new Date(Date.now() + PAYMENT_FAILED_RECHECK_MS) : null;
}

function isHeldReportCandidate(seq) {
  return Boolean(seq.service_record_id) && seq.started_by === "post_service"
    && Number(seq.current_step || 0) === 0 && Number(seq.touches_sent || 0) === 0
    && !seq.customer_requested && parseDecision(seq.decision)?.reason === "smart_window"
    && Date.now() - new Date(seq.started_at || 0).getTime() <= 24 * 3600000;
}

function preSendSuppressionReason(request, customer) {
  if (request.template_key === "yearly_ask") return "yearly_removed";
  if (customer && customer.deleted_at) return "customer-deleted";
  if (customer && customer.has_left_google_review) return "already-reviewed-flag";
  return null;
}

const ReviewService = {
  completionReviewDelay(notes = {}) {
    // The completion panel's explicit timing selection (Now / Tomorrow 8 AM
    // / custom) is persisted on the service record — honor it through the
    // payment deferral instead of silently reverting to the default
    // (Codex P2, r3). An absolute time already elapsed sends immediately.
    let delayMinutes;
    // reviewScheduledFor is the TIMEZONE-LESS Eastern wall-clock string the
    // completion panel posts — new Date() on a UTC server would read it
    // 4-5h early (Codex P1, r5). Parse naive strings as ET, same as the
    // completion validation; an explicit offset/Z (defensive) parses as-is.
    let storedAt = null;
    if (notes.reviewScheduledFor) {
      const raw = String(notes.reviewScheduledFor);
      storedAt = /Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? new Date(raw) : parseETDateTime(raw);
    }
    if (storedAt && !Number.isNaN(storedAt.getTime())) {
      delayMinutes = Math.max(0, Math.round((storedAt.getTime() - Date.now()) / 60000));
    } else if (notes.reviewDelayMinutes != null && Number.isFinite(Number(notes.reviewDelayMinutes))) {
      delayMinutes = Math.max(0, Number(notes.reviewDelayMinutes));
    }
    return delayMinutes;
  },

  /**
   * Create a review request — called after payment or by tech.
   * @param {string} triggeredBy - 'auto' (post-payment), 'tech' (in-person), 'admin'
   * @param {number} delayMinutes - 0 for immediate (tech trigger), or 90-180 for auto
   */
  async create(args = {}) {
    const { customerId, triggeredBy = "auto" } = args;
    const customer = await db("customers").where({ id: customerId }).first();
    if (!customer) throw new Error("Customer not found");
    // Event-driven callers (paid-invoice webhook, completion flows,
    // intelligence bar) reach here directly — don't even create the row
    // for an archived customer (sendSMS would suppress it later, but a
    // restore would then revive a stale ask).
    if (customer.deleted_at) {
      throw new Error("Customer is archived — review outreach not created");
    }

    // Manual triggers run gate-check + insert + send under the SAME
    // per-customer advisory lock sendGatedAsk uses — without it, concurrent
    // trigger/tech/IB requests (or one racing sendGatedAsk) could all pass
    // the gates before any row is visible and send past the cap (pre-push
    // audit r1). Non-blocking: a second in-flight create is rejected. The
    // auto path stays lock-free — webhook retries rely on the idempotent
    // per-service-record dedupe, and a skipped lock would turn a retry that
    // used to succeed idempotently into a failure.
    if (triggeredBy !== "auto") {
      const result = await runExclusive(
        `review-send:${customerId}`,
        () => this._createGated({ ...args, triggeredBy }, customer),
        { recordHealth: false },
      );
      if (result && result.skipped) {
        throw Object.assign(
          new Error("A review request to this customer is already being sent."),
          { statusCode: 409, code: "concurrent" },
        );
      }
      return result;
    }
    return this._createGated({ ...args, triggeredBy }, customer);
  },

  // The body of create() — only ever called with the manual-path advisory
  // lock held (or from the auto path, which needs no lock). Not for callers.
  async _createGated({
    customerId,
    serviceRecordId,
    triggeredBy = "auto",
    expectedPhone = null,
    delayMinutes,
    locationId,
    techName: overrideTechName,
    serviceType: overrideServiceType,
    serviceDate: overrideServiceDate,
    technicianId: overrideTechnicianId,
    expiresAt,
  }, customer) {
    // Manual triggers (/trigger, /tech-trigger, the intelligence-bar tool —
    // anything not the auto enrollment machinery, which carries its own
    // cadence/cap guards) go through the SAME gate stack as sendGatedAsk, so
    // no unscheduled path can out-ask the caps (codex #3285 r1 P1). Evaluated
    // BEFORE the per-service-record dedupe: an at-cap / in-cadence /
    // already-reviewed customer must not receive a resend either (pre-push
    // audit r2). Throws a 409-shaped error the routes surface verbatim.
    const gateError = (gate) => {
      const messages = {
        in_cadence: "Customer is in an active review cadence — manage outreach from the cadence instead of a one-off send.",
        at_cap: "Customer has already received 3 review requests in the last 6 months",
        cooldown: "Customer received a review request in the last 30 days",
        already_queued: "A review request to this customer is already queued and will send automatically.",
      };
      return Object.assign(
        new Error(messages[gate.outcome] || "Review request blocked"),
        { statusCode: 409, code: gate.outcome, nextAllowedAt: gate.nextAllowedAt || null },
      );
    };
    // Same-service IDEMPOTENCY comes before every gate (codex #3285 r8): a
    // retried /trigger or /tech-trigger whose first request already delivered
    // must get the EXISTING row back (with its review URL) — nothing sends,
    // so no gate applies. Only the resend of a pending unsent row is a real
    // send and goes through the gate stack below.
    let existing = null;
    if (serviceRecordId) {
      existing = await db("review_requests")
        .where({ service_record_id: serviceRecordId })
        .first();
      const manualTrigger = triggeredBy !== "auto";
      const pendingResend = existing && manualTrigger
        && String(existing.status || "").toLowerCase() === "pending" && !existing.sms_sent_at;
      if (existing && !pendingResend) {
        // A manual retry hands the row's review URL back to the caller: after a
        // tracked tap since the visit it must not (Codex #5367 r8 P2). Both
        // trigger routes answer this outcome with a 409 and no URL; an
        // unreadable click state is a 503, never a URL.
        if (manualTrigger && OUTREACH.isAskTemplate(existing.template_key)) {
          let clicked;
          try {
            clicked = await ClickGuard.askSuppressedByClick(existing);
          } catch {
            throw Object.assign(new Error("Could not confirm whether this customer already tapped their review link. Try again shortly."),
              { statusCode: 503, code: "REVIEW_CLICK_STATE_UNAVAILABLE" });
          }
          if (clicked) {
            existing.sendOutcome = { sent: false, failed: "review_link_clicked", nextAllowedAt: null };
            return existing;
          }
        }
        // Nothing is sent on this path; say what the row's state is so a
        // caller's `sent` is SMS delivery evidence, not the absence of a
        // held outcome (codex #4156 r3 P2). A delivered row carries no
        // outcome — its sms_sent_at is the evidence.
        if (!existing.sms_sent_at) {
          const status = String(existing.status || "").toLowerCase();
          existing.sendOutcome = status === "pending"
            ? { sent: false, deferred: "queued", nextAllowedAt: existing.scheduled_for || null }
            : { sent: false, failed: existing.sent_at ? "email_only" : status || "not_sent", nextAllowedAt: null };
        }
        return existing;
      }
    }

    let gate = { allowed: true };
    if (triggeredBy !== "auto") {
      if (customer.has_left_google_review) {
        throw Object.assign(
          new Error("Customer is marked as already having left a Google review"),
          { statusCode: 409, code: "already_reviewed" },
        );
      }
      gate = await this.checkUnscheduledAskGates(customerId);
    }

    if (existing) {
      // Pending-unsent resend: the one gate outcome it may pass through is
      // already_queued when the queued ask IS this row — dispatching it now
      // is what the operator asked for. Any other blocker (cap, cooldown,
      // cadence, a DIFFERENT queued ask) blocks the resend too.
      if (!gate.allowed && !(gate.outcome === "already_queued" && gate.queuedId === existing.id)) {
        throw gateError(gate);
      }
      const resendOutcome = await this.sendSMS(existing.id, { expectedPhone });
      if (resendOutcome && resendOutcome.refused === "approved_phone_drift") {
        // Park the queued row too (pre-push r17/r18 P1): left pending, the
        // scheduler would later send it WITHOUT the pin — to the very
        // number the operator just saw refused. Fail closed: the message
        // claims the parking only when it VERIFIABLY happened.
        const parked = await this._parkRequestVerified(existing.id);
        throw Object.assign(
          new Error(parked
            ? "The review-request recipient changed after the card was shown — nothing was sent, and the queued ask was parked so it cannot auto-send to the new number."
            : "The review-request recipient changed after the card was shown — nothing was sent, BUT parking the queued ask FAILED: it may still auto-send to the new number. Check the review queue now."),
          { statusCode: 409, code: "approved_phone_drift" },
        );
      }
      const fresh = (await db("review_requests").where({ id: existing.id }).first()) || existing;
      // Same truth as the fresh-row path (codex #4141 r4 P2): a resend held
      // by the 3-day rule / send window / provider retry is queued, not sent.
      if (resendOutcome?.refused === "already_delivered") fresh.sendOutcome = alreadyDeliveredOutcome();
      else if (!deliveredOrDrifted(resendOutcome)) fresh.sendOutcome = unsentOutcome(resendOutcome);
      return fresh;
    }

    if (!gate.allowed) throw gateError(gate);

    // Pull service + tech context
    let techName = overrideTechName || null,
      serviceType = overrideServiceType || null,
      serviceDate = overrideServiceDate || null,
      technicianId = overrideTechnicianId || null;
    if (serviceRecordId) {
      const sr = await db("service_records")
        .where({ "service_records.id": serviceRecordId })
        .leftJoin(
          "technicians",
          "service_records.technician_id",
          "technicians.id",
        )
        .select("service_records.*", "technicians.name as tech_name")
        .first();
      if (sr) {
        techName = techName || sr.tech_name;
        serviceType = serviceType || sr.service_type;
        serviceDate = serviceDate || sr.service_date;
        technicianId = technicianId || sr.technician_id;

        // Tech fallback: when service_records.technician_id wasn't set
        // (legacy rows or services completed before a tech was tagged
        // on the record), fall back to the assigned tech on the linked
        // scheduled_services row. service_records.scheduled_service_id
        // was added in migration 20260427000007. Without this fallback
        // the rate page and post-service SMS body lose the tech name
        // and avatar (Brooke b5nhw was a live example).
        if (!technicianId && sr.scheduled_service_id) {
          const ss = await db("scheduled_services")
            .where({ "scheduled_services.id": sr.scheduled_service_id })
            .leftJoin(
              "technicians",
              "scheduled_services.technician_id",
              "technicians.id",
            )
            .select(
              "scheduled_services.technician_id",
              "technicians.name as tech_name",
            )
            .first();
          if (ss?.technician_id) {
            technicianId = ss.technician_id;
            techName = techName || ss.tech_name || null;
          }
        }
      }
    }

    // Smart timing: pick the moment the customer is most likely to leave a review
    let scheduledFor = null;
    if (triggeredBy === "auto") {
      if (delayMinutes !== undefined && delayMinutes !== null) {
        scheduledFor = new Date(Date.now() + delayMinutes * 60000);
      } else {
        scheduledFor = calculateReviewSendPlan(new Date(), serviceType).at;
      }
    } else if (delayMinutes !== undefined && delayMinutes !== null && Number(delayMinutes) > 0) {
      scheduledFor = new Date(Date.now() + Number(delayMinutes) * 60000);
    }
    // Non-auto manual triggers send immediately unless the caller explicitly
    // supplied a future delay. Auto rows are always picked up by the scheduler.
    const shouldSendImmediately = triggeredBy !== "auto" && !scheduledFor;

    const token = generateToken();
    const [request] = await db("review_requests")
      .insert({
        token,
        customer_id: customerId,
        service_record_id: serviceRecordId,
        location_id: locationId || resolveLocation(customer),
        technician_id: technicianId,
        tech_name: techName,
        service_type: serviceType,
        service_date: serviceDate,
        triggered_by: triggeredBy,
        scheduled_for: scheduledFor,
        status: "pending",
        expires_at: expiresAt || null,
      })
      .returning("*");

    // PII: ID-only logging per AGENTS.md. Customer name lives in the
    // customers row; the log line just needs IDs for cross-reference.
    logger.info(
      `[review] Created request (customerId=${customer.id} requestId=${request.id} trigger=${triggeredBy} scheduled=${scheduledFor || "immediate"})`,
    );

    if (shouldSendImmediately) {
      let outcome;
      try {
        outcome = await this.sendSMS(request.id, { expectedPhone, freshCreate: true });
      } catch (err) {
        if ([
          "approved_phone_persistence_failed",
          REVIEW_RETRY_PERSISTENCE_FAILED,
          REVIEW_RESERVATION_PERSISTENCE_FAILED,
        ].includes(err?.code)) {
          // This call created the row and the provider was never entered.
          // Remove it so creation-time cooldown readers do not block a retry.
          await this._parkRequestVerified(request.id, { preferDelete: true });
        }
        throw err;
      }
      // Not delivered — held by the 3-day rule, its lookup, the send window
      // or a provider retry. The row stays queued for the retry owner, and
      // the caller learns that it was NOT sent (codex #4141 r3 P2: the tech
      // app was told sent:true for a text that could be 72 h out).
      // A failure that could not even be queued (codex #4156 r1 P2), a
      // policy block or a suppression (r2 P2) are reported as such — never
      // as a held send some job will pick up, never as sent.
      if (outcome?.refused === "already_delivered") request.sendOutcome = alreadyDeliveredOutcome();
      else if (!deliveredOrDrifted(outcome)) request.sendOutcome = unsentOutcome(outcome);
      if (outcome && outcome.refused === "approved_phone_drift") {
        // Remove the row this very call created (pre-push r15 P1): left in
        // place it would later be sent by the scheduler to the unapproved
        // number, and the 30-day cooldown would count a request that never
        // happened. Fail closed (pre-push r17/r18 P1): delete, else durably
        // suppress, else verify by re-read — and the thrown message claims
        // the cleanup only when it VERIFIABLY happened.
        const parked = await this._parkRequestVerified(request.id, { preferDelete: true });
        throw Object.assign(
          new Error(parked
            ? "The review-request recipient changed after the card was shown — nothing was sent."
            : "The review-request recipient changed after the card was shown — nothing was sent, BUT cleaning up the created request FAILED: it may still auto-send to the new number. Check the review queue now."),
          { statusCode: 409, code: "approved_phone_drift" },
        );
      }
    }

    return request;
  },

  /**
   * A review ask the OWNER already sent by hand (portal manual messaging with
   * a Google/rate link pasted in) — the cadence must not pile an automated
   * ask on top of it (2026-08-05: Adam texted a personal ask, the Day-0
   * cadence SMS landed the next morning). Detection: an outbound sms_log row
   * in the last 30 days whose body carries a review link/ask, with NO
   * review_requests send within ±10 minutes of it — the pipeline's own
   * touches always have a matching review_requests row, so time correlation
   * separates "Adam asked personally" from "the cadence asked".
   * `since` (a Date) overrides the default 30-day window — _runSequenceStep
   * passes the sequence's started_at so a mid-cadence recheck only reacts to
   * manual asks sent AFTER enrollment (an operator who deliberately started
   * a sequence despite their own recent ask keeps that override).
   * Fail-open on lookup errors (enroll anyway, warn): the cap/cooldown still
   * bound total volume, and an sms_log blip must not silently kill every
   * post-service enrollment.
   */
  async manualReviewAskSentRecently(customerId, { windowDays = 30, since = null, failClosed = false, returnAt = false, includeReservations = true } = {}) {
    try {
      const manualAt = await ASK_HISTORY.lastManualAskAt(customerId, {
        since: since || new Date(Date.now() - windowDays * 86400000),
        includeReservations,
      });
      return returnAt ? manualAt : manualAt != null;
    } catch (err) {
      if (failClosed) throw err;
      logger.warn(`[review] manual-ask lookup failed (customerId=${customerId}): ${err.message} — enrolling anyway`);
      return returnAt ? null : false;
    }
  },

  /**
   * Which cadence plan this completion should enroll (owner spec 2026-08-05):
   *   - Multi-treatment series:
   *       first visit  → single cap-exempt first_treatment_ask;
   *       middle visit → nothing (skip);
   *       final visit  → the full one-time cadence (the cap-exempt first ask
   *       doesn't cooldown-block it).
   *   - Recurring plan visit / customer with live recurring coverage → ONE
   *     Day-0 ask per eligible visit.
   *   - Everything else (true one-time work) → the full 3-touch cadence.
   * A "multi-treatment series" is: a booked follow-up child visit
   * (scheduled_services.parent_service_id — structural, any service) OR one
   * of the owner-named multi-treatment services below. The catalog's
   * requires_follow_up flag is deliberately NOT a signal — prod carries it on
   * One-Time Pest Control (a courtesy re-check, same 14-day interval as the
   * roach/bed-bug rows), and the owner explicitly ruled one-time pest gets
   * the full cadence right after treatment. Fail-open to the default plan on
   * lookup errors: a wrong-but-bounded cadence beats no ask.
   */
  async resolveSequencePlanForEnrollment(args) {
    const resolved = await this._resolveSequencePlanBase(args);
    // GATE_REVIEW_ASK_RESULTS_VISIT: every SENDABLE plan passes the one verdict; skips and errors stay.
    if (!resolved?.plan) return resolved;
    const skip = await resultsVisitSkipFor(args);
    if (skip) return { skip };
    return require("./review-results-checkin").applyResultsCheckinPlan({
      resolved,
      db,
      customerId: args.customerId,
      scheduledServiceId: args.scheduledServiceId || null,
      serviceRecordId: args.serviceRecordId || null,
      customerRequested: args.customerRequested || null,
      customOverride: Boolean(args.customOverride),
      askContext: args.askContext || null,
      completedAt: args.completedAt || null,
    });
  },

  async _resolveSequencePlanBase({ customerId, serviceRecordId = null, scheduledServiceId = null, _attempt = 0 }) {
    // Owner-named multi-treatment jobs (2026-08-05: "we should treat
    // cockroach different than one time pest, as we should bed bug") — the
    // follow-up visit IS a treatment, so the review ask waits for it. Other
    // multi-visit work joins this flow structurally once its follow-up is
    // actually booked as a linked child visit. The package set is the
    // canonical TWO_TREATMENT_PACKAGE_KEYS from the follow-up-obligation
    // lane — never a parallel copy (codex #3235 r1 P1). Lazy require: that
    // module is heavier than this hot path needs at load time.
    const { TWO_TREATMENT_PACKAGE_KEYS } = require("./typed-followup-obligation");
    try {
      let svc = null;
      // Visit identity: the service record's linked visit, or a directly
      // supplied scheduled_services id (codex #3235 r5 P1 — the admin
      // completion route can run before a service_records row exists, and
      // without visit context the resolver defaulted an ongoing plan's last
      // seeded visit or a series opener to the 3-touch one-time cadence).
      let visitId = scheduledServiceId || null;
      if (!visitId && serviceRecordId) {
        const sr = await db("service_records")
          .where({ id: serviceRecordId })
          .select("scheduled_service_id")
          .first();
        visitId = sr?.scheduled_service_id || null;
      }
      if (visitId) {
        {
          svc = await db("scheduled_services as s")
            .leftJoin("services as sv", "s.service_id", "sv.id")
            .where("s.id", visitId)
            .select("s.id", "s.parent_service_id", "s.followup_source_service_id", "s.is_recurring", "s.service_id", "s.scheduled_date", "s.property_id", "s.service_address_line1", "s.service_address_line2", "s.service_address_city", "s.service_address_zip", "s.window_start", "s.created_at", "sv.service_key", "sv.follow_up_interval_days")
            .first();
        }
      }

      if (svc) {
        const { TERMINAL_STATUSES } = require("./waveguard-existing-services");
        // A booked next treatment links back via followup_source_service_id
        // (the admin-dispatch included-follow-up CTA — the canonical
        // mechanism) or parent_service_id (call-booked linked visits).
        // Two lookups, not an OR (codex #3235 r2 P1: the first cut only
        // checked parent_service_id and missed every CTA-booked child).
        // Liveness is STATUS-ONLY (codex r4 P1) and uses the follow-up
        // obligation lane's OWN predicate (codex r9 P1): only cancelled /
        // skipped / no_show children are dead — a 'rescheduled' child is
        // still an outstanding treatment there, and the WaveGuard coverage
        // TERMINAL list wrongly discarded it. 'completed' is excluded here
        // too: a finished child means nothing further is coming.
        const { FOLLOWUP_CHILD_INACTIVE_STATUSES } = require("./typed-followup-obligation");
        // Two separate questions (codex #3235 r11 P1):
        //   POSITION — does ANY non-dead child exist (canonical inactive
        //   list only: cancelled/skipped/no_show)? A COMPLETED child still
        //   proves this visit is not the series' last — a late-paid middle
        //   visit must not classify as final.
        //   OUTSTANDING — is a child still coming (non-dead AND not
        //   completed)? That decides first-visit ask vs stand-down.
        const isTrappingSeries = TRAPPING_MULTI_TREATMENT_KEYS.has(svc.service_key);
        const childQuery = (col, statuses) => db("scheduled_services")
          .where({ [col]: svc.id })
          .whereNotIn("status", statuses)
          .select("id", "status");
        // A linked child whose report declares 'Initial setup' is a NEW
        // series' opener with a stale/cross-series link (codex #3243 r20
        // P2) — it must not read as this series' structural child, or a
        // payment-deferred final would stand down as series_completed.
        const withoutNewSeries = async (rows) => {
          if (!isTrappingSeries || !rows.length) return rows;
          const kept = [];
          for (const r of rows) {
            if ((await this._declaredTrapVisitType({ scheduledServiceId: r.id })) === "initial") continue;
            kept.push(r);
          }
          return kept;
        };
        const liveStatuses = [...FOLLOWUP_CHILD_INACTIVE_STATUSES, "completed"];
        const liveChild = (await withoutNewSeries(await childQuery("followup_source_service_id", liveStatuses)))[0]
          || (await withoutNewSeries(await childQuery("parent_service_id", liveStatuses)))[0]
          || null;
        const anyChild = liveChild
          || (await withoutNewSeries(await childQuery("followup_source_service_id", FOLLOWUP_CHILD_INACTIVE_STATUSES)))[0]
          || (await withoutNewSeries(await childQuery("parent_service_id", FOLLOWUP_CHILD_INACTIVE_STATUSES)))[0]
          || null;
        // Trapping position resolves BEFORE the structural returns (codex
        // #3243 r3 P1): a program can mix linkage styles — a linked visit 2
        // with an unlinked booked visit 3, or an unlinked opener with a
        // linked child — and the child queries above only see LINKED
        // siblings. Line-scoped keys (the rodent return check has its own
        // catalog row, rodent_trapping_followup, so same-service matching
        // never sees the opener), premise-scoped JS-side via
        // trappingPremiseMatcher, window floored at 30 days (catalog
        // intervals are 1-7 days but a program's checks stretch across
        // weeks; a far-future booking is a new series).
        let trapPrior = null;
        let trapLaterLive = null;
        let trapLaterCompleted = null;
        let visitDeclaredInitial = false;
        let visitDeclaredType = null;
        let trapEngaged = false;
        let trapSeriesKeys = null;
        let trapInPremise = null;
        if (isTrappingSeries) {
          const intervalDays = Number(svc.follow_up_interval_days) > 0 ? Number(svc.follow_up_interval_days) : 15;
          const windowDays = trappingWindowDaysFor(svc.service_key, intervalDays);
          const { anchorStr, floorStr: windowFloor } = etDayWindow(svc.scheduled_date, windowDays);
          const ceilStr = new Date(Date.parse(`${anchorStr}T00:00:00Z`) + windowDays * 86400000)
            .toISOString().slice(0, 10);
          const seriesKeys = trappingSeriesKeysFor(svc.service_key);
          const inPremise = await trappingPremiseMatcher(customerId, svc);
          trapSeriesKeys = seriesKeys;
          trapInPremise = inPremise;
          const priorRows = await db("scheduled_services as ps")
            .leftJoin("services as psv", "ps.service_id", "psv.id")
            .where("ps.customer_id", customerId)
            .where("ps.status", "completed")
            .where("ps.id", "!=", svc.id)
            .where("ps.scheduled_date", "<", anchorStr)
            .where("ps.scheduled_date", ">=", windowFloor)
            .whereIn("psv.service_key", seriesKeys)
            .select("ps.id", "ps.property_id", "ps.service_address_line1", "ps.service_address_line2", "ps.service_address_city", "ps.service_address_zip");
          trapPrior = priorRows.find((r) => inPremise(r)) || null;
          const laterRows = await db("scheduled_services as fs")
            .leftJoin("services as fsv", "fs.service_id", "fsv.id")
            .where("fs.customer_id", customerId)
            .where("fs.id", "!=", svc.id)
            .where("fs.scheduled_date", ">", anchorStr)
            .where("fs.scheduled_date", "<=", ceilStr)
            .whereIn("fsv.service_key", seriesKeys)
            .select("fs.id", "fs.status", "fs.property_id", "fs.scheduled_date", "fs.window_start", "fs.created_at", "fs.parent_service_id", "fs.followup_source_service_id", "fsv.service_key as service_key", "fs.service_address_line1", "fs.service_address_line2", "fs.service_address_city", "fs.service_address_zip");
          // Same-day siblings (codex #3243 r5 P2: trap setup + same-day
          // capture/removal) are invisible to the date-only comparisons —
          // order them by appointment window (then created_at); an
          // indeterminate order contributes nothing.
          const sameDayRows = await db("scheduled_services as ds")
            .leftJoin("services as dsv", "ds.service_id", "dsv.id")
            .where("ds.customer_id", customerId)
            .where("ds.id", "!=", svc.id)
            .where("ds.scheduled_date", anchorStr)
            .whereIn("dsv.service_key", seriesKeys)
            .select("ds.id", "ds.status", "ds.property_id", "ds.scheduled_date", "ds.parent_service_id", "ds.followup_source_service_id", "dsv.service_key as service_key", "ds.service_address_line1", "ds.service_address_line2", "ds.service_address_city", "ds.service_address_zip", "ds.window_start", "ds.created_at");
          const sameDayInPremise = sameDayRows.filter((r) => inPremise(r));
          if (!trapPrior) {
            trapPrior = sameDayInPremise.find(
              (r) => r.status === "completed" && compareSameDayVisits(r, svc) < 0,
            ) || null;
          }
          const laterInPremise = [
            ...laterRows.filter((r) => inPremise(r)),
            ...sameDayInPremise.filter((r) => compareSameDayVisits(r, svc) > 0),
          ].filter((r) => !FOLLOWUP_CHILD_INACTIVE_STATUSES.includes(r.status));
          // A later DECLARED initial is a series boundary, not evidence
          // this series continues (codex #3243 r13 P2): a payment-deferred
          // old final must not read the new program's opener as its own
          // later visit. The boundary visit and everything at/after it are
          // the NEW series.
          const laterFlags = new Map();
          for (const r of laterInPremise) {
            const declaredType = await this._declaredTrapVisitType({ scheduledServiceId: r.id });
            // A still-booked future opener has no report to declare itself
            // yet (codex #3243 r18 P2) — at booking level, a fresh UNLINKED
            // base-SKU row is a new program's opener (checks ride the
            // generic followup SKU or linkage; wildlife stays report-based
            // because its checks share the base key). A report declaring a
            // follow-up outranks the heuristic.
            const boundary = declaredType === "initial"
              // Booking-only inference applies to LIVE rows only (codex
              // #3243 r19 P2) and to keys where a booking conclusively
              // means a new program (r23 P2 — a plain rodent_trapping
              // booking may be this program's own check): combo packages
              // and exclusion.
              || (declaredType == null
                && r.status !== "completed"
                && BOOKING_OPENER_KEYS.has(r.service_key)
                && !r.parent_service_id
                && !r.followup_source_service_id);
            laterFlags.set(r.id, boundary);
          }
          let boundedLater = laterInPremise;
          const laterDeclared = laterInPremise.filter((r) => laterFlags.get(r.id));
          if (laterDeclared.length) {
            // Same-date boundary ties break by appointment order (codex
            // #3243 r22 P2) — DB row order must not decide which opener
            // bounds the look-ahead.
            const earliestBoundary = laterDeclared.reduce((a, b) => {
              const dayA = etDayWindow(a.scheduled_date, 0).anchorStr;
              const dayB = etDayWindow(b.scheduled_date, 0).anchorStr;
              if (dayA !== dayB) return dayA <= dayB ? a : b;
              return compareSameDayVisits(b, a) < 0 ? b : a;
            });
            const bDay = etDayWindow(earliestBoundary.scheduled_date, 0).anchorStr;
            boundedLater = laterInPremise.filter((r) => {
              if (r.id === earliestBoundary.id) return false;
              const day = etDayWindow(r.scheduled_date, 0).anchorStr;
              if (day < bDay) return true;
              return day === bDay && compareSameDayVisits(r, earliestBoundary) < 0;
            });
          }
          trapLaterLive = boundedLater.find((r) => r.status !== "completed") || null;
          trapLaterCompleted = boundedLater.find((r) => r.status === "completed") || null;
          // A technician-declared initial setup outranks history inference
          // AND structural linkage (codex #3243 r10 P2 + r12 P2): a new
          // program starting inside the window of an old one — even one
          // wrongly linked to it — must not inherit its position.
          // trap_visit_type is REQUIRED on rodent_trapping reports and
          // frozen into the typed report snapshot.
          visitDeclaredType = await this._declaredTrapVisitType({ serviceRecordId, scheduledServiceId: svc.id });
          visitDeclaredInitial = visitDeclaredType === "initial";
          if (trapPrior && visitDeclaredInitial) {
            trapPrior = null;
          }
          // Series engagement, computed ONCE for every path that can
          // classify this visit final (codex #3243 r12 P1: linked finals
          // returned before the unlinked branch's check ran): a customer
          // who already responded to the series' first ask — private
          // rating, submit, or Google click — must not get three more
          // asks. Separate simple queries by design (no OR groups).
          if (trapPrior || svc.parent_service_id || svc.followup_source_service_id) {
            // strict: a swallowed walk failure here would read as "not
            // engaged" and over-send (codex #3243 r13 P1) — propagate to
            // the resolver's retry/plan_resolution_failed path instead.
            const seriesIds = await this._seriesExemptSequenceIds(customerId, { serviceRecordId, scheduledServiceId: svc.id, strict: true });
            trapEngaged = await this._seriesEngagement(seriesIds);
          }
        }
        // A declared initial never reads as a follow-up child — stale or
        // cross-service linkage must not demote the opener to middle/final
        // (codex #3243 r12 P2). Non-trapping visits are unaffected.
        const isFollowUpChild = !visitDeclaredInitial && !!(svc.parent_service_id || svc.followup_source_service_id);

        if (liveChild) {
          // Owner ruling 2026-12-04: multi-treatment / two-visit jobs wait
          // until after the final treatment (no Visit-1 review ask).
          return isFollowUpChild || trapPrior
            ? { skip: "multi_treatment_middle" }
            : { skip: "multi_treatment_wait_final" };
        }
        if (anyChild) {
          // Only COMPLETED children remain: the series moved past this visit
          // and the final visit carried (or will carry) the cadence — a late
          // enrollment here would just be an extra ask.
          return { skip: "series_completed" };
        }
        if (isFollowUpChild) {
          // Structurally the follow-up visit with nothing LINKED further —
          // but an unlinked later line visit still means the program is
          // ongoing (booked → middle) or already finished past this visit
          // (completed → the final carried the cadence).
          if (trapLaterLive) return { skip: "multi_treatment_middle" };
          if (trapLaterCompleted) return { skip: "series_completed" };
          // Engagement on the series' earlier asks stands the final down
          // here too (codex #3243 r12 P1 — linked finals bypassed the
          // unlinked branch's check).
          if (trapEngaged) return { skip: "series_engaged" };
          // The series is done; run the full cadence with the series-final
          // cap/cooldown exemption.
          return { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN, seriesFinal: true };
        }
        if (isTrappingSeries) {
          // Unlinked trapping position from line history (owner spec: one
          // ask after treatment 1, the 3-touch cadence after the final).
          // With a prior behind it, ANY non-dead later visit makes this a
          // middle check ('completed' counts: a late-paid middle enrollment
          // must not fire the cadence the real final carries). Without a
          // prior (payment-deferred FIRST visit), only a later COMPLETED
          // visit stands the ask down — a merely-booked later check keeps
          // the owner-spec first ask.
          if (trapPrior && (trapLaterLive || trapLaterCompleted)) return { skip: "multi_treatment_middle" };
          if (!trapPrior && trapLaterCompleted) return { skip: "series_completed" };
          // Opener engagement stands the final cadence down (codex #3243
          // r11 P1) — computed once in the hoisted block.
          if (trapPrior && trapEngaged) return { skip: "series_engaged" };
          // An explicit "Follow-up check" declaration is a position signal
          // too (codex #3243 r14 P2): when the window missed the real prior
          // (long gap, unrecoverable legacy history), the tech's own
          // declaration says this is NOT an opener — a booked later check
          // makes it a middle, otherwise it carries the final cadence
          // (the exemption walk simply finds nothing when the opener is
          // outside the window, so the cap counts normally).
          // The follow-up SKU is itself a position signal (codex #3243 r21
          // P2): a rodent_trapping_followup visit with no report yet (the
          // admin-completion-before-record path) is still a follow-up by
          // catalog definition — never a series opener.
          const positionalFollowup = visitDeclaredType === "followup"
            || (visitDeclaredType == null && GENERIC_TRAP_CHECK_KEYS.has(svc.service_key));
          if (!trapPrior && positionalFollowup) {
            if (trapLaterLive) return { skip: "multi_treatment_middle" };
            // The opener may sit beyond the position window (that is why
            // trapPrior is null) — recover the line's premise history over
            // the ask-cap horizon so a rated/clicked opener still stands
            // the cadence down (codex #3243 r15 P1).
            const w180 = etDayWindow(svc.scheduled_date, ASK_CAP_WINDOW_DAYS);
            const lineageRows = await db("scheduled_services as lp")
              .leftJoin("services as lpv", "lp.service_id", "lpv.id")
              .where("lp.customer_id", customerId)
              .where("lp.status", "completed")
              .where("lp.id", "!=", svc.id)
              .where("lp.scheduled_date", "<", w180.anchorStr)
              .where("lp.scheduled_date", ">=", w180.floorStr)
              .whereIn("lpv.service_key", trapSeriesKeys)
              .select("lp.id", "lp.scheduled_date", "lp.window_start", "lp.created_at", "lp.property_id", "lp.parent_service_id", "lp.followup_source_service_id", "lpv.service_key as service_key", "lp.service_address_line1", "lp.service_address_line2", "lp.service_address_city", "lp.service_address_zip");
            // Bounded at the nearest declared initial (codex #3243 r16 P2):
            // an OLDER program's engagement must not suppress the current
            // program's cadence — walk newest-first, stop at (and include)
            // the first declared opener.
            const lineageSorted = lineageRows
              .filter((r) => trapInPremise(r))
              .sort((a, b) => {
                const dayA = etDayWindow(a.scheduled_date, 0).anchorStr;
                const dayB = etDayWindow(b.scheduled_date, 0).anchorStr;
                // Newest first; same-date ties break by appointment order
                // (codex #3243 r23 P2) — DB row order must not let the old
                // program's final precede the opener boundary.
                if (dayA !== dayB) return dayB < dayA ? -1 : 1;
                return compareSameDayVisits(b, a) < 0 ? -1 : 1;
              });
            const lineageIds = [];
            for (const r of lineageSorted) {
              lineageIds.push(r.id);
              const t = await this._declaredTrapVisitType({ scheduledServiceId: r.id });
              // The nearest opener bounds the lineage (codex #3243 r19 P2,
              // narrowed by r20 P1): a declared initial, or an UNLINKED
              // visit of a type that genuinely CANNOT declare its position
              // (plain exclusion — its reports carry no trap_visit_type).
              // A report-less base rodent row may be a follow-up whose
              // report just doesn't exist yet — it never truncates the
              // walk toward the engaged opener.
              const boundary = t === "initial"
                || (t == null
                  && UNDECLARABLE_OPENER_KEYS.has(r.service_key)
                  && !r.parent_service_id
                  && !r.followup_source_service_id);
              if (boundary) break;
            }
            if (lineageIds.length) {
              const records = await db("service_records").whereIn("scheduled_service_id", lineageIds).select("id");
              const byRecord = records.length
                ? await db("review_sequences").whereIn("service_record_id", records.map((r) => r.id)).select("id")
                : [];
              const byVisit = await db("review_sequences").whereIn("scheduled_service_id", lineageIds).select("id");
              const seqIds = [...new Set([...byRecord, ...byVisit].map((r) => r.id))];
              if (await this._seriesEngagement(seqIds)) return { skip: "series_engaged" };
            }
            return { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN, seriesFinal: true };
          }
          return trapPrior
            ? { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN, seriesFinal: true }
            : { skip: "multi_treatment_wait_final" };
        }
        if (TWO_TREATMENT_PACKAGE_KEYS.has(svc.service_key)) {
          // Named two-treatment package with no child linkage — position in
          // the series comes from history: a completed same-service visit in
          // the window makes THIS the follow-up treatment (owner spec:
          // "the 3 after 2nd treatment"); none makes it the first.
          // Anchored to the COMPLETED VISIT's date, earlier visits only
          // (codex #3235 r10 P1): a payment-deferred enrollment runs at
          // payment time, so a now-relative window let a LATER treatment
          // make an earlier visit look final (and a late-paid final visit
          // look first).
          // Window = 2x the catalog's follow-up interval (fallback 30d),
          // not a flat 60d (codex #3235 r11 P1): a NEW package started 60
          // days after the previous one must not read as its follow-up —
          // real roach/bed-bug follow-ups run ~14 days.
          const intervalDays = Number(svc.follow_up_interval_days) > 0 ? Number(svc.follow_up_interval_days) : 15;
          const windowDays = Math.min(60, intervalDays * 2);
          const { anchorStr, floorStr: windowFloor } = etDayWindow(svc.scheduled_date, windowDays);
          const prior = await db("scheduled_services")
            .where({ customer_id: customerId, service_id: svc.service_id, status: "completed" })
            .where("id", "!=", svc.id)
            .where("scheduled_date", "<", anchorStr)
            .where("scheduled_date", ">=", windowFloor)
            .first();
          return prior
            ? { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN, seriesFinal: true }
            : { skip: "multi_treatment_wait_final" };
        }
        if (svc.is_recurring === true) {
          return { plan: OUTREACH.RECURRING_SEQUENCE_PLAN };
        }
      }

      // No visit link (or a non-recurring visit): a customer with LIVE
      // recurring coverage still gets the single-ask treatment — the
      // relationship is ongoing, so asks spread across visits instead of
      // bursting (same live-coverage shape as reserviceLanesForCustomer,
      // but family-agnostic: mosquito/termite plans are recurring too).
      const { TERMINAL_STATUSES } = require("./waveguard-existing-services");
      const liveRecurring = await db("scheduled_services")
        .where({ customer_id: customerId, is_recurring: true })
        // IS DISTINCT FROM, not != — legacy rows carry NULL is_callback and
        // `whereNot(col, true)` would drop them with it.
        .whereRaw("is_callback IS DISTINCT FROM true")
        .whereNotIn("status", TERMINAL_STATUSES)
        .where("scheduled_date", ">=", etDateString())
        .first();
      if (liveRecurring) return { plan: OUTREACH.RECURRING_SEQUENCE_PLAN };

      return { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN };
    } catch (err) {
      // Explicit failure (codex #3235 r10 P1): defaulting here made a
      // transient lookup error indistinguishable from a real one-time
      // classification — dropping seriesFinal at final-treatment enrollment
      // (cooldown rejection) or overwriting a correct persisted plan at the
      // first-send re-resolve. Callers decide: enrollment skips (the
      // invoice-paid trigger naturally retries), the runner keeps the
      // enrolled plan.
      // One internal retry (codex #3235 r11 P1): the paid-invoice trigger
      // is one-shot — the processed webhook never re-fires — so a transient
      // blip here would otherwise permanently lose the deferred cadence.
      if (_attempt < 1) {
        await new Promise((r) => setTimeout(r, 250));
        return this._resolveSequencePlanBase({ customerId, serviceRecordId, scheduledServiceId, _attempt: _attempt + 1 });
      }
      logger.warn(`[review] plan resolution failed (customerId=${customerId}): ${err.message}`);
      return { error: true };
    }
  },

  /**
   * Post-service enrollment — the single entry point every "service is done,
   * ask for a review" trigger (dispatch completion, schedule completion,
   * invoice send/paid, Stripe paid webhook) funnels through.
   *
   * GATE_REVIEW_SEQUENCES on  → start the multi-touch cadence (Day 0 SMS at
   *   the smart send window → Day 3 weekday SMS → Day 4 email). Idempotent
   *   per customer (one active sequence), capped 3 asks / rolling 180 days,
   *   30-day cooldown, all the per-customer suppressions.
   * GATE_REVIEW_SEQUENCES off → the legacy single scheduled ask
   *   (ReviewService.create), byte-for-byte the pre-rollout behavior.
   *
   * Never throws — auto callers (webhooks, completion flows) must not fail
   * their own transaction over a review ask.
   */
  async enrollPostService({
    customerId,
    serviceRecordId = null,
    scheduledServiceId = null,
    serviceType = null,
    serviceDate = null,
    techName = null,
    technicianId = null,
    completedAt = null,
    // delayMinutes = an EXPLICIT operator/config choice (completion panel
    // timing selector, invoice scheduled_review_delay_minutes) — honored in
    // BOTH modes. legacyDelayMinutes = a caller's historical hardcoded
    // default — applied only on the legacy path so cadence mode can use the
    // smart send window instead (Codex P2, r2).
    delayMinutes,
    legacyDelayMinutes,
    triggeredBy = "auto",
    // Completion panel "Customer asked for the link": { by, at, source }.
    // Recorded on the sequence; the ask still goes at the next cadence tick.
    customerRequested = null,
    // What happened to the report text ({ status: 'sent'|'paid', at }).
    reportTextAnchor = null, isBackfill,
    askContext, firstTouchAtOverride, customReviewDelayDays, reviewChannel, reviewFollowupCount,
  }) {
    // Tap pause (owner 2026-11-02, reviews audit D3): a customer who tapped a tracked
    // review link in the last 180 days gets no automatic ask, in either mode. A link the customer
    // asked for (completion panel, or the visit record for a combined visit) still goes. A failed
    // lookup asks nothing now and reads as a passing failure, so a recovery path (the payment, the
    // packet sweep) can try again.
    if (triggeredBy === "auto" && !customerRequested) {
      let tapPaused;
      try {
        tapPaused = await ClickGuard.tapPauseActive(customerId)
          && !await ClickGuard.customerAskedForLink({ serviceRecordId });
      } catch (err) {
        logger.warn(`[review] tap-pause lookup failed (customerId=${customerId}): ${err.message}`);
        return { started: false, reason: "error" };
      }
      if (tapPaused) {
        logger.info(`[review] Post-service cadence skipped (customerId=${customerId} reason=tap_pause)`);
        return { started: false, reason: "tap_pause" };
      }
    }
    const { isEnabled } = require("../config/feature-gates");
    if (!isEnabled("reviewSequences")) {
      // GATE_REVIEW_ASK_RESULTS_VISIT: the automatic legacy ask follows the same rule.
      if (triggeredBy === "auto") {
        const resultsSkip = await resultsVisitSkipFor({ customerId, serviceRecordId, scheduledServiceId, customerRequested });
        if (resultsSkip) {
          logger.info(`[review] Post-service ask skipped (customerId=${customerId} reason=${resultsSkip})`);
          return { started: false, reason: resultsSkip };
        }
      }
      // Cadence mode only: this legacy path uses delayMinutes / legacyDelayMinutes.
      return this.create({
        customerId,
        serviceRecordId,
        triggeredBy,
        // A caller's historical default (120) or an explicit operator delay.
        delayMinutes: delayMinutes !== undefined && delayMinutes !== null ? delayMinutes : legacyDelayMinutes,
        techName,
        serviceType,
        serviceDate,
        technicianId,
      });
    }
    try {
      let svcType = serviceType;
      let tName = techName;
      if ((!svcType || !tName) && serviceRecordId) {
        const sr = await db("service_records")
          .where({ "service_records.id": serviceRecordId })
          .leftJoin("technicians", "service_records.technician_id", "technicians.id")
          .select("service_records.service_type", "technicians.name as tech_name")
          .first()
          .catch(() => null);
        svcType = svcType || sr?.service_type || null;
        tName = tName || sr?.tech_name || null;
      }
      // Owner already asked this customer by hand → the cadence stands down.
      if (await this.manualReviewAskSentRecently(customerId, { includeReservations: false })) {
        logger.info(`[review] Post-service cadence skipped (customerId=${customerId} reason=manual_ask_recent)`);
        return { started: false, reason: "manual_ask_recent" };
      }
      // Per-type cadence plan (recurring = one ask, one-time = full cadence, multi-treatment = final).
      const { customOverride, effectiveAskContext } = persistTimingOverrideContext({ firstTouchAtOverride, customReviewDelayDays, delayMinutes, askContext });
      const resolved = await this.resolveSequencePlanForEnrollment({ customerId, serviceRecordId, scheduledServiceId, customerRequested, customOverride, askContext: effectiveAskContext, completedAt });
      if (resolved.error) {
        // Fail toward FEWER sends: enrolling on a guessed plan risks a
        // 3-touch cadence where one ask (or none) was owed. The payment/
        // completion triggers re-attempt enrollment naturally.
        logger.warn(`[review] Post-service cadence skipped (customerId=${customerId} reason=plan_resolution_failed)`);
        return { started: false, reason: "plan_resolution_failed" };
      }
      if (resolved.skip) {
        logger.info(`[review] Post-service cadence skipped (customerId=${customerId} reason=${resolved.skip})`);
        return { started: false, reason: resolved.skip };
      }
      const composerSvc = require("./post-visit-followup");
      const effectivePlan = composerSvc.applyComposerPlanOverrides(resolved.plan, { reviewChannel, reviewFollowupCount });
      const { firstTouchAt, timingReason } = resolvePostServiceFirstTouch({ delayMinutes, firstTouchAtOverride, customReviewDelayDays, reportTextAnchor, completedAt, svcType, plan: effectivePlan, isBackfill });
      const result = await this.startReviewSequence({
        customerId, serviceRecordId, scheduledServiceId, serviceType: svcType, techName: tName,
        startedBy: "post_service",
        firstTouchAt,
        plan: effectivePlan,
        seriesFinal: resolved.seriesFinal === true,
        customerRequested: customerRequested || null,
        askContext: composerSvc.mergeComposerAskContext(effectiveAskContext, { reviewChannel, reviewFollowupCount }),
        decision: sequenceDecision({
          reason: customerRequested ? "customer_requested" : timingReason,
          plannedAt: firstTouchAt,
          nextEvalAt: firstTouchAt,
        }),
      });
      if (result?.started) {
        logger.info(
          `[review] Post-service cadence enrolled (customerId=${customerId} sequenceId=${result.sequence?.id} firstTouch=${firstTouchAt.toISOString()})`,
        );
      } else {
        logger.info(
          `[review] Post-service cadence skipped (customerId=${customerId} reason=${result?.reason || "unknown"})`,
        );
      }
      return result;
    } catch (err) {
      logger.error(`[review] Post-service cadence enroll failed (customerId=${customerId} errType=${err?.name || "Error"}): ${err.message}`);
      return { started: false, reason: "error" };
    }
  },

  // Anchor for the completion enrollment: what became of the record's report
  // text. Null on a failed lookup or when no confirmable text left (the smart
  // window then applies).
  async reportTextAnchorForRecord(serviceRecordId) {
    if (!serviceRecordId) return null;
    try {
      const row = await db("service_records").where({ id: serviceRecordId }).first("structured_notes");
      return reportTextAnchorFromNotes(structuredNotesObject(row?.structured_notes));
    } catch (err) {
      logger.warn(`[review] report anchor lookup failed (serviceRecordId=${serviceRecordId}): ${err.message}`);
      return null;
    }
  },

  // For a report the send window held for the morning: enrollment kept the
  // smart window (no confirmable text yet). When the held report's replay is
  // accepted as a TEXT, the untouched Day-0 ask still planned on that window
  // is re-planned to 10 minutes from now, in one conditional write: earlier
  // when its window was later, later when its window was sooner (the
  // 10-minute floor after a delayed replay). A row the runner has claimed
  // (next_run_at NULL) is skipped; a re-run (finalize-only retry) finds the
  // row already 'after_report' and does nothing. The channel is the replay's
  // own (first pass) or read from the accepted provider id (a Twilio SMS/MMS
  // SID; an App push has none), so crash recovery still applies it. Anything
  // unconfirmed — the App, no provider proof, cadences off, an explicit or
  // customer-requested timing, a decision another deferral rewrote — leaves
  // the smart window. Never throws.
  // When an untouched Day-0 post-service smart-window ask may go, given its
  // own held report: still queued (completionSmsStatus 'deferred') -> re-check
  // in 5 minutes; delivered under 10 minutes ago
  // (completionSmsDeferredDeliveredAt, stamped by the replay's finalize) ->
  // 10 minutes after that delivery. This is the 10-minute floor from the
  // runner's side, so it holds even before (or without) the replay's
  // pullAskAfterHeldReport. Null otherwise. Bounded at 24 hours from
  // enrollment; a failed read never holds (the ask keeps today's behavior).
  async _heldReportQueuedRetryAt(seq) {
    const payFailUntil = await paymentFailedDeferUntil(seq);
    if (payFailUntil) return payFailUntil;
    if (!isHeldReportCandidate(seq)) return null;
    try {
      const row = await db("service_records").where({ id: seq.service_record_id }).first("structured_notes");
      const notes = structuredNotesObject(row?.structured_notes);
      if (notes.completionSmsStatus === "deferred") return new Date(Date.now() + 5 * 60000);
      // An App replay (sentSmsChannel 'push') is not a report text: the ask
      // keeps its smart window. An unknown channel keeps the floor.
      if (notes.sentSmsChannel === "push") return null;
      const readyMs = new Date(notes.completionSmsDeferredDeliveredAt || NaN).getTime() + REVIEW_AFTER_REPORT_DELAY_MINUTES * 60000;
      return readyMs > Date.now() ? new Date(readyMs) : null;
    } catch (err) {
      logger.warn(`[review] held-report check failed (sequenceId=${seq.id}): ${err.message}`);
      return null;
    }
  },

  // The channel a held report's replay went out on: the replay's own (first
  // pass), else 'sms' when the accepted provider id is a Twilio SMS/MMS SID (an
  // App push has none), else undefined (unknown).
  heldReportReplayChannel({ channel = null, providerMessageId = null } = {}) {
    if (channel) return channel;
    return /^(SM|MM)[0-9a-f]{32}$/i.test(String(providerMessageId || "")) ? "sms" : undefined;
  },

  async pullAskAfterHeldReport(serviceRecordId, { channel = null, deliveredAt = Date.now() } = {}) {
    if (!serviceRecordId || !["sms", "mms"].includes(channel)) return { pulled: 0 };
    try {
      if (!require("../config/feature-gates").isEnabled("reviewSequences")) return { pulled: 0 };
      const pending = () => db("review_sequences")
        .where({ service_record_id: serviceRecordId, status: "active", current_step: 0, touches_sent: 0, started_by: "post_service" })
        .whereNull("customer_requested")
        .whereRaw("decision ->> 'reason' = 'smart_window'")
        .whereNotNull("next_run_at");
      const rows = await pending().select("id", "customer_id");
      let pulled = 0;
      for (const row of rows) {
        // The customer's send lock, the one _runSequenceStep holds while it
        // sends: the re-plan and a send never interleave. A held lock means
        // that ask is being sent right now; it is left alone.
        // 10 minutes after the delivery (a recovered finalize passes the stored
        // acceptance time), never in the past.
        const dueAt = new Date(Math.max(Date.now(), new Date(deliveredAt).getTime() + REVIEW_AFTER_REPORT_DELAY_MINUTES * 60000));
        const result = await runExclusive(`review-send:${row.customer_id}`, () => pending().where({ id: row.id })
          .update({ next_run_at: dueAt, decision: sequenceDecision({ reason: "after_report", plannedAt: dueAt, nextEvalAt: dueAt }), updated_at: new Date() }), { recordHealth: false });
        if (!wasLockSkipped(result)) pulled += Number(result) || 0;
      }
      return { pulled };
    } catch (err) {
      logger.warn(`[review] held-report pull failed (serviceRecordId=${serviceRecordId}): ${err.message}`);
      return { pulled: 0 };
    }
  },

  // The same anchor for a combined visit (visit-completion-packets): its
  // completion_sms effect. Enrollment there runs only once the delivery legs
  // are sent or suppressed, so a 'sent' effect anchors the ask to that text; a
  // suppressed or missing one keeps the smart window.
  async reportTextAnchorForVisit(visitId, database = db) {
    if (!visitId) return null;
    try {
      // A summary held by quiet hours counts too: its 8 AM replay is a plain
      // text (deferSummarySms queues SMS, no App routing), and this enrollment
      // waits until that leg is sent, so the ask goes 10 minutes after it (or
      // after the payment, when an unpaid invoice held the enrollment: the
      // summary is a confirmed text either way).
      const effect = await database("visit_effects").where({ visit_id: visitId, effect_type: "completion_sms" }).first("status", "sent_at");
      return effect?.status === "sent" ? { status: "sent", at: effect.sent_at || new Date() } : null;
    } catch (err) {
      logger.warn(`[review] visit report anchor lookup failed (visitId=${visitId}): ${err.message}`);
      return null;
    }
  },

  /**
   * Post-PAYMENT enrollment for a COMPLETION invoice (has service_record_id)
   * whose review ask was deferred at delivery (unpaid-invoice hold). Shared
   * by the Stripe paid webhook and the admin record-payment path so an
   * off-Stripe settlement (cash/check/Zelle) still triggers the ask
   * (Codex P2, r2). Honors the completion's stored requestReview intent and
   * visit outcome. Standalone invoices are NOT handled here — they enrolled
   * at delivery. Never throws.
   */
  async enrollForPaidInvoice(invoice, { source = "invoice_paid" } = {}) {
    try {
      // Webhooks pass a narrow projection. Resolve omitted ownership before
      // considering the representative service record's review preferences.
      const Packets = require('./visit-completion-packets');
      // trigger 'payment': a combined visit that already asked after its summary
      // gets no second ask from the payment.
      const packetResult = invoice?.id && invoice.visit_completion_packet_id === undefined
        ? await Packets.enrollVisitCompletionReviewForInvoice(invoice.id, db, { trigger: "payment" })
        : (invoice?.visit_completion_packet_id ? await Packets.enrollVisitCompletionReview(invoice.visit_completion_packet_id, db, { trigger: "payment" }) : null);
      if (packetResult) return packetResult;
      if (!invoice?.customer_id || !invoice?.service_record_id) {
        return { enrolled: false, reason: "not_completion_invoice" };
      }
      const label = invoice.invoice_number || invoice.id;
      const serviceRecord = await db("service_records")
        .where({ id: invoice.service_record_id })
        .select("structured_notes")
        .first();
      let notes = serviceRecord?.structured_notes || {};
      if (typeof notes === "string") {
        try { notes = JSON.parse(notes); } catch { notes = {}; }
      }
      // Review ask at the visit (owner 2026-11-01): this visit's completion made its review ask after the
      // report text (started, or a final skip), paid or not, so a payment never starts another. A visit
      // with no such marker (no visit-time ask, a passing failure, completed before the switch, or the
      // payment came first) keeps this ask; the per-record dedupe keeps it to one.
      if (notes.reviewAskedAtVisit === true) {
        logger.info(`[review] Skipping paid-invoice review request for invoice ${label} (${source}): asked at the visit`);
        return { enrolled: false, reason: "asked_at_visit" };
      }
      if (notes.requestReview === false) {
        logger.info(`[review] Skipping paid-invoice review request for invoice ${label} (${source}): completion opted out`);
        return { enrolled: false, reason: "completion_opted_out" };
      }
      if (notes.visitOutcome && notes.visitOutcome !== "completed") {
        logger.info(`[review] Skipping paid-invoice review request for invoice ${label} (${source}): visit outcome ${notes.visitOutcome}`);
        return { enrolled: false, reason: "visit_outcome" };
      }
      const delayMinutes = this.completionReviewDelay(notes);
      // A report text that went out at completion went long before this payment,
      // so the ask is due 10 minutes after it; any other report keeps the smart
      // window from the payment.
      const reportTextAnchor = reportTextAnchorFromNotes(notes, { atPayment: true });
      // Legacy create() dedupes by service_record_id; the cadence path
      // dedupes per service record too (startReviewSequence) on top of the
      // active-sequence + cap/cooldown guards — safe under webhook retries
      // and double-clicked payment forms alike.
      const result = await this.enrollPostService({
        customerId: invoice.customer_id,
        serviceRecordId: invoice.service_record_id,
        triggeredBy: "auto",
        delayMinutes,
        legacyDelayMinutes: LEGACY_REVIEW_DELAY_MINUTES,
        ...(reportTextAnchor ? { reportTextAnchor } : {}),
        customerRequested: notes.customerRequestedReview && typeof notes.customerRequestedReview === "object"
          ? notes.customerRequestedReview
          : null,
        ...require('./post-visit-followup').reviewEnrollOverrides(notes),
      });
      // Honest outcome (codex #3235 r11 P1): the paid webhook is one-shot,
      // so a swallowed plan_resolution_failed here would silently lose the
      // deferred ask — after the resolver's internal retry, surface it loud.
      if (result?.started === false && result?.reason === "plan_resolution_failed") {
        logger.error(`[review] Paid-invoice enrollment LOST to plan-resolution failure after retry (invoiceId=${invoice?.id} source=${source}) — enroll manually from the reviews admin if the ask is still wanted`);
        return { enrolled: false, reason: "plan_resolution_failed", result };
      }
      return { enrolled: true, result };
    } catch (err) {
      logger.error(`[review] Paid-invoice enrollment failed (invoiceId=${invoice?.id} source=${source}): ${err.message}`);
      return { enrolled: false, reason: "error" };
    }
  },

  /**
   * Verified non-sendable parking for approved-phone-drift refusals
   * (pre-push r17/r18 P1). Returns true ONLY when the row is CONFIRMED
   * unable to send: deleted, or re-read in a status sendSMS refuses.
   * Callers word their refusal by this verdict — never claiming a parking
   * that did not verifiably happen.
   */
  async _parkRequestVerified(requestId, { preferDelete = false } = {}) {
    if (preferDelete) {
      try {
        const n = await db("review_requests").where({ id: requestId }).del();
        if (n > 0) return true;
      } catch (delErr) {
        logger.error(`[review] drift-cleanup delete failed (requestId=${requestId}) — suppressing instead: ${delErr.message}`);
      }
    }
    try {
      const n = await db("review_requests").where({ id: requestId }).update({ status: "suppressed" });
      if (n > 0) return true;
    } catch (supErr) {
      logger.error(`[review] drift-cleanup suppress failed (requestId=${requestId}): ${supErr.message}`);
    }
    // Last resort: verify by re-read — a missing row, or one already in a
    // status sendSMS refuses, is non-sendable even though our writes missed.
    try {
      const row = await db("review_requests").where({ id: requestId }).first("id", "status");
      return !row || ["suppressed", "failed", "deferred"].includes(String(row.status));
    } catch (readErr) {
      logger.error(`[review] drift-cleanup verification read failed (requestId=${requestId}) — treating as NOT parked: ${readErr.message}`);
      return false;
    }
  },

  /**
   * The 3-day rule at the shared sender (codex #4141 r2): a legacy queued
   * ask (two completions for one customer create separate pending rows) or
   * a retried row must not land inside 72 h of another delivered ask —
   * including a staff-sent one with no request row. Returns the deferred
   * outcome after pushing scheduled_for out, or null when the send may
   * proceed. An unavailable lookup holds 30 min (fail closed). Asks only: a
   * private no-link check-in (resolution_check / satisfaction_confirm)
   * retrying through here is a support message. The hold is only real once
   * scheduled_for is stored (codex #4141 r5 P1): an immediate row has
   * scheduled_for = null and processScheduled never selects a null
   * schedule, so a failed write propagates instead of reporting a queued
   * send no job would pick up.
   */
  async _askSpacingHold(request) {
    if (!OUTREACH.isAskTemplate(request.template_key)) return null;
    const requestId = request.id;
    try {
      const lastAsk = await lastDeliveredAskAt(request.customer_id, { excludeRequestId: requestId });
      const manualAt = await this.manualReviewAskSentRecently(request.customer_id, {
        since: new Date(Date.now() - ASK_SPACING_MS), failClosed: true, returnAt: true,
      });
      const anchorMs = Math.max(lastAsk ? lastAsk.getTime() : 0, manualAt ? manualAt.getTime() : 0);
      if (!anchorMs || Date.now() - anchorMs >= ASK_SPACING_MS) return null;
      const holdUntil = new Date(anchorMs + ASK_SPACING_MS);
      const stored = await db("review_requests").where({ id: requestId, status: "pending" }).update({ scheduled_for: holdUntil });
      if (!stored) throw new Error(`3-day rule hold could not be stored (requestId=${requestId})`);
      logger.info(`[review] Held request for the 3-day rule (requestId=${requestId} until=${holdUntil.toISOString()})`);
      return { deferred: "spacing", nextAllowedAt: holdUntil };
    } catch (err) {
      const retryAt = new Date(Date.now() + 30 * 60 * 1000);
      try {
        const stored = await db("review_requests").where({ id: requestId, status: "pending" }).update({ scheduled_for: retryAt });
        if (!stored) throw new Error("pending request was lost");
      } catch (retryErr) {
        throw Object.assign(
          new Error(`3-day rule lookup failed and the retry could not be stored (requestId=${requestId})`),
          { cause: retryErr, code: REVIEW_RETRY_PERSISTENCE_FAILED },
        );
      }
      logger.warn(`[review] 3-day rule lookup failed, holding request (requestId=${requestId}): ${err.message}`);
      return { deferred: "spacing_lookup_unavailable", nextAllowedAt: retryAt };
    }
  },

  /**
   * Send the review request SMS.
   */
  async sendSMS(requestId, { expectedPhone = null, freshCreate = false } = {}) {
    const request = await db("review_requests")
      .where({ id: requestId })
      .first();
    if (!request || request.sms_sent_at) return;
    // Don't send a row that was taken out of the pending queue after this id was
    // batched by processScheduled — e.g. a cadence start that superseded this
    // queued ask (sets status='suppressed'), or a failed/deferred row. Re-reading
    // status here closes the race so the customer doesn't get the old ask AND the
    // cadence's Day-0 touch.
    if (["suppressed", "failed", "deferred"].includes(request.status)) return;
    // An earlier attempt can have been ACCEPTED by the provider and then
    // failed to stamp this row; that path promotes its reservation to 'sent'
    // as the durable evidence (codex #4331 P1). Every retry owner —
    // processScheduled, a tech resend — reaches the provider through here, so
    // this is the one place that evidence has to be reconciled. The ask
    // already went out: repair the row and refuse, rather than text the
    // customer a second time once the reservation ages past the spacing
    // window and the row looks due again.
    const delivered = await reviewAskDeliveryEvidence(requestId, request.customer_id);
    if (delivered) {
      await db("review_requests").where({ id: requestId, status: "pending" })
        .update({ sms_sent_at: delivered.created_at || new Date(), status: "sent" })
        .catch((err) => logger.warn(`[review] unrecorded-ask repair failed (requestId=${requestId}): ${err.message}`));
      logger.warn(`[review] ask already delivered on an earlier attempt — resend refused (requestId=${requestId})`);
      return { refused: "already_delivered" };
    }

    const customer = await db("customers")
      .where({ id: request.customer_id })
      .first();
    // Suppress retired yearly asks, soft-deleted customers, and already-reviewed flags before sending.
    const suppressReason = preSendSuppressionReason(request, customer);
    if (suppressReason) {
      await db("review_requests").where({ id: requestId }).update({
        status: "suppressed",
      });
      // PII: ID-only per AGENTS.md.
      logger.info(
        `[review] Suppressed request (customerId=${request.customer_id} requestId=${requestId} reason=${suppressReason})`,
      );
      return suppressReason === "yearly_removed" ? { refused: "yearly_removed" } : undefined;
    }
    // Send-time guard (services/review-click-guard.js): the customer already
    // tapped a tracked review link since this ask's visit (or since it was
    // queued). Every caller holds the review-send lock.
    if (OUTREACH.isAskTemplate(request.template_key) && await ClickGuard.askSuppressedByClick(request)) {
      await db("review_requests").where({ id: requestId }).update({ status: "suppressed" });
      logger.info(`[review] Suppressed request (customerId=${request.customer_id} requestId=${requestId} reason=review_link_clicked)`);
      return { refused: "review_link_clicked" };
    }
    // Tap pause: a queued AUTOMATIC ask (one queued before the switch, or in legacy mode)
    // stands down after a tap in the last 180 days, whatever visit it answered. Staff asks go.
    if (OUTREACH.isAskTemplate(request.template_key) && await ClickGuard.tapPauseForRequest(request)) {
      await db("review_requests").where({ id: requestId }).update({ status: "suppressed" });
      logger.info(`[review] Suppressed request (customerId=${request.customer_id} requestId=${requestId} reason=tap_pause)`);
      return { refused: "review_link_clicked" };
    }
    // A pending automatic ask whose combined-visit summary is parked as
    // uncertain is removed, exactly as the parking operation does; the
    // coordinator re-creates it when the summary settles. A manual ask
    // (its trigger, copy, channel and timing are the operator's, and the
    // recovery cannot rebuild them) waits instead.
    if (request.service_record_id && await require("./visit-completion-summary").visitSummaryUncertainForRecord(request.service_record_id)) {
      const Summary = require("./visit-completion-summary");
      if (Summary.PACKET_OWNED_REVIEW_TRIGGERS.includes(request.triggered_by)) {
        // `pending` ONLY (local audit on r29): this preflight holds no send
        // claim, and a `sending` row is another sender's durable marker — one
        // that may already have reached the provider. Deleting it here would
        // let its sent bookkeeping move zero rows and the recovery re-create
        // and re-send an ask the customer already has. A claimed row is
        // parked by its own sender, at the provider boundary.
        const parked = Number(await db("review_requests").where({ id: requestId, status: "pending" }).del().catch(() => 0));
        logger.info(`[review] Parked request (requestId=${requestId} reason=visit_summary_bounced parked=${parked})`);
      } else {
        await db("review_requests").where({ id: requestId, status: "pending" })
          .update({ scheduled_for: new Date(Date.now() + 30 * 60 * 1000) }).catch(() => {});
        logger.info(`[review] Deferred manual request (requestId=${requestId} reason=visit_summary_bounced)`);
      }
      return;
    }
    // Route to the service beneficiary (see services/customer-contact.js) —
    // falls back to the billing phone when no service contact is configured.
    const { resolveServiceContactSmsRecipient } = require("./recipient-optin");
    const contact = await resolveServiceContactSmsRecipient(customer);
    // W0B pinned recipient at the FINAL recipient read (GH r14 P1): an
    // operator-confirmed card promised a specific number, and this reload
    // re-resolves the recipient — a phone changed between the card's
    // preflight and here must suppress, never send the irreversible SMS to
    // a number the operator did not approve. Only in-process confirmed
    // sends pass expectedPhone; the scheduler's deferred batch does not.
    // A customer with NO recipient any more is drift too (codex #4156 r1 P1):
    // the operator approved a number; there is none now. Refusing here
    // (instead of falling to the suppression below) keeps the fresh-create
    // path deleting its row and the resend path parking its row, so the
    // scheduler cannot later text a number added meanwhile without the pin.
    // The pin outlives the in-process attempt (codex #4156 r3 P1): a row the
    // 3-day rule holds for up to 72 h is re-sent by processScheduled with no
    // expectedPhone, so the approved number is read back from the row.
    const pin = expectedPhone || request.approved_phone || null;
    if (pin && String(contact.phone || "") !== String(pin)) {
      // No row mutation here (pre-push r15 P1): the caller decides — the
      // fresh-create path DELETES its just-created row (so the scheduler
      // can never later send it to the unapproved number and the 30-day
      // cooldown reads never count a request that never happened); the
      // pending-unsent resend path leaves the pre-existing row exactly as
      // it was.
      logger.info(`[review] Refused send (requestId=${requestId} reason=approved-phone-drift)`);
      return { refused: "approved_phone_drift" };
    }
    // The pinned-recipient check above runs BEFORE any branch that leaves the
    // row queued (codex #4141 r4 P1): a spacing hold that returned first left a
    // drifted number for processScheduled to text without the pin.
    if (expectedPhone && request.approved_phone !== expectedPhone) {
      // A failed pin must also park an already scheduled, unpinned row.
      try {
        const pinned = await db("review_requests").where({ id: requestId, status: "pending" }).update({ approved_phone: expectedPhone });
        if (!pinned) throw new Error("Approved review recipient could not be stored");
      } catch (err) {
        const parked = await this._parkRequestVerified(requestId);
        throw Object.assign(new Error(parked
          ? "Approved review recipient could not be stored — nothing was sent, and the queued ask was parked."
          : "Approved review recipient could not be stored — nothing was sent, BUT parking the queued ask FAILED. Check the review queue now."),
        { cause: err, statusCode: 503, code: "approved_phone_persistence_failed" });
      }
    }
    if (!contact.phone) {
      // No consented SMS recipient (e.g. unstamped contact phone and no
      // primary phone): mark the row so the scheduler's 20-row batch can't
      // be starved by the same unsendable rows every run (#2955 r3). Before
      // the spacing hold (codex #4156 r3 P2): a hold would leave the row
      // pending for a phone added later to revive.
      await db("review_requests").where({ id: requestId }).update({ status: "suppressed" }).catch(() => {});
      logger.info(`[review] Suppressed request (requestId=${requestId} reason=no-consented-sms-recipient)`);
      return;
    }
    // The 3-day rule at the shared sender (codex #4141 r2) — asks only; the
    // hold leaves the row pending with scheduled_for pushed out.
    const spacingHold = await this._askSpacingHold(request);
    if (spacingHold) return spacingHold;

    // A never-sent ask may have waited through a long history outage. Renew
    // its expired token before dispatch, so the queued retry cannot text a
    // link that /rate already rejects. A changed/claimed row cannot renew.
    if (request.expires_at && new Date(request.expires_at).getTime() <= Date.now()) {
      const expiresAt = new Date(Date.now() + 14 * 86400000);
      const renewed = await db("review_requests").where({ id: request.id, status: "pending" })
        .whereNull("sms_sent_at").update({ expires_at: expiresAt });
      if (!renewed) return { refused: "request_changed" };
      request.expires_at = expiresAt;
    }
    const reviewUrl = await buildReviewUrl(request, customer.id);
    const techName = request.tech_name || "Our team";
    // Outreach-template renders (custom_body / template_key) resolve the tech
    // exactly as sendOutreachTouch did on the first attempt (codex #4139 r1):
    // first name only for {tech}, and {sender} = "<tech> with Waves" from the
    // record, else the company — a quiet-hours retry must not re-sign a
    // Day-0 ask as "Our team with Waves" or a full name past the segment
    // budget. The canonical sms_templates path below keeps its own tech_name.
    const outreachTechFirst = firstNameFrom(request.tech_name) || null;
    const outreachVars = {
      tech: outreachTechFirst || TECH_FALLBACK_SMS,
      sender: outreachTechFirst ? `${outreachTechFirst} with Waves` : OUTREACH.SENDER_FALLBACK,
    };

    // Body source priority so a deferred/retried send keeps the operator's
    // approved copy instead of reverting:
    //   1. custom_body — the operator's edited message (persisted on the row).
    //   2. template_key — the chosen outreach template (manual or cadence touch).
    //   3. canonical sms_templates.review_request.
    // If none resolves, requeue.
    let body = null;
    // Set true only when body renders from the canonical sms_templates
    // 'review_request' row below — custom_body (operator-edited) and
    // outreachTpl (the code-defined review-outreach-templates.js registry,
    // a separate system from sms_templates) are not sms_templates renders,
    // so their sends carry no templateKey (never guessed).
    let usedCanonicalReviewTemplate = false;
    const outreachTpl = request.template_key
      ? OUTREACH.getOutreachTemplate(request.template_key)
      : null;
    if (request.custom_body) {
      // Whether to guarantee the /rate link is based on the STORED template, not
      // "custom body ⇒ ask" — otherwise an edited no-link check-in (e.g.
      // resolution_check / satisfaction_confirm) would retry as a review ask
      // with a Google link appended. A pure custom body with no known template
      // is treated as an ask. For a no-link template, review_url is forced empty
      // so any {review_url} the operator left in the edited copy renders to
      // nothing (the cap was skipped for this template).
      const customIsNoLink = !!(outreachTpl && !outreachTpl.body.includes("{review_url}"));
      const customRequiresLink = !customIsNoLink && (outreachTpl ? outreachTpl.body.includes("{review_url}") : true);
      body = OUTREACH.renderOutreachBody(
        request.custom_body,
        {
          first: firstNameFrom(contact.name) || customer.first_name || "",
          ...outreachVars,
          service_type: request.service_type || "service",
          review_url: customIsNoLink ? "" : reviewUrl,
        },
        { requireLink: customRequiresLink },
      );
    } else if (outreachTpl) {
      body = OUTREACH.renderOutreachBody(
        outreachTpl.body,
        {
          first: firstNameFrom(contact.name) || customer.first_name || "",
          ...outreachVars,
          service_type: request.service_type || "service",
          review_url: reviewUrl,
        },
        { requireLink: outreachTpl.body.includes("{review_url}") },
      );
    } else {
      try {
        const tpl = require("../routes/admin-sms-templates");
        body = await tpl.getTemplate("review_request", {
          first_name: firstNameFrom(contact.name) || customer.first_name || "",
          review_url: reviewUrl,
          tech_name: techName,
          // {reservice_line} EXPAND half (reservice-link.js): '' unless both
          // re-service gates are on and the plan grants a lane. Must be
          // supplied before the token lands in the body — an unsupplied key
          // suppresses the whole send.
          reservice_line: await require("./reservice-link").reserviceLineForCustomer(customer.id),
        });
        usedCanonicalReviewTemplate = !!body;
      } catch {
        /* template lookup failed → null */
      }
    }
    if (!body) {
      const retryAt = await retryReviewRequestAfterTemplateMiss(requestId);
      logger.info(
        `[review] review_request template missing/disabled — requestId=${requestId} requeued for ${retryAt.toISOString()}`,
      );
      return { deferred: "template_retry", nextAllowedAt: retryAt };
    }

    // Routed through the customer-message middleware so consent /
    // suppression / identity / voice / segment checks all apply, and
    // every attempt lands in messaging_audit_log.
    //
    // Per the prompt-hardening pass that landed in #522, review-request
    // eligibility lives in the upstream candidate-finder (no open
    // complaint, no unresolved billing, opted in, no recent ask in
    // cooldown). Here we just make sure the channel is permitted at
    // send time — sms_enabled, suppression list, segment count, no
    // emoji / customer voice policy.
    let result = null;
    let reservation = null;
    let providerStarted = false;
    let deliveryOutcome = null;
    // The pending row is the only durable in-flight marker, and it stays
    // DUE through the provider call. Fence it BEFORE the call: push
    // scheduled_for past the ask-spacing window while status stays
    // 'pending'. Every definitive branch below rewrites scheduled_for or
    // status, so the fence only survives when THAT write fails after an
    // accepted or uncertain handoff — and then it keeps processScheduled
    // from resending a text the customer may already hold (codex #4338
    // P1, round 4). A fence that cannot be stored refuses the send: nothing
    // left, so the due row retries on its own. The mock/knex row object is
    // captured before the fence so the definitive writes restore it.
    const fencedFrom = request.scheduled_for || null;
    // Filled in by the handoff with the claim this attempt took, and cleared
    // when this attempt releases it.
    const sendClaim = {};
    // Post-send bookkeeping writes go through this (local audit on r45): once
    // this attempt no longer owns the claim, another worker can hold the row
    // in `sending` with a provider request running, and an id-only update
    // would overwrite that claim — duplicate outreach, or lost delivery
    // bookkeeping. A row this attempt still owns is matched either way.
    const ownLegacyRow = () => {
      const q = db("review_requests").where({ id: requestId });
      return sendClaim.marked ? q : q.whereNot("status", "sending");
    };
    let fenced = 0;
    try {
      fenced = await db("review_requests").where({ id: requestId, status: "pending" })
        .update({ scheduled_for: new Date(Date.now() + ASK_HISTORY.ASK_SPACING_MS) });
    } catch (fenceErr) {
      logger.warn(`[review] pre-send fence failed (requestId=${requestId} errType=${fenceErr?.name || "Error"})`);
    }
    if (!fenced) return { refused: "send_fence_unstored" };

    try {
      const {
        sendCustomerMessage,
      } = require("./messaging/send-customer-message");
      if (OUTREACH.isAskTemplate(request.template_key)) {
        // Enrollment may supersede this ask after the earlier row read.
        // The row lock from this conditional update must remain held until
        // the reservation insert commits. Otherwise supersedeQueuedAsks can
        // run between the check and insert, suppress this row, and the
        // provider call below still sends the now-superseded ask.
        try {
          reservation = await reserveSendableReviewSms({ request, to: contact.phone, body });
        } catch (stateErr) {
          // A transient DB blip here (nothing has reached the provider yet)
          // must not stand on the pre-send fence above: that fence already
          // pushed scheduled_for 72h out, so returning now with no repair
          // parks a never-sent ask for three days — it reads as "recently
          // asked" when nothing was sent (codex #4331 P1). Retry once, and
          // only on a second failure restore scheduled_for to what it was
          // before the fence so the due row is picked up again immediately.
          logger.warn(`[review] send-state reservation failed, retrying once (requestId=${requestId} errType=${stateErr?.name || "Error"})`);
          try {
            reservation = await reserveSendableReviewSms({ request, to: contact.phone, body });
          } catch (retryErr) {
            logger.error(`[review] send-state reservation LOST after retry (requestId=${requestId} errType=${retryErr?.name || "Error"})`);
            if (freshCreate) {
              // fencedFrom is null here by construction (an immediate-send
              // fresh row is created with scheduled_for=null) — there is no
              // due date to restore, so a returned refusal would leave the
              // row unpickable forever. Throw through _createGated's own
              // persistence-failure cleanup instead (GitHub #4331 P1,
              // structural pass, finding 1).
              throw Object.assign(
                new Error(`Review ask reservation could not be stored (requestId=${requestId})`),
                { cause: retryErr, code: REVIEW_RESERVATION_PERSISTENCE_FAILED },
              );
            }
            try {
              await db("review_requests").where({ id: requestId, status: "pending" }).update({ scheduled_for: fencedFrom });
            } catch (unfenceErr) {
              logger.error(`[review] could not restore pre-send fence after reservation failure (requestId=${requestId} errType=${unfenceErr?.name || "Error"})`);
            }
            return { refused: "send_state_unverified" };
          }
        }
        if (!reservation) return { refused: "request_not_sendable" };
      }
      providerStarted = true;
      try {
        result = await sendCustomerMessage({
          to: contact.phone,
          body,
          channel: "sms",
          audience: "customer",
          purpose: "review_request",
          customerId: customer.id,
          identityTrustLevel: reviewSmsTrust(contact),
          entryPoint: "review_request_send",
          metadata: {
            review_request_id: requestId,
            ...(usedCanonicalReviewTemplate ? { templateKey: "review_request" } : {}),
          },
          preDispatchCheck: () => this._visitSummaryPreDispatch(request.service_record_id),
          withSmsHandoff: (dispatch) => require("./visit-completion-summary").reviewSendThroughSummaryHandoff(request.service_record_id, dispatch, undefined, { requestId, claimRef: sendClaim }),
        });
      } catch (err) {
        if (!err?.providerOutcome) throw err;
        result = err.providerOutcome;
      }
      deliveryOutcome = result?.deliveryOutcome;
      const sentinel = require("./sms-auto-send").suppressedSendSentinel(result);
      if (sentinel) {
        await releaseUnsentReservation({ requestId, customerId: request.customer_id });
        reservation = null;
        await ownLegacyRow().update({ status: "suppressed", scheduled_for: fencedFrom });
        return { blocked: true, code: result.code || sentinel };
      }
      if (deliveryOutcome === "accepted") {
        const stamped = await stampWithRetry(
          () => db("review_requests").where({ id: requestId }).update({
            sms_sent_at: new Date(), status: "sent",
            scheduled_for: fencedFrom,
          }),
          `SMS sent stamp (requestId=${requestId})`,
        );
        if (!stamped) {
          // The text WAS accepted but the row could not record it. Leaving
          // the reservation 'sending' makes it decay: the 72-hour sweep
          // expires an unresolved reservation by design, and processScheduled
          // then finds this row still pending and sends the same ask again
          // (codex #4331 P1). Definite acceptance must not decay like
          // uncertainty, so promote the reservation to 'sent' instead — a
          // resolved reservation is never swept, however old, and review-ask
          // history reads it as real delivery evidence. It is a different
          // table from the one that just failed, so it is a real second
          // chance; when it fails too the reservation stays as it was.
          await promoteReviewSmsReservation({ reservation });
          return { sent: true, unrecorded: true };
        }
        await releaseUnsentReservation({ requestId, customerId: request.customer_id });
        reservation = null;
        // PII: ID-only per AGENTS.md.
        logger.info(
          `[review] SMS sent (customerId=${customer.id} requestId=${requestId} auditLogId=${result.auditLogId || "n/a"})`,
        );
      } else if (result.code === "REVIEW_CLAIM_LOST") {
        // Another sender owns this ask's durable claim (Codex #4311 r29 P1).
        // Nothing here may touch the row — a suppression, deferral or park
        // written now would land on the owner's marker, and that owner may
        // already have reached the provider.
        logger.warn(`[review] SMS handoff found the claim taken by another sender (requestId=${requestId}) — leaving the row to its owner`);
        await releaseUnsentReservation({ requestId, customerId: request.customer_id });
        return { sent: false, claimLost: true, reason: "review_claim_lost", requestId };
      } else if (result.deliveryOutcome === "not_sent"
        && !["VISIT_SUMMARY_UNCERTAIN", "VISIT_SUMMARY_STATE_UNAVAILABLE", "REVIEW_CLAIM_LOST"].includes(result.code)) {
        // Proven unsent: release THIS SENDER'S claim — named by the exact
        // token the handoff took (local audit) — so the ordinary
        // deferral/failure bookkeeping below can move the row. A `not_sent`
        // that came from a validator BEFORE the handoff ran took no claim at
        // all, and the `sending` row it would otherwise have reset belongs to
        // another sender.
        if (sendClaim.marked) {
          await db("review_requests").where({ id: requestId, status: "sending", claimed_at: sendClaim.claimedAt })
            .update({ status: "pending", claimed_at: null })
            .catch((releaseErr) => logger.error(`[review] releasing a proven-unsent SMS claim failed (requestId=${requestId}): ${releaseErr.message}`));
          sendClaim.marked = false;
        }
      }
      if (deliveryOutcome === "accepted") { /* handled above */ } else if (!["VISIT_SUMMARY_UNCERTAIN", "VISIT_SUMMARY_STATE_UNAVAILABLE", "REVIEW_CLAIM_LOST"].includes(result.code)
        && await this._providerOutcomeUnknown(requestId)) {
        // The same ambiguity the outreach path fences (audit P1): the Twilio
        // adapter reports provider errors as `sent: false` rather than
        // raising, and a durable row the handoff left `sending` means the
        // request WAS made and its response was lost. The deferral below
        // would reset it to `pending` and send a second ask on top of a
        // delivered one, so the claim stays standing for
        // reconcileStrandedSends to prove or release. The two summary codes
        // are excluded because the park below owns those rows — the same
        // split the outreach path makes, where the summary verdict is read
        // before this check.
        logger.error(`[review] SMS outcome unknown after a returned provider failure (requestId=${requestId} code=${result.code || "none"})`);
        return { sent: false, uncertain: true, reason: "provider_uncertain", requestId };
      } else if (isExplicitlyUncertainOutcome(result)) {
        // The provider handoff crossed the SDK boundary with no
        // definitive accept/reject (no SID, or an error thrown after
        // acceptance) — the customer may already hold this ask. Hold the
        // row out of the ordinary retry sweep instead of scheduling an
        // automatic resend, which could duplicate a text that already
        // landed (codex #4338 P1).
        const retryAt = reservation
          ? new Date(reservation.reservedAt.getTime() + ASK_SPACING_MS)
          : null;
        try {
          await ownLegacyRow().update(reservation
            ? { status: "pending", scheduled_for: retryAt }
            : { status: "deferred", scheduled_for: fencedFrom });
        } catch (bookErr) {
          // The provider outcome is known (uncertain) regardless of
          // whether this write landed — never let a bookkeeping failure
          // here fall into the OUTER catch's generic 5-minute retry,
          // which would risk a duplicate text over an outcome already
          // known to be ambiguous (codex #4338 P1, round 3). The row is
          // still fenced 72h out by the pre-send write above (round 4).
          logger.error(
            `[review] SMS uncertain-status bookkeeping failed (customerId=${customer.id} requestId=${requestId} errType=${bookErr?.name || "Error"})`,
          );
        }
        logger.error(
          `[review] SMS outcome UNCERTAIN (customerId=${customer.id} requestId=${requestId} auditLogId=${result.auditLogId || "n/a"} code=${result.code}) — held, not retried automatically`,
        );
        return { deferred: "provider_uncertain", nextAllowedAt: retryAt };
      } else if (result.blocked && result.code === "VISIT_SUMMARY_UNCERTAIN") {
        // Parked with its summary — decided BEFORE the generic retry branch
        // (local audit): the summary codes carry `retryable: true`, so
        // retryAtForDeferredSend would claim them first and reset the row to
        // pending unconditionally, requeueing an ask another worker may
        // already have sent.
        await this._parkAskAtProviderBoundary(request);
        await releaseUnsentReservation({ requestId, customerId: request.customer_id });
        return { deferred: "summary_uncertain", nextAllowedAt: null };
      } else if (result.blocked && result.code === "VISIT_SUMMARY_STATE_UNAVAILABLE") {
        const retryAt = new Date(Date.now() + 30 * 60 * 1000);
        await this._deferAskForUnavailableSummary({ id: requestId }, retryAt);
        await releaseUnsentReservation({ requestId, customerId: request.customer_id });
        logger.info(`[review] SMS deferred: summary state unavailable (requestId=${requestId}) (queued for retry at ${retryAt.toISOString()})`);
        return { deferred: "summary_unavailable", nextAllowedAt: retryAt };

      } else {
        if (reservation && deliveryOutcome !== "not_sent") {
          const retryAt = new Date(reservation.reservedAt.getTime() + ASK_SPACING_MS);
          await db("review_requests").where({ id: requestId }).update({
            status: "pending",
            scheduled_for: retryAt,
          });
          logger.warn(`[review] SMS delivery uncertain; reservation held (customerId=${customer.id} requestId=${requestId})`);
          return { deferred: "provider_uncertain", nextAllowedAt: retryAt };
        }
        await releaseUnsentReservation({ requestId, customerId: request.customer_id });
        reservation = null;
        const deferredRetryAt = retryAtForDeferredSend(result);
        if (deferredRetryAt) {
          // codex #4331 P1 (structural pass, finding 3) / codex #4333 P1
          // (GitHub round, "serialize failed-send retirement with cadence
          // enrollment"): supersedeQueuedAsks deliberately left this row
          // alone WHILE its reservation stood — on the assumption the
          // in-flight attempt would resolve one way or the other. A
          // definitive not_sent proves it did not reach the customer, but a
          // cadence can have enrolled THIS customer during the attempt and
          // already queued its own Day-0 touch. An unlocked read-then-write
          // recheck here is itself racy: supersedeQueuedAsks takes a FOR
          // UPDATE lock on this exact row before suppressing it, and an
          // enrollment landing in the gap between this function's own read
          // (activeSeq) and write (requeue) could flip the row to
          // 'suppressed' and then have this write silently overwrite it
          // back to 'pending', requeuing the obsolete ask alongside the
          // cadence's own touch. Take the SAME row lock supersedeQueuedAsks
          // honours, inside one transaction, so the two can never
          // interleave on this row — AND condition every write in here on
          // status still being 'pending' at write time, which is what
          // actually closes the race (the lock alone only helps once both
          // sides take it; the conditional WHERE is correct even if a
          // caller elsewhere still doesn't).
          let outcome;
          try {
            outcome = await db.transaction(async (trx) => {
              await trx("review_requests").where({ id: requestId }).forUpdate().first("id");
              let activeSeq = null;
              if (OUTREACH.isAskTemplate(request.template_key) && require("../config/feature-gates").isEnabled("reviewSequences")) {
                activeSeq = await trx("review_sequences")
                  .where({ customer_id: request.customer_id, status: "active" }).first("id");
              }
              if (activeSeq) {
                const suppressed = await trx("review_requests")
                  .where({ id: requestId, status: "pending" }).update({ status: "suppressed" });
                return suppressed ? { supersededBy: activeSeq.id } : { alreadyHandled: true };
              }
              const requeued = await trx("review_requests")
                .where({ id: requestId, status: "pending" })
                .update({ status: "pending", scheduled_for: deferredRetryAt });
              return requeued ? { requeued: true } : { alreadyHandled: true };
            });
          } catch (lockErr) {
            // Fail safe, not fail closed: the lock/transaction itself is
            // what's unavailable here, not the send outcome — a due row
            // that goes unretried is worse than a best-effort requeue
            // without the lock's protection. But the fallback exists for
            // the SAME reason the locked write is conditional (codex #4333
            // P1, GitHub round): if a concurrent cadence enrollment's own
            // supersedeQueuedAsks suppressed this row WHILE the transaction
            // above was failing, an unconditional write here would revive
            // the obsolete ask right alongside the cadence's own touch —
            // the exact bug this whole recheck exists to prevent. Mirror
            // the locked path's own condition instead of dropping it just
            // because the lock itself didn't come through.
            logger.warn(`[review] cadence-retirement recheck failed (requestId=${requestId} errType=${lockErr?.name || "Error"}) — requeuing without the recheck`);
            const requeued = await db("review_requests")
              .where({ id: requestId, status: "pending" })
              .update({ status: "pending", scheduled_for: deferredRetryAt });
            outcome = requeued ? { requeued: true } : { alreadyHandled: true };
          }
          if (outcome.supersededBy) {
            logger.info(`[review] Suppressed a proven-unsent ask superseded by an active cadence (requestId=${requestId} sequenceId=${outcome.supersededBy})`);
            return { sent: false, failed: "superseded_by_cadence" };
          }
          if (outcome.alreadyHandled) {
            // A concurrent writer (almost certainly this same cadence-
            // supersede race) already moved the row off 'pending' between
            // our own read and write — leave it exactly as they left it.
            logger.info(`[review] Proven-unsent ask already moved by a concurrent writer before the retirement recheck (requestId=${requestId})`);
            return { sent: false, failed: "superseded_by_cadence" };
          }
          logger.info(
            `[review] SMS DEFERRED (customerId=${customer.id} requestId=${requestId} auditLogId=${result.auditLogId || "n/a"} code=${result.code}) (queued for retry at ${deferredRetryAt.toISOString()})`,
          );
          // Callers (create() → /tech-trigger) report a queued text as not
          // sent — every retry-scheduling branch returns this shape
          // (codex #4141 r3 P2, r5 P2).
          return { deferred: result.code === "QUIET_HOURS_HOLD" ? "send_window" : "provider_retry", nextAllowedAt: deferredRetryAt };
        } else if (result.blocked && result.code === "CONSENT_LOOKUP_FAILED") {
          // Transient lookup failure inside the wrapper (DB error during
          // consent validation). Distinct code from NO_CONSENT_RECORD;
          // treat like a provider failure — re-queue for the cron rather
          // than permanently suppress. Codex P1 round-2 on PR #545:
          // NO_CONSENT_RECORD and CONSENT_LOOKUP_FAILED used to share the
          // same code, which silently dropped legitimate review requests
          // during DB blips.
          const retryAt = new Date(Date.now() + 5 * 60 * 1000);
          await ownLegacyRow().update({
            scheduled_for: retryAt,
          });
          // PII: ID + code only. result.reason can include recipient phone
          // or message body when upstream provider/guard error strings
          // propagate; full failure context lives on messaging_audit_log
          // keyed on auditLogId.
          logger.error(
            `[review] SMS WRAPPER LOOKUP FAILED (customerId=${customer.id} requestId=${requestId} auditLogId=${result.auditLogId || "n/a"} code=${result.code}) (queued for retry at ${retryAt.toISOString()})`,
          );
          return { deferred: "provider_retry", nextAllowedAt: retryAt };
        } else if (result.blocked) {
          // True wrapper-policy block (opt-out, suppression, emoji, price
          // leak, segment cap, identity, NO_CONSENT_RECORD). Mark
          // suppressed so processScheduled() — which only picks rows with
          // status='pending' — stops retrying. The request row stays for
          // audit history; the audit_log row captures the block reason.
          await ownLegacyRow().update({
            status: "suppressed",
          });
          // PII: ID + code only — see WRAPPER LOOKUP FAILED above for why
          // result.reason is dropped from log lines.
          logger.warn(
            `[review] SMS BLOCKED (customerId=${customer.id} requestId=${requestId} auditLogId=${result.auditLogId || "n/a"} code=${result.code})`,
          );
          return { blocked: true, code: result.code || null };
        } else {
          // Provider failure (Twilio/network). Mark for retry: keep
          // status='pending' AND set scheduled_for=now+5min so
          // processScheduled() (which selects status='pending' AND
          // scheduled_for <= now()) picks it up on its next tick.
          //
          // Codex P1 on the redo PR #545: just leaving status='pending'
          // wasn't enough for tech-triggered requests, which are created
          // with scheduled_for=null and sent immediately. processScheduled
          // does whereNotNull('scheduled_for'), so a null-scheduled_for
          // pending row would never retry — silently dropping legitimate
          // review requests on a Twilio blip. Setting scheduled_for moves
          // the row into the cron's retry queue regardless of how it was
          // originally created.
          const retryAt = new Date(Date.now() + 5 * 60 * 1000);
          await ownLegacyRow().update({
            scheduled_for: retryAt,
          });
          // PII: ID + code only — see WRAPPER LOOKUP FAILED above for why
          // result.reason is dropped from log lines.
          logger.error(
            `[review] SMS PROVIDER FAILURE (customerId=${customer.id} requestId=${requestId} auditLogId=${result.auditLogId || "n/a"} code=${result.code}) (queued for retry at ${retryAt.toISOString()})`,
          );
          return { deferred: "provider_retry", nextAllowedAt: retryAt };
        }
      }
    } catch (err) {
      // A freshCreate reservation-persistence failure never reached the
      // provider (providerStarted is still false) — it must propagate all
      // the way to _createGated's own cleanup catch, not be reinterpreted
      // as an ambiguous post-provider outcome by the generic handling below.
      if (err?.code === REVIEW_RESERVATION_PERSISTENCE_FAILED) throw err;
      // The canonical wrapper attaches providerOutcome to throws. A legacy or
      // unexpected throw after the provider boundary is still ambiguous, so
      // retain the reservation and hold the retry for the full ask spacing.
      //
      // A throw here can ALSO land AFTER the provider handoff (an audit-
      // persistence failure post-accept) — sendCustomerMessage attaches
      // err.providerOutcome with what actually happened on the wire (the
      // composer's convention). A sent outcome must never fall into the
      // blind 5-minute retry below, or the customer risks a duplicate text
      // (codex #4338 P1): it resolves the reservation (ask templates) and
      // stamps the row sent exactly like the non-thrown accepted path,
      // regardless of template — reservation release is a no-op when no
      // reservation was taken. An explicitly-uncertain outcome for a
      // NON-ask template gets the same park-out-of-the-retry-sweep
      // treatment as the non-thrown uncertain guard above; an ask
      // template's uncertain (or otherwise unresolved) outcome instead
      // falls through to the reservation-retaining hold below — releasing
      // its reservation on an ambiguous outcome risks a duplicate text.
      const providerOutcome = err?.providerOutcome || null;
      if (providerOutcome?.sent === true) {
        try {
          await db("review_requests").where({ id: requestId }).update({
            sms_sent_at: new Date(),
            status: "sent",
            scheduled_for: fencedFrom,
          });
          await releaseUnsentReservation({ requestId, customerId: request.customer_id });
          reservation = null;
          logger.error(
            `[review] SMS accepted but its audit write failed (requestId=${requestId} errType=${err?.name || "Error"})`,
          );
        } catch (dbErr) {
          await promoteReviewSmsReservation({ reservation });
          logger.error(
            `[review] SMS accepted, audit write AND status update both failed (requestId=${requestId} errType=${err?.name || "Error"} dbErrType=${dbErr?.name || "Error"})`,
          );
          return { sent: true, unrecorded: true };
        }
        return { sent: true };
      }
      if (isExplicitlyUncertainOutcome(providerOutcome)) {
        // A row still `sending` belongs to the reconciliation (local audit on
        // r39): moving it to `deferred` strands it for good — processScheduled
        // takes only `pending` rows and reconcileStrandedSends only `sending`
        // ones, so later delivery evidence could never recover the ask. The
        // same claim-state check the returned-failure path makes.
        if (await this._providerOutcomeUnknown(requestId)) {
          logger.error(
            `[review] SMS outcome UNCERTAIN after a thrown post-handoff error (requestId=${requestId} errType=${err?.name || "Error"}) — the claim stays for the stranded-send reconciliation`,
          );
          return;
        }

        const retryAt = reservation
          ? new Date(reservation.reservedAt.getTime() + ASK_SPACING_MS)
          : null;
        try {
          await ownLegacyRow().update(reservation
            ? { status: "pending", scheduled_for: retryAt }
            : { status: "deferred", scheduled_for: fencedFrom });
        } catch (dbErr) {
          logger.error(
            `[review] SMS uncertain AND status update failed (requestId=${requestId} errType=${err?.name || "Error"} dbErrType=${dbErr?.name || "Error"})`,
          );
        }
        logger.error(
          `[review] SMS outcome UNCERTAIN after a thrown post-handoff error (requestId=${requestId} errType=${err?.name || "Error"}) — held, not retried automatically`,
        );
        return { deferred: "provider_uncertain", nextAllowedAt: retryAt };
      }
      // Same retry contract on an ordinary thrown exception (network down,
      // failure before the provider handoff, etc.), and for an ask
      // template's ambiguous post-handoff outcome (reservation still
      // held): re-queue for the cron, or retain the reservation for the
      // full ask spacing, rather than leave the row stranded.
      try {
        if (deliveryOutcome === "accepted") {
          // codex #4331 P1 (structural pass, finding 5): every sibling
          // accepted-but-stamp-failed branch promotes the reservation to
          // 'sent' durable evidence before returning unrecorded — this one
          // didn't, leaving it 'sending' to decay on the 72h sweep despite
          // the ask having actually gone out.
          await promoteReviewSmsReservation({ reservation });
          logger.error(`[review] accepted SMS delivery stamp failed (requestId=${requestId} errType=${err?.name || "Error"})`);
          return { sent: true, unrecorded: true };
        }
        const uncertain = !!reservation && (deliveryOutcome === "uncertain" || (providerStarted && !deliveryOutcome));
        const retryAt = uncertain
          ? new Date(reservation.reservedAt.getTime() + ASK_SPACING_MS)
          : new Date(Date.now() + 5 * 60 * 1000);
        if (!uncertain) await releaseUnsentReservation({ requestId, customerId: request.customer_id });
        await db("review_requests").where({ id: requestId }).update({
          scheduled_for: retryAt,
        });
        // PII: log error class only. err.message can include Twilio
        // request bodies / phone numbers since the wrapper internally
        // calls services that surface the raw destination in their
        // error strings. Audit row (when reached) holds full context.
        logger.error(
          `[review] SMS dispatch threw — queued for retry at ${retryAt.toISOString()} (requestId=${requestId} errType=${err?.name || "Error"})`,
        );
        return { deferred: uncertain ? "provider_uncertain" : "provider_retry", nextAllowedAt: retryAt };
      } catch (dbErr) {
        // Last resort — couldn't even update the row. Log error classes
        // only for both failures (same PII reasoning). Reported as not
        // sent AND not queued so no caller claims it will go automatically.
        logger.error(
          `[review] SMS failed AND retry-queue update failed (requestId=${requestId} sendErrType=${err?.name || "Error"} dbErrType=${dbErr?.name || "Error"})`,
        );
        return { sent: false, failed: "send_failed_unqueued" };
      }
    }
    return { sent: true };
  },

  /**
   * Create a review-request row and return the (shortened) review URL
   * without sending its own SMS. Used when the completion flow wants to
   * bundle the review link into the service-complete SMS so the customer
   * gets a single message instead of two.
   *
   * Leaves sms_sent_at empty until the outer completion-SMS caller confirms
   * delivery. Failed/blocked completion SMS attempts suppress the inline row
   * so it does not look delivered or become eligible for a follow-up.
   *
   * @returns {{ url: string, requestId: string, token: string }|null}
   * shortened review URL metadata, or null when the caller should skip the suffix.
   */
  /**
   * armSafetyNet: the dispatch completion-SMS caller keeps the +120min
   * safety-net send (the completion SMS is already committed, so the ask
   * must not be lost to a delivery hiccup). Composer mints pass false —
   * the row is created UNSCHEDULED and only ever becomes "sent" when the
   * operator's own send carries it (markInlineDelivered), so an abandoned
   * draft can never auto-text the customer two hours later.
   */
  async createInline({ customerId, serviceRecordId, armSafetyNet = true }) {
    const customer = await db("customers").where({ id: customerId }).first();
    if (!customer) return null;
    // CSR flagged this customer as already-reviewed — caller treats null
    // as "skip the review suffix" so the completion SMS goes out clean.
    if (customer.has_left_google_review) return null;
    // GATE_REVIEW_ASK_RESULTS_VISIT: no link rides the completion text before the results visit.
    if (serviceRecordId && await resultsVisitSkipFor({ customerId, serviceRecordId })) return null;

    const consent = await this.reviewSmsAllowedNow(customerId);
    if (!consent.allowed) {
      if (consent.reason === "prefs_unavailable") {
        logger.warn(`[review] Inline request skipped; prefs lookup failed (customerId=${customerId})`);
      }
      return null;
    }

    // Composer mints (unscheduled, no service record) reuse an existing
    // pending unscheduled row for the customer: checkUnscheduledAskGates's
    // already_queued arm only sees rows with a scheduled_for (they "will
    // send automatically" — an unscheduled row won't), so without reuse a
    // second tab or session could mint a second live token for the same
    // customer. Reuse returns the SAME token, so there is only ever one.
    // 'sending' rows count too: that's a live pre-provider claim (or a
    // stranded one) — minting a fresh token during that window would let a
    // second ask ride past the claim gate; reusing it hands back the same
    // token, whose send the claim gate then serializes.
    if (!serviceRecordId && !armSafetyNet) {
      const existing = await db("review_requests")
        .where({ customer_id: customerId, triggered_by: "auto_inline" })
        .whereIn("status", ["pending", "sending"])
        .whereNull("sms_sent_at")
        .whereNull("scheduled_for")
        .whereNull("service_record_id")
        .orderBy("created_at", "desc")
        .first();
      if (existing) {
        const url = await buildReviewUrl(existing, customerId);
        return { url, requestId: existing.id, token: existing.token };
      }
    }

    // Reuse an existing request for this service so we don't stack tokens.
    if (serviceRecordId) {
      const existing = await db("review_requests")
        .where({ service_record_id: serviceRecordId })
        .first();
      if (existing) {
        if (
          existing.sms_sent_at ||
          String(existing.status || "").toLowerCase() !== "pending"
        ) {
          return null;
        }
        const url = await buildReviewUrl(existing, customerId);
        return { url, requestId: existing.id, token: existing.token };
      }
    }

    let techName = null,
      serviceType = null,
      serviceDate = null,
      technicianId = null;
    if (serviceRecordId) {
      const sr = await db("service_records")
        .where({ "service_records.id": serviceRecordId })
        .leftJoin(
          "technicians",
          "service_records.technician_id",
          "technicians.id",
        )
        .select("service_records.*", "technicians.name as tech_name")
        .first();
      if (sr) {
        techName = sr.tech_name;
        serviceType = sr.service_type;
        serviceDate = sr.service_date;
        technicianId = sr.technician_id;

        // Same scheduled_services fallback used in create() — keep both
        // paths in lockstep so the auto_inline trigger doesn't end up
        // with a null technician_id when create() would have resolved
        // one.
        if (!technicianId && sr.scheduled_service_id) {
          const ss = await db("scheduled_services")
            .where({ "scheduled_services.id": sr.scheduled_service_id })
            .leftJoin(
              "technicians",
              "scheduled_services.technician_id",
              "technicians.id",
            )
            .select(
              "scheduled_services.technician_id",
              "technicians.name as tech_name",
            )
            .first();
          if (ss?.technician_id) {
            technicianId = ss.technician_id;
            techName = techName || ss.tech_name || null;
          }
        }
      }
    }

    const token = generateToken();
    const [request] = await db("review_requests")
      .insert({
        token,
        customer_id: customerId,
        service_record_id: serviceRecordId,
        technician_id: technicianId,
        tech_name: techName,
        service_type: serviceType,
        service_date: serviceDate,
        triggered_by: "auto_inline",
        scheduled_for: armSafetyNet ? new Date(Date.now() + 120 * 60000) : null,
        sms_sent_at: null,
        status: "pending",
      })
      .returning("*");

    // PII: ID-only per AGENTS.md.
    logger.info(
      `[review] Created inline request (customerId=${customer.id} requestId=${request.id} bundled-with=completion_sms)`,
    );

    const url = await buildReviewUrl(request, customerId);
    return { url, requestId: request.id, token: request.token };
  },

  /**
   * Composer "Both" channel (owner ruling 2026-09-03): after the operator's
   * text carrying an inline ask has REALLY sent, email the same ask — same
   * row, same token, same link — so the customer gets it on both channels
   * and the cap/cooldown count ONE ask (getDeliveredAskStats counts rows,
   * not channels). Never mints a row and never touches `status` (the SMS
   * leg owns it); on a real send it stamps `sent_at` once. Consent is the
   * email half of sendOutreachTouch's rules: no prefs row, review_request
   * off, or email_enabled off refuses; a prefs read failure fails CLOSED.
   * Returns { sent, reason } — never throws.
   */
  /**
   * The most recent composer-texted BOTH ask whose email leg is still owed
   * (status 'sent', sms_sent_at within the 30-day cooldown, sent_at null,
   * email_leg_owed_at set). Quick Links → Email after a Both whose email
   * leg failed lands here: the cooldown would refuse a fresh ask, so the
   * caller re-attempts the SAME row's email copy instead — idempotent per
   * row (GH Codex #3856 r7). email_leg_owed_at is the persisted evidence
   * the ask requested an email leg — a Text-only composer ask or a
   * completion-SMS ask never matches — and it is cleared once the email
   * MAY have reached the provider, so an uncertain leg is never re-sent
   * blindly (r8 P1/P2).
   */
  async findInlineAwaitingEmail(customerId) {
    if (!customerId) return null;
    const since = new Date(Date.now() - INLINE_EMAIL_RETRY_WINDOW_MS);
    // Anchored on the claim stamp (email_leg_owed_at = claimed_at of the
    // Both claim): present on every candidate, set seconds before the text.
    // Candidates are the TEXTED rows (sms_sent_at — whatever lifecycle
    // status the customer's opening / rating moved them to since; r16 P2)
    // plus stranded claims still in 'sending'.
    const row = await db("review_requests")
      .where({ customer_id: customerId, triggered_by: "auto_inline" })
      .where((q) => q.whereNotNull("sms_sent_at").orWhere({ status: "sending" }))
      .whereNotIn("status", INLINE_RETRY_TERMINAL_STATUSES)
      .whereNull("submitted_at")
      .whereNull("rated_at")
      .whereNull("redirected_at")
      .where(notNonPromoterDraft)
      .whereNull("sent_at")
      .whereNotNull("email_leg_owed_at")
      .where("email_leg_owed_at", ">=", since)
      .orderBy("email_leg_owed_at", "desc")
      .first("id", "status", "token", "customer_id", "claimed_at", "sms_sent_at");
    if (!row) return null;
    if (row.sms_sent_at) return { id: row.id };
    // A stranded claim: the text left but both delivered-stamp attempts
    // failed, and the composer sent the operator here to email it. Only
    // PROOF the text reached the customer lets the email ride on this row
    // (repairing the stamp, as claimInlineForSend does); no proof = not this
    // row, and the caller's gated ask decides (GH Codex #3856 r10 P2).
    const evidence = await this._inlineSendEvidence(row);
    // Provider unreachable = UNKNOWN, not "not this row": the caller fails
    // closed (409, try again) rather than minting a fresh ask beside a
    // stranded row that could still retry once the provider is back (r14 P2).
    if (evidence.unavailable) throw new Error(`inline send evidence unavailable (requestId=${row.id})`);
    if (!evidence.found) return null;
    await this.markInlineDelivered(row.id);
    return { id: row.id };
  },

  /**
   * Live eligibility for the inline email leg: the terminal guards
   * sendGatedAsk applies (a Both row can be retried days after its text
   * went — the customer may have reviewed or been removed since; r8 P2)
   * plus the email half of sendOutreachTouch's consent (no prefs row = no
   * recorded email consent = no email, fail closed; a prefs read failure
   * fails closed too). Returns { customer, contact } or { reason }.
   */
  async _inlineEmailRecipient(request) {
    const customer = await db("customers").where({ id: request.customer_id }).first();
    if (!customer || customer.deleted_at) return { reason: "no_customer" };
    if (customer.has_left_google_review) return { reason: "already_reviewed" };
    const { getServiceContact } = require("./customer-contact");
    const contact = getServiceContact(customer);
    if (!contact.email) return { reason: "no_email" };
    // The contact's OWN email master switch (contact login) holds the leg.
    if (await require("./contact-notification-prefs").contactDeclinesChannel(customer.id, contact, "email")) return { reason: "email_off" };
    let prefs;
    try {
      prefs = await db("notification_prefs").where({ customer_id: customer.id }).first();
    } catch {
      return { reason: "prefs_unavailable" };
    }
    if (!prefs || prefs.review_request === false || prefs.email_enabled === false) return { reason: "email_off" };
    return { customer, contact };
  },

  /**
   * The dispatch claim for the inline email leg, run INSIDE the library's
   * onQueued hook — durably, while the email still cannot have gone out.
   * Conditional (whereNotNull): a sibling attempt that finds the leg already
   * cleared, or a failed write, returns false and the library aborts the
   * provider call (r9/r10 P2). True = this attempt owns the dispatch.
   */
  async _claimInlineEmailDispatch(requestId, { contact = null } = {}) {
    let cleared;
    try {
      // The final pre-provider claim re-applies the terminal predicates
      // (the customer may have answered, been stopped, reviewed or been
      // removed since the recipient check) so it fails closed (pre-push
      // Codex P1 on bd85be714).
      const { whereContactEmailAllowed } = require("./contact-notification-prefs");
      // requireSlot (codex r27 P2): the contact must still occupy a slot of
      // the customer row as of this same write — a contact the holder
      // removed while the template resolved is a former contact, not emailed.
      cleared = await whereContactEmailAllowed(db("review_requests"), "review_requests.customer_id", contact, { requireSlot: true })
        .where({ id: requestId })
        .whereNotNull("email_leg_owed_at")
        .whereNotIn("status", INLINE_RETRY_TERMINAL_STATUSES)
        .whereNull("submitted_at")
        .whereNull("rated_at")
        .whereNull("redirected_at")
        .where(notNonPromoterDraft)
        .whereExists(function eligibleCustomer() {
          this.select(db.raw("1")).from("customers")
            .whereRaw("customers.id = review_requests.customer_id")
            .whereNull("customers.deleted_at")
            .whereRaw("COALESCE(customers.has_left_google_review, false) = false");
        })
        // Consent as of THIS write, not the recipient read: an opt-out that
        // lands while the library resolves the template would otherwise
        // still be emailed — this claim is the last fence before the
        // provider. Same predicate as _inlineEmailRecipient (a prefs row
        // must exist; review_request / email_enabled not false) so the two
        // never disagree (GH Codex #3856 r23 P1) — and the contact's OWN
        // email switch the recipient read applied, as of this write too
        // (whereContactEmailAllowed above; codex #6363 r20 P2).
        .whereExists(function emailConsent() {
          this.select(db.raw("1")).from("notification_prefs")
            .whereRaw("notification_prefs.customer_id = review_requests.customer_id")
            .whereRaw("COALESCE(notification_prefs.review_request, true) = true")
            .whereRaw("COALESCE(notification_prefs.email_enabled, true) = true");
        })
        // The Both analytics stamp (channel 'both', sent_at — the cooldown
        // and follow-up anchor) rides on this same durable pre-dispatch
        // write: stamped after the send it could be lost while the owed
        // marker was already gone, leaving the row dated by its text alone —
        // processFollowups would text a second solicitation and the cooldown
        // would expire right after the email (GH Codex #3856 r22 P2). A
        // definite provider rejection reverts all three together below.
        .update({ email_leg_owed_at: null, channel: "both", sent_at: db.raw("COALESCE(sent_at, ?)", [new Date()]) });
    } catch (e) {
      logger.warn(`[review] inline email owed clear failed pre-dispatch (requestId=${requestId}): ${e.message}`);
      return false;
    }
    if (!cleared) logger.warn(`[review] inline email leg no longer owed at dispatch (requestId=${requestId})`);
    return !!cleared;
  },

  // skipClickGuard: the staff composer's Quick Links ask only (owner ruling:
  // the Quick Links link is the "send anytime" link, so its email leg is not
  // suppressed by an earlier tap either). Default false. Deliberately NOT
  // threaded into findInlineAwaitingEmail / _claimInlineEmailDispatch: their
  // redirected_at fences are about THIS request's own link. Once the customer
  // taps the link this ask already texted them, the ask has done its job and
  // the owed email copy of it is dropped; staff can still start a fresh ask.
  async sendInlineEmailCopy(requestId, { skipClickGuard = false } = {}) {
    if (!requestId) return { sent: false, reason: "no_request" };
    let request = null;
    // onQueued fires immediately before the provider call: a throw after it
    // MAY have reached SendGrid (the library's post-dispatch bookkeeping
    // carries no marker), so it is uncertain — never "try again" (r8 P2).
    // The owed-leg marker is cleared INSIDE onQueued, durably, while the
    // email still cannot have gone out; a failed clear aborts the provider
    // call, so no later Quick Links click can ever re-send an email the
    // provider may hold (r9 P2).
    let dispatched = false;
    try {
      request = await db("review_requests").where({ id: requestId }).first();
      if (!request) return { sent: false, reason: "no_request" };
      // Send-time guard: the customer already tapped a tracked review link.
      if (!skipClickGuard && OUTREACH.isAskTemplate(request.template_key) && await ClickGuard.askSuppressedByClick(request)) return { sent: false, reason: "review_link_clicked" };
      const who = await this._inlineEmailRecipient(request);
      if (who.reason) return { sent: false, reason: who.reason };
      const { customer, contact } = who;
      const reviewUrl = await buildReviewUrl(request, customer.id);
      const EmailLib = require("./email-template-library");
      const result = await EmailLib.sendTemplate({
        templateKey: "review_request_email",
        to: contact.email,
        payload: {
          first_name: firstNameFrom(contact.name) || customer.first_name || "",
          review_url: reviewUrl,
          // The technician createInline persisted on the row; resolved from
          // technician_id when the name is missing, neutral otherwise.
          tech_name: request.tech_name || (await technicianFirstName(request.technician_id)) || TECH_FALLBACK,
          intro_paragraph: GENERIC_EMAIL_INTRO,
        },
        recipientType: "customer",
        recipientId: customer.id,
        // Per ATTEMPT, not per row: the durable once-only guard is the owed
        // marker (cleared conditionally in onQueued below — a sibling attempt
        // that lost that race aborts before the provider), so a row-stable key
        // is not needed for dedupe, and it would let one blocked attempt (a
        // suppressed or stale address) dedupe every later retry as terminal
        // after staff correct the contact (GH Codex #3856 r10 P2).
        idempotencyKey: `review_touch:${request.id}:email:${Date.now().toString(36)}`,
        suppressionGroupKey: "service_operational",
        categories: ["review_request"],
        // Provider rejections can echo the recipient address — keep the raw
        // SendGrid body out of the transport log (AGENTS.md: no email
        // addresses in logs); the sanitized catch below is the only log.
        suppressProviderErrorLog: true,
        onQueued: async () => {
          dispatched = await this._claimInlineEmailDispatch(request.id, { contact });
          return dispatched;
        },
      });
      // Aborted at the dispatch boundary (owed clear failed): nothing reached
      // the provider and the leg is still owed — a plain, retryable failure.
      if (result?.aborted) return { sent: false, reason: "email_send_failed" };
      // A definitive not-sent (suppression, no active template) is decided
      // BEFORE the library inserts its queued row and fires onQueued, so the
      // owed leg is still set and the operator's next retry finds this row;
      // after onQueued the provider call either succeeds or throws (the
      // uncertain path below) — there is no post-dispatch sent:false.
      if (!result?.sent) return { sent: false, reason: result?.reason || "email_blocked" };
      // channel 'both' + sent_at were stamped in the dispatch claim (the
      // outreach analytics count the row as an email touch, channel IN
      // ('email','both'), and the cooldown / follow-up clock runs from it).
      return { sent: true };
    } catch (err) {
      logger.error(`[review] inline email copy failed (requestId=${requestId} errType=${err?.name || "Error"} dispatched=${dispatched})`);
      if (!dispatched) return { sent: false, reason: "email_send_failed" };
      if (isDefiniteProviderRejection(err)) {
        // Definitely NOT accepted: hand the owed leg back (its original
        // stamp keeps the retry window) so a corrected address can retry
        // on the same row — the text's cooldown would refuse a fresh ask.
        const restored = await stampWithRetry(
          () => db("review_requests").where({ id: requestId }).whereNull("email_leg_owed_at").update({
            email_leg_owed_at: request?.email_leg_owed_at || new Date(),
            // The claim's analytics stamp comes back with the owed leg: no
            // email went out, so the row is texted-only again.
            channel: request?.channel || "sms",
            sent_at: request?.sent_at || null,
          }),
          `inline email owed restore after a provider rejection (requestId=${requestId})`,
        );
        // Restore lost = this row can no longer be retried from Quick Links
        // and the text's cooldown refuses a fresh ask: say so instead of
        // "try again" (r17 P2).
        return { sent: false, reason: restored ? "email_send_failed" : "email_retry_lost" };
      }
      // The provider may hold this email. The owed leg was already cleared
      // before dispatch, so the Quick Links retry path cannot re-send it —
      // the operator checks the email log instead.
      return { sent: false, reason: "email_uncertain" };
    }
  },

  async markInlineDelivered(requestId, claimToken = null) {
    if (!requestId) return;
    let q = db("review_requests")
      .where({ id: requestId })
      .whereNull("sms_sent_at")
      // "sending" = the composer path's pre-send claim (claimInlineForSend);
      // "pending" = the dispatch completion-SMS path, which sends under its
      // own per-service row so it needs no claim.
      .whereIn("status", ["pending", "sending"]);
    // Composer callers pass their claim token: a holder superseded by a
    // reclaim must not stamp the replacement claim's row.
    if (claimToken) q = q.where("claimed_at", claimToken);
    await q.update({
      sms_sent_at: new Date(),
      scheduled_for: null,
      status: "sent",
    });
  },

  /**
   * Atomically claim a pending inline row for an in-flight operator send.
   * createInline deliberately hands every composer the SAME pending
   * unscheduled row (single live token), so two tabs can both reach /sms
   * holding this id before either's post-send mark lands — the conditional
   * UPDATE lets exactly one through and the loser's send is rejected before
   * the provider call, so at most one ask ever texts the customer. A claim
   * orphaned by a crash between the claim and the post-send mark is
   * RECONCILED against the outbound log after 10 minutes: a
   * delivered-but-unmarked ask (provider send succeeded, the delivered
   * stamp failed) is repaired to "sent". A stale claim with no LOCAL
   * evidence is not handed back on that alone — twilio.js deliberately
   * swallows a post-accept sms_log insert failure, so a missing row cannot
   * prove the send didn't happen — the PROVIDER is asked instead: a
   * matching message there repairs the stamp, a positive "none" proves a
   * pre-provider crash and releases the claim, and an unreachable provider
   * leaves the row 'sending' (unscheduled, so it can never auto-send, and
   * createInline keeps reusing it so no second token mints around the
   * block). Re-texting a solicitation is the one unacceptable outcome.
   */
  // emailRequested: the composer asked for Both — the email half of THIS
  // ask is owed (email_leg_owed_at) and Quick Links → Email may re-attempt
  // it on the same row; every other claim clears the marker so a Text-only
  // ask on a previously-Both row can never be emailed (GH Codex #3856 r8 P1).
  /**
   * Did a claimed inline ask REALLY reach the customer? Shared by the stale-
   * claim reconcile (claimInlineForSend) and the Quick Links email retry on a
   * stranded claim (findInlineAwaitingEmail). Returns { found } — proof the
   * text left (local log or provider) — or { unavailable: true } when the
   * provider cannot answer (unknown is not "not sent").
   */
  async _inlineSendEvidence(row) {
    // The durable linkage first: the sender stamps sms_log.metadata with the
    // review_request_id at handoff, so a logged send is provable without
    // reading the copy at all. This is the only evidence that works for a
    // template carrying no review link.
    const stamped = await db("sms_log")
      .where("direction", "outbound")
      .whereNotIn("status", ["sending", "failed", "undelivered", "blocked", "canceled"])
      .whereRaw("metadata->>'review_request_id' = ?", [String(row.id)])
      .first("id");
    if (stamped) return { found: true };
    // Any outbound sms_log row carrying this ask's link (long token or its
    // short URL) is proof the ask reached the provider — excluding
    // in-flight/reservation ('sending') and failure rows, which are not
    // evidence of delivery.
    let frags = [row.token];
    try {
      // History, not reuse: the text that went out may carry a legacy code
      // or the 10-char replacement a later re-send minted; search every code
      // this request ever had (existingShortUrlFor hides legacy codes and
      // returns only one).
      const shorts = await allShortUrlsFor({
        kind: "review",
        entityType: "review_requests",
        entityId: row.id,
        rethrow: true,
      });
      frags.push(...shorts);
    } catch (shortErr) {
      // An UNREADABLE short code is not "no short code" (local audit): the
      // text that went out may have carried one, and searching the long token
      // alone would find nothing and release an ask the customer already has.
      // Unknown, so the claim stays standing for a later pass.
      logger.warn(`[review] short-link lookup failed for stranded ask ${row.id}: ${shortErr.message} — evidence unavailable`);
      return { unavailable: true };
    }
    frags = frags.filter(Boolean).map((f) => String(f).replace(/^https?:\/\//, ""));
    for (const frag of frags) {
      const evidence = await db("sms_log")
        .where("direction", "outbound")
        .whereNotIn("status", ["sending", "failed", "undelivered", "blocked", "canceled"])
        .where("message_body", "like", `%${frag}%`)
        .first("id");
      if (evidence) return { found: true };
    }

    // No local evidence is NOT proof of no send (twilio.js swallows a
    // post-accept sms_log insert failure). Ask the PROVIDER: a message to
    // the customer carrying this link after the claim means it went out —
    // repair the stamp; the provider positively confirming none = a
    // pre-provider crash, and the claim is safely handed back so the
    // customer's review sends aren't blocked forever. Provider unreachable
    // = unknown → stay blocked (fail closed).
    // The ask is routed to the service beneficiary (getServiceContactSmsRecipient),
    // whose number can differ from the billing customer's, so the provider is
    // asked about every number the send could have used — the beneficiary's
    // first — and a beneficiary send is never mistaken for none.
    const owner = await db("customers").where({ id: row.customer_id }).first();
    const { getServiceContactSmsRecipient } = require("./customer-contact");
    const destinations = [...new Set([getServiceContactSmsRecipient(owner).phone, owner?.phone]
      .filter(Boolean).map((phone) => toE164(phone) || phone))];
    if (!destinations.length) destinations.push(null);
    const TwilioService = require("./twilio");
    for (const to of destinations) {
      for (const frag of frags) {
        const provider = await TwilioService.findOutboundMessageSince({
          to,
          sentAfter: row.claimed_at,
          bodyFragment: frag,
        });
        if (provider.unavailable) return { unavailable: true };
        if (provider.found) return { found: true };
      }
    }
    // The destinations above are the numbers the customer holds NOW. A
    // contact correction or a merge after the claim means the send used a
    // number none of them names, and Twilio would answer "no such message" —
    // releasing an ask the customer already received (Codex #4311 r32 P1).
    // One last pass over the same window without a recipient filter: the ask
    // token in the body is unique to this request, so a match is still exact,
    // and a truncated page reports unavailable rather than "none".
    for (const frag of frags) {
      const anyDestination = await TwilioService.findOutboundMessageSince({
        to: null,
        sentAfter: row.claimed_at,
        bodyFragment: frag,
      });
      if (anyDestination.unavailable) return { unavailable: true };
      if (anyDestination.found) return { found: true };
    }
    // A private check-in (resolution_check / satisfaction_confirm) renders
    // with NO review link, so neither search above could ever match it and
    // their silence is not evidence of absence. Only the stamp can prove
    // such a touch, and it was not found — the sms_log write may simply
    // have been lost (twilio.js swallows that failure). Report UNKNOWN, not
    // "none": releasing the row here would re-text a customer who already
    // got the check-in. The row stays `sending` for a later pass.
    if (!OUTREACH.isAskTemplate(row.template_key)) return { unavailable: true };
    return { found: false };
  },

  async claimInlineForSend(requestId, { emailRequested = false } = {}) {
    if (!requestId) return false;
    // The claim stamp doubles as the FENCE token: mark/release only act
    // while claimed_at still equals the token the caller was handed, so a
    // holder superseded by a later reclaim can neither mark nor release the
    // replacement claim (inlineClaimStillHeld re-checks it pre-provider).
    const token = new Date();
    const claimed = await db("review_requests")
      .where({ id: requestId, triggered_by: "auto_inline", status: "pending" })
      .whereNull("sms_sent_at")
      .update({ status: "sending", claimed_at: token, email_leg_owed_at: emailRequested ? token : null });
    if (claimed > 0) return token;

    // Not pending — a stale abandoned claim is the only other claimable
    // state, and only after reconciling it against the outbound log.
    const staleBefore = new Date(Date.now() - INLINE_CLAIM_STALE_MS);
    const row = await db("review_requests")
      .where({ id: requestId, triggered_by: "auto_inline", status: "sending" })
      .whereNull("sms_sent_at")
      .where("claimed_at", "<", staleBefore)
      .first("id", "token", "customer_id", "claimed_at");
    if (!row) return false;

    const evidence = await this._inlineSendEvidence(row);
    if (evidence.found) {
      // The ask went out — repair the missing stamp.
      await this.markInlineDelivered(requestId);
      return false;
    }
    if (evidence.unavailable) return false;
    // codex #4333 P1 (GitHub round, "correlate lock-held reservations with
    // the review request"): a proven-unsent claim can still leave an
    // orphaned sms_log reservation behind — the composer's lock-held
    // reservation (admin-communications.js's claimed-link seam) now
    // carries this exact review_request_id (see the reservation-creation
    // site), so it is reachable here the same way _reconcileStrandedBatch
    // reaches one on the scheduled path (auto_inline rows are explicitly
    // excluded from that sweep — this reconciliation IS their only path).
    // Left standing, that orphan reads as a prior ask for the full 72h
    // spacing window and blocks the very recovery this function just
    // proved should proceed.
    await releaseUnsentReservation({ requestId, customerId: row.customer_id }).catch((err) => {
      logger.warn(`[review] stale inline claim reservation release failed (requestId=${requestId}): ${err.message}`);
    });
    const reclaimToken = new Date();
    const reclaimed = await db("review_requests")
      .where({ id: requestId, triggered_by: "auto_inline", status: "sending" })
      .whereNull("sms_sent_at")
      .where("claimed_at", "<", staleBefore)
      .update({ claimed_at: reclaimToken, email_leg_owed_at: emailRequested ? reclaimToken : null });
    return reclaimed > 0 ? reclaimToken : false;
  },

  /** Final pre-provider fence: is `claimToken` still the live claim on the row? */
  async inlineClaimStillHeld(requestId, claimToken) {
    if (!requestId || !claimToken) return false;
    const row = await db("review_requests")
      .where({ id: requestId, status: "sending" })
      .whereNull("sms_sent_at")
      .first("claimed_at");
    return !!row?.claimed_at && new Date(row.claimed_at).getTime() === new Date(claimToken).getTime();
  },

  /**
   * Live SMS-review consent, shared by the inline mint and the composer
   * send seam (mint-time prefs go stale while a draft sits open). Mirrors
   * sendRequest's channel resolver: review requests off, SMS off, or an
   * EXCLUSIVE 'email' channel preference all refuse an SMS ask. No prefs
   * row = allowed (SMS consent is re-checked downstream in
   * sendCustomerMessage). FAIL CLOSED on a prefs read failure — the
   * composer's conversational send policy does not enforce review
   * preferences, so an unverified state must not text.
   */
  async reviewSmsAllowedNow(customerId) {
    // Live CUSTOMER eligibility first — the same suppressions sendSMS
    // applies (soft-deleted, CSR already-reviewed flag); a draft can outlive
    // either change.
    let customer;
    let prefs;
    try {
      customer = await db("customers").where({ id: customerId }).first("id", "deleted_at", "has_left_google_review");
      prefs = await db("notification_prefs").where({ customer_id: customerId }).first();
    } catch {
      return { allowed: false, reason: "prefs_unavailable" };
    }
    if (!customer || customer.deleted_at) return { allowed: false, reason: "customer_deleted" };
    if (customer.has_left_google_review) return { allowed: false, reason: "already_reviewed" };
    if (prefs && prefs.review_request === false) return { allowed: false, reason: "review_off" };
    if (prefs && prefs.sms_enabled === false) return { allowed: false, reason: "sms_off" };
    if (prefs && prefs.review_request_channel === "email") return { allowed: false, reason: "email_only" };
    return { allowed: true };
  },

  async releaseInlineClaim(requestId, claimToken = null) {
    if (!requestId) return;
    let q = db("review_requests")
      .where({ id: requestId, status: "sending" })
      .whereNull("sms_sent_at");
    // Fenced: a superseded holder must not release the replacement claim.
    if (claimToken) q = q.where("claimed_at", claimToken);
    await q.update({ status: "pending", claimed_at: null });
  },

  /**
   * Retire a composer-minted inline row (operator withdrew the link) — one
   * CONDITIONAL update, so a send that marks the row delivered between the
   * caller's read and this write can't have its delivered state overwritten
   * to suppressed (the read-then-act race). Composer rows are unscheduled,
   * so there is no scheduled send to race — this guards the operator's own
   * /sms delivery marking. Returns whether a pending row was suppressed.
   */
  async markInlineDeliveryFailed(requestId) {
    if (!requestId) return;
    await db("review_requests").where({ id: requestId }).update({
      status: "suppressed",
    });
  },

  async markInlineRetryable(requestId, scheduledFor) {
    if (!requestId) return;
    await db("review_requests").where({ id: requestId }).update({
      status: "pending",
      scheduled_for: scheduledFor || new Date(Date.now() + 120 * 60000),
    });
  },

  /**
   * Get review page data by public token.
   */
  async getByToken(token) {
    const request = await db("review_requests").where({ token }).first();
    if (!request) return null;
    // An expired link is ineligible exactly like an unknown one: no open
    // stamp, no customer read, and the route maps null to its generic 404
    // (docs/public-route-contracts.md). Same expiry test as submitRating.
    if (request.expires_at && new Date(request.expires_at) < new Date()) return null;

    // Record view
    const updates = { open_count: (request.open_count || 0) + 1 };
    if (!request.opened_at) {
      updates.opened_at = new Date();
      updates.status = request.status === "sent" ? "opened" : request.status;
    }
    await db("review_requests").where({ id: request.id }).update(updates);

    const customer = await db("customers")
      // lat/lng feed the review resolver's geo fallback for an address whose
      // city and ZIP are both unmapped.
      .select("first_name", "last_name", "city", "zip", "latitude", "longitude")
      .where({ id: request.customer_id })
      .first();

    // Tech photo. Mirrors the pattern in track-public.js (#344) and
    // admin-dispatch /board (#346): the canonical source is
    // technicians.photo_s3_key (an S3 reference set by
    // POST /api/admin/timetracking/technicians/:id/photo). Presign
    // at response-build time inside this token-scoped getByToken
    // call so newly-uploaded tech photos surface on review pages
    // without expiring URLs baked into the row.
    //
    // Falls back only to technicians.photo_url for legacy techs whose
    // photo lives at an external host (e.g., Google Business).
    const { resolveTechPhotoUrl } = require("./tech-photo");
    let techPhoto = null;
    if (request.technician_id) {
      const tech = await db("technicians")
        .where({ id: request.technician_id })
        .select("photo_url", "photo_s3_key")
        .first();
      techPhoto = await resolveTechPhotoUrl(
        tech?.photo_s3_key,
        tech?.photo_url,
      );
    }

    // Social proof: count of ratings for this tech
    let techReviewCount = 0;
    if (request.technician_id) {
      const [{ count }] = await db("review_requests")
        .where({ technician_id: request.technician_id })
        .whereNotNull("rating")
        .count("* as count");
      techReviewCount = parseInt(count);
    }
    // Also add Google reviews count
    try {
      const [{ count: googleCount }] = await db("google_reviews")
        .where("reviewer_name", "!=", "_stats")
        // Reviews Google has removed are evidence, not current social proof.
        .whereNull("missing_since")
        .count("* as count");
      techReviewCount += parseInt(googleCount);
    } catch {
      /* table might not exist */
    }

    // Resolve which Google review link to use. Passing the ask's stored
    // location_id keeps the rate page pointed at the SAME profile the token's
    // /go link resolves to, even if the customer's address changed since.
    const location = resolveReviewLocationId(customer || {}, {
      storedLocationId: request.location_id || null,
    });
    const googleReviewUrl =
      REVIEW_LINKS[location] || REVIEW_LINKS["bradenton"];

    return {
      id: request.id,
      techName: request.tech_name,
      techPhoto,
      serviceType: request.service_type,
      serviceDate: request.service_date,
      customerFirstName: customer?.first_name,
      techReviewCount,
      googleReviewUrl,
      googleLocation: location,
      alreadyRated: !!request.rated_at,
      rating: request.rating,
    };
  },

  /**
   * Submit a rating from the review page.
   */
  async submitRating(token, { rating, feedbackText }) {
    const request = await db("review_requests").where({ token }).first();
    if (!request) throw new Error("Review request not found");
    // Finality is cross-surface: the newer /api/rate flow marks completion
    // with status='submitted' (and this path with rated_at) — honor BOTH so
    // a submitted request can't be re-used through the legacy endpoint, and
    // honor expiry the same way /api/rate does.
    if (request.rated_at || ["submitted", "reviewed", "rated"].includes(request.status)) {
      throw new Error("Already rated");
    }
    if (request.expires_at && new Date(request.expires_at) < new Date()) {
      throw new Error("Review link expired");
    }

    const customer = await db("customers")
      .where({ id: request.customer_id })
      .first();
    // The ask's stamped office is the last-resort stored id, same as the /go
    // and getByToken paths — a Venice-stamped ask must not complete against
    // Bradenton when the customer row has no usable address signals
    // (codex #3285 r2).
    const location = resolveReviewLocationId(customer || {}, {
      storedLocationId: request.location_id || customer?.nearest_location_id || null,
    });
    const isPromoter = rating >= 7; // 7+ goes to Google (per the case study discussion)
    const isDetractor = rating <= 4;

    const updates = {
      rating,
      rated_at: new Date(),
      feedback_text: feedbackText || null,
      status: "rated",
      google_location: location,
    };

    if (isPromoter) {
      updates.redirected_to_google = true;
      updates.redirected_at = new Date();
      updates.status = "reviewed"; // optimistic — they got the redirect
    }

    // Atomic claim: the check above is check-then-update, so two concurrent
    // submissions could both pass it and double-fire the SMS/referral/
    // activity side effects. Gate the write on the same finality predicate
    // (NULL-safe — legacy rows may carry a NULL status) and stop when
    // another submission won the race.
    const claimed = await db("review_requests")
      .where({ id: request.id })
      .whereNull("rated_at")
      .where(function notFinal() {
        this.whereNull("status").orWhereNotIn("status", ["submitted", "reviewed", "rated"]);
      })
      .update(updates);
    if (!claimed) throw new Error("Already rated");

    // Referral invite on the warmest moment we have (owner trigger call
    // 2026-07-06): a promoter-grade rating just came in. Fire-and-forget
    // and once-per-customer-ever (the helper's idempotency key is
    // customer-scoped), so repeat promoters aren't re-invited.
    if (isPromoter && request.customer_id) {
      const { sendReferralInviteEmail } = require('./referral-invite-email');
      void sendReferralInviteEmail({ customerId: request.customer_id, trigger: 'positive_review' });
    }

    // Also record in satisfaction_responses for backward compat
    try {
      const existing = await db("satisfaction_responses")
        .where({
          customer_id: request.customer_id,
          service_record_id: request.service_record_id,
        })
        .first();
      if (!existing && request.service_record_id) {
        await db("satisfaction_responses").insert({
          customer_id: request.customer_id,
          service_record_id: request.service_record_id,
          rating,
          feedback_text: feedbackText || null,
          directed_to_review: isPromoter,
          flagged_for_followup: !isPromoter,
          office_location: location.replace("-", "_"),
        });
      }
    } catch {
      /* satisfaction_responses may not exist */
    }

    // Alert on low scores: a customer contact, so it rings (services/owner-alerts.js). It was a text to the
    // owner's phone that reached nobody since about 2026-09-01. The customer's own words lead the why; the
    // whole feedback is in the full text. One row per rating.
    if (!isPromoter) {
      try {
        const { fullName, fitAction, redactedWords, whyWithQuote } = require("./admin-alert-names");
        const { firstSentence } = require("./admin-alert-compose");
        const name = fullName(customer) || "A customer";
        const words = feedbackText ? redactedWords(feedbackText) : "";
        await require("./owner-alerts").recordOwnerAlert("low-rating", {
          action: fitAction("Customers", name, [
            (who) => `call ${who} about a ${rating} of 10 rating`,
            (who) => `call ${who} about a low rating`,
          ]),
          why: words
            ? whyWithQuote({ lead: `Rated us ${rating} of 10: `, quote: firstSentence(words) })
            : `Rated us ${rating} of 10 and left no comment.`,
          link: `/admin/customers?customerId=${encodeURIComponent(request.customer_id)}`,
          subject: { type: "customer", id: String(request.customer_id) },
          text:
            `${isDetractor ? "URGENT " : ""}Review alert: ${name} rated ${rating}/10. ` +
            `Service: ${request.service_type} (${request.service_date}). Tech: ${request.tech_name}.` +
            (words ? ` Feedback: "${words}"` : "") +
            (isDetractor ? " Follow up as soon as possible." : " Follow up within 24 hours."),
          dedupeKey: `owner-alert:low-rating:${request.id}`,
          itemKeys: [String(request.id)],
          metadata: { customerId: request.customer_id },
        });
      } catch (err) {
        logger.error(`[review] Low-rating owner alert failed: ${err.message}`);
      }
    }

    const googleReviewUrl = isPromoter
      ? REVIEW_LINKS[location] || REVIEW_LINKS["bradenton"]
      : null;
    return {
      rating,
      action: isPromoter ? "review" : "feedback",
      googleReviewUrl,
    };
  },

  /**
   * Cron: send scheduled review requests.
   * Runs every 15 minutes, picks up requests whose scheduled_for has passed.
   */
  /**
   * A review ask whose provider request was made but whose sent-status
   * bookkeeping failed afterwards stays `sending` (the handoff's pre-provider
   * mark commits with the request; see reviewSendThroughSummaryHandoff). No
   * sender selects such a row again, so the delivered ask would be missing
   * from the lifetime cap and follow-up scheduling forever. Past the claim
   * window the row is judged on evidence: a send proven by the outbound log
   * or the provider finishes as sent; the provider positively reporting
   * none releases the ask (a legacy row back to the scheduler, a cadence
   * touch to the sequence cron that owns its retries); an unreachable
   * provider leaves the row alone. Composer (inline) claims keep their own
   * reconciliation in claimInlineForSend.
   */
  async reconcileStrandedSends() {
    const staleBefore = new Date(Date.now() - INLINE_CLAIM_STALE_MS);
    // PAGED, not "the oldest 20" (local audit on r29). An ask whose evidence
    // is permanently unavailable — a no-link check-in with no SMS log, a
    // failed email record — is left untouched by design, so twenty of them at
    // the head of the queue used to monopolize every sweep and no later
    // stranded send was ever examined. The sweep keysets past what it has
    // already judged, bounded per run so one pass stays cheap.
    const PAGE = 20;
    const MAX_PAGES = 5;
    // The cursor SURVIVES the run (local audit): resetting it every sweep
    // meant a hundred permanently-unresolvable claims at the head were
    // re-examined forever and newer ones never reached. Each run resumes
    // where the last one stopped and wraps to the front when the backlog
    // ends, so the whole queue is inspected over successive runs. It lives in
    // memory on purpose — the table has no column to persist it, a restart
    // simply starts the rotation again, and nothing is skipped: a row the
    // cursor passed is still `sending` next time round.
    let cursor = strandedSweepCursor;
    let finished = 0;
    let released = 0;
    let wrapped = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      let batch = await this._strandedSendPage(staleBefore, cursor, PAGE);
      if (!batch.length) {
        if (wrapped || !cursor) { cursor = null; break; }
        // End of the backlog — wrap once and keep working from the front.
        wrapped = true;
        cursor = null;
        batch = await this._strandedSendPage(staleBefore, null, PAGE);
        if (!batch.length) break;
      }
      cursor = { claimedAt: batch[batch.length - 1].claimed_at, id: batch[batch.length - 1].id };
      const outcome = await this._reconcileStrandedBatch(batch, staleBefore);
      finished += outcome.finished;
      released += outcome.released;
      if (batch.length < PAGE) { cursor = null; break; }
    }
    strandedSweepCursor = cursor;
    // Operator-facing visibility for a review-ask reservation this sweep
    // itself never touches: one whose OWNING review_requests row settled to
    // something other than 'sending' (an uncertain outcome parked it
    // 'pending' with a future retryAt, keeping the reservation as spacing
    // evidence) is invisible to _strandedSendPage's status='sending' scan,
    // so a crash-before-delivery placeholder on such a row would otherwise
    // never surface anywhere. Folded into this existing log line rather
    // than a new view (pre-push audit: the smallest honest exposure).
    const staleReservations = await countStaleUnresolvedReservations().catch((err) => {
      logger.warn(`[review] stale reservation count failed: ${err.message}`);
      return null;
    });
    // codex #4331 P2: a prior cadence-step reservation whose release attempt
    // exhausted its own retry (sendOutreachTouch's prior-reservation cleanup)
    // is marked release_pending instead of abandoned — retry the SAME delete
    // here, on the sweep's existing cadence, rather than leaving it hidden
    // and permanently counted stale with nothing left holding it accountable.
    const pendingReleased = await releasePendingReservations().catch((err) => {
      logger.warn(`[review] pending reservation release sweep failed: ${err.message}`);
      return 0;
    });
    if (finished || released || staleReservations || pendingReleased) {
      logger.info(`[review] stranded sends reconciled (finished=${finished} released=${released}${staleReservations ? ` staleReservations=${staleReservations}` : ""}${pendingReleased ? ` pendingReleased=${pendingReleased}` : ""})`);
    }
    return { finished, released };
  },

  /** One keyset page of stale claims, oldest first. */
  async _strandedSendPage(staleBefore, cursor, limit) {
    const query = db("review_requests")
      .where({ status: "sending" })
      .whereNotNull("claimed_at")
      .where("claimed_at", "<=", staleBefore)
      .where(function () {
        this.whereNull("triggered_by").orWhereNot("triggered_by", "auto_inline");
      })
      // A texted ask (sms or unset channel) is judged on its text, an email
      // touch on its email: the email handoff marks `sending` the same way
      // (_sendOutreachEmail), so it strands the same way.
      .where(function () {
        this.where(function () {
          this.where(function () { this.where("channel", "sms").orWhereNull("channel"); }).whereNull("sms_sent_at");
        }).orWhere(function () {
          this.where("channel", "email").whereNull("sent_at");
        });
      })
      .orderBy("claimed_at")
      .orderBy("id")
      .limit(limit)
      .select("id", "customer_id", "token", "claimed_at", "sequence_id", "sequence_step", "channel", "template_key");
    if (cursor) {
      // (claimed_at, id) keyset: claimed_at alone is not unique, and an
      // equality skip would drop rows that share a timestamp.
      query.where(function () {
        this.where("claimed_at", ">", cursor.claimedAt)
          .orWhere(function () { this.where("claimed_at", cursor.claimedAt).where("id", ">", cursor.id); });
      });
    }
    return query;
  },

  async _reconcileStrandedBatch(stranded, staleBefore) {
    let finished = 0;
    let released = 0;
    for (const row of stranded) {
      const email = row.channel === "email";
      // The guard is the stale claim itself (a re-claimed row carries a
      // fresh claimed_at past the cutoff), never an equality on a timestamp
      // that may have lost precision on its way through the driver.
      const guard = (trx) => trx("review_requests").where({ id: row.id, status: "sending" }).where("claimed_at", "<=", staleBefore);
      // The touch and its sequence move together: a repair recorded on one
      // without the other would strand the cadence for good.
      const outcome = await db.transaction(async (trx) => {
        // THE CLAIM IS LOCKED BEFORE THE EVIDENCE IS READ (local audit): a
        // handoff delayed past the stale cutoff holds this row FOR UPDATE
        // through its provider request, so reading evidence first could
        // report "nothing sent" about a text the provider was accepting
        // right then, and the release below would hand it to the scheduler
        // for a second send. SKIP LOCKED, not a wait: a row a sender is
        // actively holding is that sender's to finish, and the sweep moves
        // on to the next instead of blocking behind a live provider call.
        const claimed = await guard(trx).forUpdate().skipLocked().first("id");
        if (!claimed) return {};
        let evidence;
        try {
          evidence = email ? await this._emailSendEvidence(row) : await this._inlineSendEvidence(row);
        } catch (err) {
          logger.warn(`[review] stranded send evidence failed (requestId=${row.id}): ${err.message}`);
          return {};
        }
        if (evidence.unavailable) return {};
        if (evidence.found) {
          const now = new Date();
          const done = Number(await guard(trx).update({
            status: "sent", scheduled_for: null,
            ...(email ? { sent_at: now } : { sms_sent_at: now, ...(row.sequence_id ? { sent_at: now } : {}) }),
          }));
          if (done && row.sequence_id) await this._advanceStrandedSequenceStep(row, now, trx);
          return { finished: done };
        }
        // A one-off email has no sender that re-drives it (the scheduler
        // texts, a sequence owns its touches): it fails, for the operator.
        const freed = Number(await guard(trx).update(row.sequence_id
          ? { status: "deferred", claimed_at: null }
          : email ? { status: "failed", claimed_at: null } : { status: "pending", scheduled_for: new Date(), claimed_at: null }));
        // The step runner's claim left the owning sequence unscheduled for
        // the request; the touch retries on the cron's rail at its usual delay.
        if (freed && row.sequence_id) {
          await trx("review_sequences").where({ id: row.sequence_id, status: "active" }).whereNull("next_run_at")
            .update({ next_run_at: new Date(Date.now() + 30 * 60 * 1000), updated_at: new Date() });
        }
        // Codex #4331 P1: reconciliation just PROVED (not merely presumed —
        // evidence.found is false only after _inlineSendEvidence exhausts
        // local logs, the provider, and an unfiltered provider pass) that
        // this ask's own sms_log reservation never reached the customer.
        // Left `sending`, that reservation still reads as a delivered ask to
        // _askSpacingHold/lastManualAskAt for up to 72h, holding the very
        // retry this release just re-queued. An uncertain outcome
        // (evidence.unavailable) returns above and never reaches here, so
        // the conservative hold is untouched for every outcome but a proven
        // negative. Same transaction as the release: the requeue and the
        // reservation clear commit together or not at all. Email touches
        // never open one of these (the ask reservation seam, reserveForRequest,
        // is SMS-only).
        if (freed && !email) {
          await trx("sms_log")
            .where({ status: "sending" })
            .whereRaw("metadata->>'review_request_id' = ?", [String(row.id)])
            .whereRaw("metadata->>'review_ask_reservation' = 'true'")
            .del();
        }
        return { released: freed };
      });
      finished += outcome.finished || 0;
      released += outcome.released || 0;
    }
    return { finished, released };
  },

  /**
   * Did a claimed email touch reach the provider? The email library records
   * one email_messages row per idempotency key (the key the touch sends
   * under: per sequence step, else per request) before its provider call.
   * A row the library will not send again is proof the email left; a row
   * still queued inside the library's in-flight window is unknown; a
   * failed or absent row is a positive none — a re-send under the same key
   * is deduped by the library, so releasing the ask cannot double-send.
   */
  async _emailSendEvidence(row) {
    const key = row.sequence_id != null && row.sequence_step != null
      ? `review_seq:${row.sequence_id}:${row.sequence_step}` : `review_touch:${row.id}`;
    const message = await db("email_messages").where({ idempotency_key: key }).first("status", "queued_at", "error_message");
    if (!message) return { found: false };
    const EmailLib = require("./email-template-library");
    // EXPLICIT positive evidence only (Codex #4311 r41 P1). The library's
    // dedupe set answers a different question — "would a re-send be a
    // duplicate?" — and it includes blocked, dropped and bounced, none of
    // which reached the customer. Treating those as proof marked the ask sent
    // and advanced the cadence, spending the customer's ask allowance on an
    // email they never received. A recipient ACTION (open, click,
    // unsubscribe, spam report) is delivery evidence; a terminal
    // non-delivery is a positive none, so the claim is released and ordinary
    // suppression decides whether anything is tried again.
    const status = String(message.status || "").toLowerCase();
    if (EMAIL_DELIVERY_EVIDENCE.has(status)) return { found: true };
    if (EMAIL_NON_DELIVERY_EVIDENCE.has(status)) return { found: false };
    if (!EmailLib.shouldRetryExistingMessage(message)) return { found: true };
    // A row the library would send again is not proof of no send: a failed
    // or stale queued row can follow a lost response after acceptance, and
    // the library's retry is a fresh provider request. Only the library's
    // own pre-dispatch abort marker proves nothing left; anything else
    // stays ambiguous until a webhook settles the row.
    if (message.error_message === EmailLib.ABORTED_BEFORE_DISPATCH) return { found: false };
    return { unavailable: true };
  },

  /**
   * The step runner's atomic claim clears the owning sequence's next_run_at
   * for the length of the provider request and restores a schedule only in
   * its own post-send bookkeeping. A touch proven sent after that
   * bookkeeping was lost leaves the sequence on the same step with no run
   * time — no cron selects it — so the proof advances the sequence exactly
   * as the runner would have: to the next step at its schedule, or to
   * completed. Only a sequence still claimed on this very step moves; a
   * parked sequence keeps its status (as advanceSentStep does).
   */
  async _advanceStrandedSequenceStep(row, now = new Date(), database = db) {
    const seq = await database("review_sequences").where({ id: row.sequence_id }).first();
    if (!seq || seq.current_step !== row.sequence_step || seq.next_run_at != null) return false;
    const Summary = require("./visit-completion-summary");
    const parked = seq.status === "stopped" && seq.stop_reason === Summary.PARKED_REVIEW_REASON;
    if (seq.status !== "active" && !parked) return false;
    let plan = Array.isArray(seq.plan) ? seq.plan : JSON.parse(seq.plan || "[]");
    if (!Array.isArray(plan)) plan = [];
    const nextStep = seq.current_step + 1;
    const advance = { current_step: nextStep, touches_sent: (seq.touches_sent || 0) + 1, last_touch_at: now, updated_at: now };
    const updates = nextStep >= plan.length
      ? { ...advance, status: "completed", stop_reason: "completed", next_run_at: null, completed_at: now }
      // previousStep carries the 72-hour spacing rule the ordinary runner
      // applies (local audit): omitting it makes nextTouchRunAt read the
      // recovered step as an ask, and a recovered resolution_check or
      // satisfaction_confirm would push the following ask out another 72 h.
      : { ...advance, next_run_at: nextTouchRunAt({ startedAt: seq.started_at || now, step: plan[nextStep], previousStep: plan[seq.current_step] || null, now }) };
    const moved = await database("review_sequences").where({ id: seq.id, status: seq.status, current_step: seq.current_step })
      .whereNull("next_run_at").update(updates);
    if (moved) logger.info(`[review] stranded touch advanced its sequence (sequenceId=${seq.id} step=${seq.current_step})`);
    return Boolean(Number(moved));
  },

  /**
   * An ask refused at the provider boundary because its visit summary is
   * parked as uncertain. A packet-owned automatic ask is removed, exactly as
   * the parking operation does (the coordinator re-creates it when the
   * summary settles); a manual ask keeps its trigger, copy, channel and
   * timing and waits for a later pass.
   */
  async _parkAskAtProviderBoundary(request) {
    const Summary = require("./visit-completion-summary");
    if (Summary.PACKET_OWNED_REVIEW_TRIGGERS.includes(request.triggered_by)) {
      // `pending` ONLY — a park never deletes a `sending` row (local audit,
      // the shared rule for every park/defer seam). A summary verdict can
      // arrive from the UNLOCKED pre-dispatch check, before this sender has
      // marked anything, so a `sending` row there belongs to someone else and
      // may already have reached the provider. And when the verdict comes
      // from the handoff, the handoff has already returned THIS sender's row
      // to `pending` before refusing — so the legitimate case is covered.
      // 0 rows = the row is already gone, which is the state this wants.
      const removed = await db("review_requests").where({ id: request.id, status: "pending" })
        .del().then((n) => Number(n)).catch(() => null);
      if (removed === null) {
        logger.error(`[review] Parking the request at the provider FAILED (requestId=${request.id}) — the row may still be sendable`);
        return false;
      }
      logger.info(`[review] Parked request at the provider (requestId=${request.id} reason=visit_summary_bounced)`);
      return true;
    }
    // A manual ask keeps its copy and waits, so the deferral IS the retry:
    // packet recovery does not re-create manual asks, and processScheduled
    // only selects rows with a non-null scheduled_for. A swallowed failure
    // here would leave the row pending with no schedule and no owner — and
    // the caller would still report a durable deferral. Report the write.
    // Only a FAILED write is the broken promise. Matching 0 rows means the row
    // is not pending/sending (already terminal, or never durable — a composer
    // ask parks a row the caller owns), so nothing was left behind with a null
    // schedule and the deferral the caller reports is accurate.
    const deferred = await db("review_requests").where({ id: request.id, status: "pending" })
      .update({ scheduled_for: new Date(Date.now() + 30 * 60 * 1000) })
      .then(() => true).catch(() => false);
    if (!deferred) {
      logger.error(`[review] Deferring the manual request at the provider FAILED (requestId=${request.id}) — no retry is scheduled`);
      return false;
    }
    logger.info(`[review] Deferred manual request at the provider (requestId=${request.id} reason=visit_summary_bounced)`);
    return true;
  },

  /**
   * The UNAVAILABLE-summary deferral, verified the same way the park is
   * (Codex #4311 r28 P2). This branch does not park — it keeps the row and
   * schedules the retry itself — so a swallowed failure here leaves a pending
   * ask with a NULL scheduled_for: processScheduled only takes due rows with
   * a schedule, and packet recovery cannot re-create a manual ask, so the
   * request is lost while the caller is told it was deferred. Reports whether
   * the schedule is actually on the row.
   */
  async _deferAskForUnavailableSummary(request, nextAllowedAt) {
    // Same ownership rule as the park: a `sending` row is another sender's
    // claim (or this one's, already released by the handoff before it
    // refused), so the deferral only ever moves a `pending` row.
    const scheduled = await db("review_requests").where({ id: request.id, status: "pending" })
      .update({ scheduled_for: new Date(nextAllowedAt) })
      .then(() => true).catch(() => false);
    if (!scheduled) {
      logger.error(`[review] Scheduling the unavailable-summary retry FAILED (requestId=${request.id}) — no retry is scheduled`);
      return false;
    }
    return true;
  },

  async processScheduled() {
    await this.reconcileStrandedSends().catch((err) => logger.warn(`[review] stranded send reconciliation failed: ${err.message}`));
    // Terminate (not just skip) due requests whose customer was
    // soft-deleted: a row left 'pending' forever would become eligible
    // again — and fire very late — if the customer is ever restored.
    const terminated = await db("review_requests")
      .where({ status: "pending" })
      .whereNotNull("scheduled_for")
      .where("scheduled_for", "<=", new Date())
      .whereNull("sms_sent_at")
      .whereExists(function () {
        this.select(1)
          .from("customers")
          .whereRaw("customers.id = review_requests.customer_id")
          .whereNotNull("customers.deleted_at");
      })
      .update({ status: "suppressed" });
    if (terminated > 0) {
      logger.info(`[review] Suppressed ${terminated} scheduled requests (reason=customer-deleted)`);
    }

    const pending = await db("review_requests")
      .where({ status: "pending" })
      .whereNotNull("scheduled_for")
      .where("scheduled_for", "<=", new Date())
      .whereNull("sms_sent_at")
      // Never SMS-send an email-channel cadence touch. Email touches are
      // re-driven by processReviewSequences via review_sequences.next_run_at,
      // not this SMS scheduler.
      .where(function () {
        this.where("channel", "sms").orWhereNull("channel");
      })
      .whereNotExists(function () {
        this.select(1)
          .from("customers")
          .whereRaw("customers.id = review_requests.customer_id")
          .whereNotNull("customers.deleted_at");
      })
      .limit(20);

    let sent = 0;
    let held = 0;
    let refused = 0;
    for (const request of pending) {
      // Serialize each send under the SAME per-customer lock the manual send and
      // cadence-start paths take. Without this, a cadence start can suppress this
      // queued row + fire its Day-0 touch in the window between this row being
      // batched and sendSMS reading its status — delivering BOTH. The lock is
      // non-blocking: if a manual/cadence send for this customer holds it, we
      // skip the row this tick (it's picked up next tick, or was superseded).
      // recordHealth: false — per-customer mutual-exclusion lock, not a
      // scheduled job; recording it would grow job_health per customer.
      let out;
      try {
        out = await runExclusive(`review-send:${request.customer_id}`, async () => {
          const outcome = await this.sendSMS(request.id);
          if (outcome?.refused === "approved_phone_drift") {
            // Keep refusal cleanup under the lock so it cannot suppress a newer
            // operator-approved resend after another caller acquires the lock.
            const parked = await this._parkRequestVerified(request.id);
            logger.warn(`[review] Scheduled request refused for recipient drift (requestId=${request.id} parked=${parked})`);
          }
          return outcome;
        }, { recordHealth: false });
      } catch (rowErr) {
        // One row must never take the batch down with it. sendSMS now has
        // throw paths of its own — _askSpacingHold raises
        // REVIEW_RETRY_PERSISTENCE_FAILED when both the 3-day-rule hold write
        // and its fallback retry write fail, and the pin-persistence write
        // throws likewise — so a single row's DB trouble used to abort this
        // loop and leave every later due request unprocessed for the tick
        // (pre-push P1 on this merge). Count it held: nothing was delivered,
        // and the row keeps whatever retry ownership it had.
        held++;
        logger.error(`[review] Scheduled send threw (requestId=${request.id} code=${rowErr?.code || "n/a"} errType=${rowErr?.name || "Error"}): ${rowErr?.message}`);
        continue;
      }
      // Only a delivered send counts (codex #4156 r1 P2): a 3-day-rule or
      // send-window hold, a lookup deferral, a suppression or a skipped
      // lock left the customer without a message.
      if (out && out.sent === true) { sent++; continue; }
      if (out && out.refused === "approved_phone_drift") {
        refused++;
        continue;
      }
      held++;
    }
    if (sent > 0 || held > 0 || refused > 0)
      logger.info(`[review] Processed scheduled review requests (sent=${sent} held=${held} refused=${refused})`);
    return { sent, held, refused };
  },

  /**
   * Cron: send the single follow-up reminder, on Day 3 after the initial
   * review request. Only sends ONE follow-up, only to people who haven't
   * opened OR opened but didn't rate.
   *
   * Eligibility window: review SMS was sent on or before 2 ET-calendar-days
   * ago. Combined with the 10:00 AM ET cron schedule, this lands the followup
   * on the 3rd ET day after the original (e.g. Mon 8 AM or Mon 8 PM initial
   * → Wed 10 AM followup, regardless of original time of day).
   *
   * Per-customer dedup: a customer with multiple recent review_requests (e.g.
   * back-to-back services) only gets a single follow-up SMS. Sibling rows are
   * marked followup_sent so they stop appearing in eligibility windows on
   * subsequent cron runs.
   */
  async processFollowups() {
    // ET midnight at the start of "yesterday in ET" — anything sent before
    // this fell on (today - 2 ET days) or earlier in the ET calendar.
    const cutoff = parseETDateTime(
      `${etDateString(addETDays(new Date(), -1))}T00:00`,
    );
    const recentFollowupCutoff = new Date(Date.now() - 14 * 24 * 3600000); // 14 days

    // Terminally mark due follow-ups for soft-deleted customers as
    // handled (mirrors processScheduled): filtering alone leaves
    // followup_sent=false rows eligible forever, so a restored customer
    // would get a stale follow-up.
    const followupsClosed = await db("review_requests")
      .whereIn("status", ["sent", "opened"])
      // A texted ask only (email-only asks never get the text follow-up),
      // aged from the LATER channel: a Both email retried after the text
      // must not leave the row instantly follow-up eligible (r17 P2).
      .whereNotNull("sms_sent_at")
      .whereRaw("GREATEST(sms_sent_at, COALESCE(sent_at, sms_sent_at)) < ?", [cutoff])
      .where({ followup_sent: false })
      .whereExists(function () {
        this.select(1)
          .from("customers")
          .whereRaw("customers.id = review_requests.customer_id")
          .whereNotNull("customers.deleted_at");
      })
      .update({ followup_sent: true, followup_sent_at: new Date() });
    if (followupsClosed > 0) {
      logger.info(`[review] Closed ${followupsClosed} due follow-ups (reason=customer-deleted)`);
    }

    const nonPromoterDrafts = await db("review_requests")
      .whereIn("status", ["sent", "opened"])
      // A texted ask only (email-only asks never get the text follow-up),
      // aged from the LATER channel: a Both email retried after the text
      // must not leave the row instantly follow-up eligible (r17 P2).
      .whereNotNull("sms_sent_at")
      .whereRaw("GREATEST(sms_sent_at, COALESCE(sent_at, sms_sent_at)) < ?", [cutoff])
      .where({ followup_sent: false })
      .whereNull("rated_at")
      .where("score", "<", 8)
      .whereNotExists(function () {
        this.select(1)
          .from("customers")
          .whereRaw("customers.id = review_requests.customer_id")
          .whereNotNull("customers.deleted_at");
      })
      .orderByRaw("GREATEST(sms_sent_at, COALESCE(sent_at, sms_sent_at)) ASC")
      .limit(20);

    let internalFollowups = 0;
    for (const request of nonPromoterDrafts) {
      const customer = await db("customers")
        .where({ id: request.customer_id })
        .first();
      const customerName = customer
        ? `${customer.first_name || ""} ${customer.last_name || ""}`.trim()
        : "Unknown customer";
      const serviceLabel = request.service_type || "service";

      try {
        // A quiet owner alert (services/owner-alerts.js; Activity and the needs-me list). It was a text to
        // the owner's phone that reached nobody since about 2026-09-01, while the row below was still marked
        // followed up. Now the row is marked only once the alert row is written; otherwise the next run retries.
        const { fitAction } = require("./admin-alert-names");
        const result = await require("./owner-alerts").recordOwnerAlert("rating-no-feedback", {
          action: fitAction("Customers", customerName, [
            (who) => `call ${who} before any review ask`,
            (who) => `call ${who} about a low tap`,
          ]),
          why: `Tapped ${request.score} of 10 for ${serviceLabel.replace(/_/g, " ")} but left no comment.`,
          link: `/admin/customers?customerId=${encodeURIComponent(request.customer_id)}`,
          subject: { type: "customer", id: String(request.customer_id) },
          text: `Review follow-up needed: ${customerName} tapped ${request.score}/10 for ${serviceLabel} but did not submit feedback. Reach out before asking for a Google review.`,
          dedupeKey: `owner-alert:rating-no-feedback:${request.id}`,
          itemKeys: [String(request.id)],
          metadata: { customerId: request.customer_id },
        });
        if (!result?.ok || result.channel !== "in_app")
          throw new Error(result?.error || "owner alert not written");

        await db("activity_log")
          .insert({
            customer_id: request.customer_id,
            action: "review_draft_needs_followup",
            description: `Draft NPS ${request.score}/10 needs follow-up — ${serviceLabel}`,
            metadata: JSON.stringify({
              reviewRequestId: request.id,
              score: request.score,
              category: request.category,
              serviceType: request.service_type,
            }),
          })
          .catch((err) =>
            logger.warn(
              `[review] Draft follow-up activity skipped: ${err.message}`,
            ),
          );

        await db("review_requests").where({ id: request.id }).update({
          followup_sent: true,
          followup_sent_at: new Date(),
        });
        internalFollowups++;
      } catch (err) {
        logger.error(
          `[review] Draft low-score follow-up failed: ${err.message}`,
        );
      }
    }

    const eligible = await this._followupPendingBase(db("review_requests"))
      // Aged from the LATER channel: a Both email retried after the text
      // must not leave the row instantly follow-up eligible (r17 P2).
      .whereRaw("GREATEST(sms_sent_at, COALESCE(sent_at, sms_sent_at)) < ?", [new Date(Date.now() - ASK_SPACING_MS)])
      .whereRaw("(followup_next_attempt_at IS NULL OR followup_next_attempt_at <= ?)", [new Date()])
      .orderByRaw("GREATEST(sms_sent_at, COALESCE(sent_at, sms_sent_at)) ASC")
      .limit(20);

    let sent = 0;
    let suppressed = 0;
    let unrecordedDeliveries = 0;
    let unrecordedReleases = 0;
    const sentThisRun = new Set();
    const { resolveServiceContactSmsRecipient } = require("./recipient-optin");
    for (const candidate of eligible) {
      try {
        const held = await require("./review-ask-dispatch").dispatchReviewAsk(candidate.customer_id, async () => {
          const request = await db("review_requests").where({ id: candidate.id, followup_sent: false }).first();
          if (!request || !["sent", "opened"].includes(request.status) || request.rated_at
            || (request.score != null && request.score < 8)) return;
          if (request.service_record_id
            && await require("./visit-completion-summary").visitSummaryUncertainForRecord(request.service_record_id) !== false) return;
          // Dedup #1: another row in this same batch already triggered a followup
          if (sentThisRun.has(request.customer_id)) {
            await db("review_requests").where({ id: request.id }).update({
              followup_sent: true,
              followup_sent_at: new Date(),
            });

            suppressed++;
            return;
          }

          // Dedup #2: a sibling row already sent a followup to this customer recently
          const recentFollowup = await db("review_requests")
            .where({ customer_id: request.customer_id, followup_sent: true })
            .where("followup_sent_at", ">=", recentFollowupCutoff)
            .first();
          if (recentFollowup) {
            await db("review_requests").where({ id: request.id }).update({
              followup_sent: true,
              followup_sent_at: new Date(),
            });
            suppressed++;
            return;
          }

          const customer = await db("customers")
            .where({ id: request.customer_id })
            .first();
          // Dedup #3: CSR flagged the customer as already-reviewed (Customer 360 toggle).
          if (!customer || customer.deleted_at || customer.has_left_google_review) {
            await db("review_requests").where({ id: request.id }).update({
              followup_sent: true,
              followup_sent_at: new Date(),
            });
            suppressed++;
            return;
          }
          // Send-time guard: a tracked click since the visit ends the follow-up.
          if (OUTREACH.isAskTemplate(request.template_key) && await ClickGuard.askSuppressedByClick(request)) {
            await db("review_requests").where({ id: request.id }).update({ followup_sent: true, followup_sent_at: new Date() });
            logger.info(`[review] Follow-up suppressed (requestId=${request.id} reason=review_link_clicked)`);
            suppressed++;
            return;
          }
          // Tap pause: the Day-3 follow-up is an automatic text, whoever sent the first
          // ask: a tap in the last 180 days ends it.
          if (OUTREACH.isAskTemplate(request.template_key) && await ClickGuard.tapPauseActive(request.customer_id)) {
            await db("review_requests").where({ id: request.id }).update({ followup_sent: true, followup_sent_at: new Date() });
            logger.info(`[review] Follow-up suppressed (requestId=${request.id} reason=tap_pause)`);
            suppressed++;
            return;
          }
          const contact = await resolveServiceContactSmsRecipient(customer);
          if (!contact.phone) {
            // No consented SMS recipient — mark handled so this row can't sit
            // in the 20-row follow-up batch every run and starve later
            // customers (#2955 r4). Mirrors the scheduled-send suppression.
            await db("review_requests").where({ id: request.id }).update({ followup_sent: true, followup_sent_at: new Date() }).catch(() => {});
            suppressed++;
            return;
          }

          // Followup points straight at the GBP review form — they ignored the
          // tokenized rate page once, so reduce friction the second time. The
          // ask's stamped office rides along as the last-resort stored id so the
          // Day-3 follow-up can never target a different profile than the ask it
          // chases (codex #3285 r2).
          const location = resolveReviewLocationId(customer || {}, {
            storedLocationId: request.location_id || customer?.nearest_location_id || null,
          });
          const googleReviewUrl =
            REVIEW_LINKS[location] || REVIEW_LINKS["bradenton"];

          const body = await renderSmsTemplate(
            "review_request_followup",
            {
              first_name: firstNameFrom(contact.name) || customer.first_name || "",
              google_review_url: googleReviewUrl,
            },
            {
              workflow: "review_request_followup",
              entity_type: "review_request",
              entity_id: request.id,
            },
          );
          if (!body) {
            logger.warn(
              `[review] review_request_followup template missing/disabled (customerId=${customer.id} requestId=${request.id})`,
            );
            return;
          }

          // Reserve this best-effort reminder durably before provider handoff.
          // A crash/ambiguous provider exception keeps it handled rather than
          // risking a duplicate; only a definite unsent outcome reopens it.
          const reserved = await db("review_requests").where({ id: request.id, followup_sent: false }).update({
            followup_sent: true,
            followup_sent_at: new Date(),
            followup_reserved_at: new Date(),
          });
          if (!reserved) return;
          let result;
          try {
            const dispatch = () => sendCustomerMessage({
              to: contact.phone,
              body,
              channel: "sms",
              audience: "customer",
              purpose: "review_request",
              customerId: customer.id,
              identityTrustLevel: reviewSmsTrust(contact),
              entryPoint: "review_request_followup",
              metadata: {
                original_message_type: "review_followup",
                review_request_id: request.id,
                templateKey: "review_request_followup",
              },
            });
            result = request.service_record_id
              ? await require("./visit-completion-summary").reviewSendThroughSummaryHandoff(request.service_record_id, dispatch)
              : await dispatch();
          } catch (err) {
            if (!err?.providerOutcome) throw err;
            result = err.providerOutcome;
          }
          const deliveryOutcome = result?.deliveryOutcome;
          if (["VISIT_SUMMARY_UNCERTAIN", "VISIT_SUMMARY_STATE_UNAVAILABLE"].includes(result?.code)) {
            // The authoritative summary handoff refused before ever reaching
            // the provider -- a definite non-delivery, exactly like the
            // "Definite non-delivery" branch below. A transient DB error here
            // must not silently strand the row stamped followup_sent=true
            // with nothing sent -- retry once through the same reconciliation
            // path (codex P2, review-ask-legacy-serialization #4333). No
            // separate sms_log reservation exists to release for this call
            // site: this code returns BEFORE dispatch() ever runs (no
            // provider call, no seam reservation -- reviewSendThroughSummaryHandoff
            // only claims an sms_log-backed reservation when called with a
            // requestId, which this follow-up send never passes), so the
            // review_requests row's own followup_sent/followup_reserved_at
            // fields are the only reservation state to release here, same as
            // the sibling branch.
            const released = await stampWithRetry(() => db("review_requests").where({ id: request.id }).update({
              followup_sent: false, followup_sent_at: null, followup_reserved_at: null,
            }), `follow-up summary-block reservation release (requestId=${request.id})`);
            if (!released) unrecordedReleases++;
            return;
          }
          if (deliveryOutcome !== "accepted" && deliveryOutcome !== "not_sent") {
            logger.warn(`[review] Follow-up SMS delivery uncertain; reservation held (customerId=${customer.id} requestId=${request.id})`);
            return;
          }
          if (deliveryOutcome !== "accepted") {
            logger.warn(
              `[review] Follow-up SMS blocked/failed (customerId=${customer.id} requestId=${request.id} auditLogId=${result.auditLogId || "n/a"} code=${result.code || "UNKNOWN"})`,
            );
            if (
              result.sent === true || (result.blocked &&
              result.code !== "CONSENT_LOOKUP_FAILED" &&
              !result.retryable &&
              !result.deferred)
            ) {
              await db("review_requests").where({ id: request.id }).update({
                followup_sent: true,
                followup_sent_at: new Date(), followup_reserved_at: null,
              });
              suppressed++;
            } else {
              // Definite non-delivery: release the reservation so the row
              // stays eligible for a later attempt. A transient DB error here
              // must not silently strand the row stamped followup_sent=true
              // with nothing sent — retry once like the delivered stamp below.
              const released = await stampWithRetry(() => db("review_requests").where({ id: request.id }).update({
                followup_sent: false, followup_sent_at: null, followup_reserved_at: null,
              }), `follow-up reservation release (requestId=${request.id})`);
              if (!released) unrecordedReleases++;
            }
            return;
          }

          const deliveredAt = new Date();
          const stamped = await stampWithRetry(() => db("review_requests").where({ id: request.id }).update({
            followup_sent: true,
            followup_sent_at: deliveredAt,
            followup_delivered_at: deliveredAt,
            followup_reserved_at: null,
          }), `follow-up delivery stamp (requestId=${request.id})`);
          sentThisRun.add(request.customer_id);
          if (stamped) sent++;
          else unrecordedDeliveries++;
        });
        if (held?.blocked) {
          // Keep held customers out of the limited batch until their retry is due.
          await db("review_requests").where({ id: candidate.id, followup_sent: false }).update({
            followup_next_attempt_at: held.nextAllowedAt ? new Date(held.nextAllowedAt) : new Date(Date.now() + 15 * 60000),
          });
          logger.info(`[review] Follow-up held (requestId=${candidate.id} code=${held.code})`);
        }
      } catch (err) {
        logger.error(`[review] Follow-up dispatch failed: ${err.message}`);
      }
    }
    if (sent > 0 || suppressed > 0 || internalFollowups > 0) {
      logger.info(
        `[review] Follow-ups: ${sent} sent, ${suppressed} suppressed (dedup), ${internalFollowups} internal`,
      );
    }
    return {
      sent,
      suppressed,
      internalFollowups,
      ...(unrecordedDeliveries ? { unrecordedDeliveries } : {}),
      ...(unrecordedReleases ? { unrecordedReleases } : {}),
    };
  },

  // ════════════════════════════════════════════════════════════════
  // OUTREACH — manual sends + multi-touch cadence (Review Outreach tab)
  // ════════════════════════════════════════════════════════════════

  /**
   * Send a single review-ask "touch" on SMS or email, recording it in
   * review_requests with channel + template + sequence linkage so it flows
   * through the same NPS rate page, suppression, and analytics as every other
   * ask. Used by the manual Review Outreach send AND by each cadence step.
   *
   * The chosen template/body actually sends (audit O2): the {review_url}
   * placeholder always resolves to the tokenized /rate page, preserving the
   * happy→Google / issue→private gate on both channels.
   *
   * @returns {{ ok, sent?, deferred?, blocked?, terminal?, retryable?,
   *   reason?, code?, channel?, requestId?, nextAllowedAt? }}
   */
  async sendOutreachTouch({
    customer,
    channel = "sms",
    templateId = null,
    body: customBody = null,
    locationId,
    techName,
    serviceType,
    serviceDate,
    technicianId = null,
    serviceRecordId = null,
    scheduledServiceId = null,
    sequenceId = null,
    sequenceStep = null,
    triggeredBy = "admin",
    expiresAt,
    manageRetryVia = "cron",
    skipLegacyFollowup = false,
    // Render the CANONICAL 'review_request' sms_template (recorded with a
    // NULL template_key, like create()-minted asks) instead of defaulting a
    // template-less send to friendly_ask — the satisfaction fold needs the
    // canonical body incl. its {reservice_line} clause (codex #3285 r5b).
    canonicalTemplate = false,
    // Quick Links Email-only (owner ruling 2026-09-03): the operator chose
    // the channel, so an unavailable channel is a refusal, never a swap to
    // the other one. Default false keeps the cadence's cross-channel fallback.
    strictChannel = false,
    // Quick Links manual composer send (owner 10-01 ruling "send anytime"):
    // skips click guard and 72h spacing while preserving consent/opt-out,
    // already-reviewed, and duplicate/unresolved send locks.
    staffComposer, askContext, eveningCutoff,
  }) {
    if (templateId === "yearly_ask") return { ok: false, reason: "yearly_removed", terminal: true };
    if (!customer || !customer.id) return { ok: false, reason: "no_customer", terminal: true };
    if (customer.deleted_at) return { ok: false, reason: "deleted", terminal: true };
    if (customer.has_left_google_review) {
      return { ok: false, reason: "already_reviewed", terminal: true };
    }
    // Send-time guard (services/review-click-guard.js): the customer already
    // tapped a tracked review link since this ask's visit. Runs inside the
    // review-send lock (the sequence runner / sendGatedAsk hold it) so it
    // cannot race the click's own stop; terminal, so the cadence stops.
    // A cadence with no visit ids (admin-started) falls back to its own start.
    let fallbackAnchor = null;
    if (sequenceId) {
      // Any cadence: its own start is the fallback whenever its visit row is
      // gone (a deleted record), not only when it never had one.
      const seq = await db("review_sequences").where({ id: sequenceId }).first("created_at", "started_at");
      if (seq) fallbackAnchor = seq.created_at || seq.started_at;
    }
    // No visit AND no cadence (an operator one-off: Quick Links, admin,
    // tech-trigger, Intelligence Bar): the customer's newest completed visit.
    // Asks only: a private no-link check-in is never click-suppressed.
    // staffComposer (Quick Links) skips click guard per owner 10-01 ruling.
    if (!staffComposer && OUTREACH.isAskTemplate(templateId) && await ClickGuard.touchSuppressedByClick(customer.id, { serviceRecordId, scheduledServiceId, fallbackAnchor, newestVisitFallback: !sequenceId })) {
      logger.info(`[review] Touch suppressed (customerId=${customer.id} reason=review_link_clicked)`);
      return { ok: false, reason: "review_link_clicked", terminal: true };
    }

    // Cadence steps carry only serviceRecordId — recover the visit context the
    // legacy create() path preserves (technician_id drives the rate page's
    // tech photo, service_date the visit line; Codex P2, r1). Best-effort: a
    // lookup failure just sends without them.
    if (serviceRecordId && (!technicianId || !serviceDate || !techName || !serviceType)) {
      try {
        const sr = await db("service_records")
          .where({ "service_records.id": serviceRecordId })
          .leftJoin("technicians", "service_records.technician_id", "technicians.id")
          .select(
            "service_records.service_type",
            "service_records.service_date",
            "service_records.technician_id",
            "service_records.scheduled_service_id",
            "technicians.name as tech_name",
          )
          .first();
        if (sr) {
          technicianId = technicianId || sr.technician_id || null;
          serviceDate = serviceDate || sr.service_date || null;
          techName = techName || sr.tech_name || null;
          serviceType = serviceType || sr.service_type || null;
          // Same fallback as create(): legacy rows without a technician on the
          // service record inherit the assigned tech from the linked visit.
          if (!technicianId && sr.scheduled_service_id) {
            const ss = await db("scheduled_services")
              .where({ "scheduled_services.id": sr.scheduled_service_id })
              .leftJoin("technicians", "scheduled_services.technician_id", "technicians.id")
              .select("scheduled_services.technician_id", "technicians.name as tech_name")
              .first();
            if (ss?.technician_id) {
              technicianId = ss.technician_id;
              techName = techName || ss.tech_name || null;
            }
          }
        }
      } catch (err) {
        logger.warn(`[review] outreach visit-context recovery failed (serviceRecordId=${serviceRecordId}): ${err.message}`);
      }
    }
    // Record-less sequences (admin-schedule completion before the
    // service_records row exists) recover date/tech from the persisted visit
    // id instead (codex #3235 r8 P2) — without it a post-midnight smart send
    // would draft "today"/"just finished" copy the next morning.
    if (scheduledServiceId && (!serviceDate || !technicianId || !serviceType)) {
      try {
        const ss = await db("scheduled_services")
          .where({ "scheduled_services.id": scheduledServiceId })
          .leftJoin("technicians", "scheduled_services.technician_id", "technicians.id")
          .select(
            "scheduled_services.service_type",
            "scheduled_services.scheduled_date",
            "scheduled_services.technician_id",
            "technicians.name as tech_name",
          )
          .first();
        if (ss) {
          serviceDate = serviceDate || ss.scheduled_date || null;
          serviceType = serviceType || ss.service_type || null;
          technicianId = technicianId || ss.technician_id || null;
          techName = techName || ss.tech_name || null;
        }
      } catch (err) {
        logger.warn(`[review] outreach visit-context recovery failed (scheduledServiceId=${scheduledServiceId}): ${err.message}`);
      }
    }

    // SMS identity is consent-gated; EMAIL identity is not (the #2948
    // artifact covers texting only) — resolve them separately so an
    // unstamped contact still gets the email touch as themselves.
    const { getServiceContact } = require("./customer-contact");
    // The SMS identity also waits for a contact's own YES (recipient-optin.js).
    const { resolveServiceContactSmsRecipient } = require("./recipient-optin");
    const contact = await resolveServiceContactSmsRecipient(customer);
    const emailContact = getServiceContact(customer);

    // Load consent prefs once. Channel resolution is OPT-OUT-AWARE and honors
    // the per-type review_request_channel preference ('sms' | 'email' | 'both'):
    // a customer who opted out of SMS (or set review requests to email) but
    // allows email gets the email touch instead of stalling as "opted out".
    let prefs = null;
    let prefsLookupFailed = false;
    try {
      prefs = await db("notification_prefs").where({ customer_id: customer.id }).first();
    } catch {
      prefsLookupFailed = true;
    }
    // If we can't read the channel preferences, DON'T resolve a channel: the
    // downstream SMS wrapper doesn't enforce review_request_channel, so a
    // fallback to SMS could text an email-only customer. No row exists yet, so:
    //  • sequence → retryable: _runSequenceStep reschedules the step.
    //  • manual one-off → terminal: there's NO row for processScheduled to
    //    retry, so report a real failure rather than a false "queued" (the route
    //    maps retryable→202 queued, which would lie to the operator).
    if (prefsLookupFailed) {
      return manageRetryVia === "sequence"
        ? { ok: false, retryable: true, reason: "prefs_unavailable" }
        : { ok: false, terminal: true, reason: "prefs_unavailable" };
    }
    const reviewBlocked = !!prefs && prefs.review_request === false;
    const smsBlocked = reviewBlocked || (!!prefs && prefs.sms_enabled === false);
    // The email identity is the service contact as themselves; their OWN
    // email master switch (contact login) blocks the leg like the holder's
    // (the SMS identity already fell back to the holder in the resolver).
    const emailBlocked = reviewBlocked || (!!prefs && prefs.email_enabled === false)
      || await require("./contact-notification-prefs").contactDeclinesChannel(customer.id, emailContact, "email");
    // Hard suppression (DNC / wrong-number) on the phone — if the SMS block is
    // suppression-only, the cadence should fall back to email rather than stall.
    // sendCustomerMessage would also block it, but checking here lets the channel
    // resolver pick email (matching the candidate list's sms_suppressed → email).
    const phoneSuppressed = await phoneIsSuppressed(contact.phone);
    // SMS consent is re-checked downstream in sendCustomerMessage (fails closed
    // there), so a prefs-read blip can still attempt SMS. Email has NO downstream
    // consent gate, so it fails CLOSED: it requires an existing prefs row with
    // review + email enabled (parity with SMS's NO_CONSENT_RECORD on a missing
    // row) and a clean prefs read.
    const canSms = !!contact.phone && !smsBlocked && !phoneSuppressed;
    const canEmail = !!emailContact.email && !!prefs && !emailBlocked && !prefsLookupFailed;

    // A no-link private check-in (resolution_check / satisfaction_confirm) must
    // NEVER route to email — the only email template is review_request_email,
    // which carries a /rate link, so an email fallback would turn a recovery
    // message into a review ask (and bypass the cap, since send-request didn't
    // count it). Keep these SMS-only, ignoring the email channel preference.
    const noLinkSend = !!(templateId && OUTREACH.NO_LINK_TEMPLATE_KEYS.includes(templateId));

    // Per-type channel preference. Only 'email' is treated as an EXCLUSIVE
    // choice (it is never the column default, so it's deliberate): an 'email'
    // preference must not fall back to SMS. 'sms' is the backfill DEFAULT, so it
    // is NOT a deliberate opt-out — it must keep the email fallback / Day-4 email
    // step working. 'both' / unset allow either with fallback.
    const prefChannel = prefs && prefs.review_request_channel;
    const allowSms = canSms && (noLinkSend || prefChannel !== "email");
    const allowEmail = canEmail && !noLinkSend;
    let intended = noLinkSend ? "sms" : channel === "email" ? "email" : "sms";
    if (!noLinkSend && !strictChannel && prefChannel === "email") intended = "email";

    // The intended channel when allowed; else the other one unless the
    // operator chose the channel (strictChannel — Quick Links Email-only,
    // owner ruling 2026-09-03: an unavailable channel is a refusal, never a
    // swap); else nothing.
    const resolvedChannel = resolveChannelAndCutoff({
      intended, allowed: { sms: allowSms, email: allowEmail }, strictChannel, reviewBlocked, emailBlocked, smsBlocked, eveningCutoff,
    });
    if (resolvedChannel.outcome) return resolvedChannel.outcome;
    const { actualChannel } = resolvedChannel;

    // Effective template + what we RECORD for analytics. A manual send with no
    // chosen template defaults to the standard friendly ask (audit P1). Email
    // touches always render the review_request_email DB template, so we record
    // THAT for honest per-template attribution. An edited SMS body is persisted
    // (custom_body) so a provider retry re-sends the operator's copy
    // rather than reverting to the template.
    let persistedBody = actualChannel === "sms" && customBody && customBody.trim() ? customBody : null;
    // Controlled Day-0 composition (owner decision 2026-09-07): a cadence's
    // step-0 SMS ask is the day0_ask template rendered from verified fields —
    // never the LLM drafter, and never a draft persisted by an earlier
    // (deferred, never-submitted) attempt of this step: those drafts were
    // grounded on call history and carried the stale "today". Plans persisted
    // before the change still name friendly_ask at step 0; they get the same
    // body. Operator-provided copy still wins; first_treatment_ask keeps its
    // own template.
    // Tech voice (GATE_REVIEW_ASK_TECH_VOICE, owner rulings 2026-09-30/10-01):
    // no general texts, so the Day-0 touch is drafted like every other touch.
    const techVoice = sequenceId != null && require("../config/feature-gates").isEnabled("reviewAskTechVoice");
    // The Day-0 template stays the fallback either way; tech voice only
    // means the touch is drafted first (a failed draft still sends day0_ask).
    const day0Template = actualChannel === "sms" && !persistedBody && !noLinkSend && sequenceId != null
      && !canonicalTemplate
      && OUTREACH.isDay0ControlledAsk({ sequenceStep, channel: actualChannel, templateId });
    const day0Controlled = day0Template && !techVoice;
    // The tech-voice writer speaks AS the technician, so it gets the one the
    // RECORD resolves to (same rule as the {tech} sign-off below: the name
    // cached on the sequence can be a newer visit's technician).
    // A record technician whose name will not resolve gets NO name, never the
    // sequence's cached one (that cache can be a newer visit's technician).
    // A record-scoped cadence whose visit has no technician also gets no name.
    // The visit a tech-voice draft is about: the cadence's own visit. A
    // cadence with no visit (the admin page's manual "start sequence") has
    // no record to ground a draft in, so it sends the fixed copy and spends
    // no AI call. (Guessing a visit for it changed its click anchor, request
    // fields and same-day tie-breaks; reviewed and dropped on #5524.)
    // The visit's own service type decides (it gates the termite rule), read
    // from its record every touch. If it can't be read, the touch is not
    // drafted at all: a sequence's cached type is never trusted in its place.
    const voiceAnchor = !techVoice || !(serviceRecordId || scheduledServiceId) ? null
      : await (serviceRecordId
        ? db("service_records").where({ id: serviceRecordId }).first("service_type", "technician_id")
        : db("scheduled_services").where({ id: scheduledServiceId }).first("service_type", "technician_id"))
        .catch(() => null);
    const voiceVisitType = voiceAnchor?.service_type || null;
    // A cadence anchored only to its scheduled visit (enrolled before the
    // service record existed) reads the report from the record that visit has
    // by now, linked by scheduled_service_id.
    // Record first, like the visit-context recovery above: the completed
    // record's date, technician and type win over the scheduled row's.
    // service_records.scheduled_service_id is one-to-many: the CANONICAL
    // sibling is the record the visit's committed completion attempt pinned,
    // else the newest (the same rule closeout-status.js reads).
    const linkedRecord = serviceRecordId || !voiceVisitType || !scheduledServiceId ? null
      : await (async () => {
        const rows = await db("service_records").where({ scheduled_service_id: scheduledServiceId })
          .orderBy("created_at", "desc").select("id", "service_date", "technician_id", "service_type");
        const attempt = await require("./completion-attempts").completionStatusForService({ serviceId: scheduledServiceId }).catch(() => null);
        return (attempt?.serviceRecordId && rows.find((r) => r.id === attempt.serviceRecordId)) || rows[0] || null;
      })().catch(() => null);
    const voiceVisit = !voiceVisitType ? null : {
      serviceRecordId: serviceRecordId || linkedRecord?.id || null,
      serviceDate: linkedRecord?.service_date || serviceDate,
      // A linked record's technician wins even when it has none: the scheduled
      // technician was never verified on the completed visit.
      // A record-anchored cadence speaks only as that record's technician
      // (none = no name), never one the earlier recovery fell back to.
      technicianId: linkedRecord ? (linkedRecord.technician_id || null)
        : serviceRecordId ? (voiceAnchor?.technician_id || null) : technicianId,
      serviceType: linkedRecord?.service_type || voiceVisitType,
    };
    // The request row (rate page name / photo / date, tech attribution) must
    // describe the same visit the text speaks about: the linked record's
    // fields replace the scheduled row's before the row is written.
    // Same for a cadence anchored to its record from the start: the record's
    // own type and technician replace the sequence's cached ones.
    if (voiceVisit && serviceRecordId && !linkedRecord && voiceAnchor) {
      serviceType = voiceVisit.serviceType;
      if ((voiceVisit.technicianId || null) !== (technicianId || null)) {
        technicianId = voiceVisit.technicianId || null;
        techName = null;
      }
    }
    if (linkedRecord) {
      serviceRecordId = linkedRecord.id;
      serviceDate = voiceVisit.serviceDate;
      serviceType = voiceVisit.serviceType;
      if ((linkedRecord.technician_id || null) !== (technicianId || null)) {
        technicianId = linkedRecord.technician_id || null;
        techName = null; // resolved from technicianId below, never the scheduled tech's name
      }
    }
    const voiceTechId = voiceVisit?.technicianId || null;
    const voiceTechName = !techVoice ? techName
      : voiceTechId ? ((await technicianFirstName(voiceTechId)) || null)
        : null;
    // The request row carries the same technician's name the text speaks as
    // (the rate page shows it next to their photo).
    // ...whenever the visit is authoritative, including no name at all: a
    // sequence's cached name never rides along beside another tech's photo.
    if (voiceVisit) techName = voiceTechName;
    const smsTemplateId = canonicalTemplate
      ? null
      : day0Template
        ? OUTREACH.DAY0_ASK_TEMPLATE_KEY
        : templateId || (customBody && customBody.trim() ? null : "friendly_ask");
    // Canonical asks record a NULL template_key (ASK_TOUCH_SQL's canonical shape, matching create()-minted rows) — never 'custom'.
    let recordedTemplateKey = actualChannel === "email" ? "review_request_email" : (canonicalTemplate ? null : smsTemplateId || "custom");

    // Personalized ask body (GATE_REVIEW_ASK_PERSONALIZED): CADENCE SMS ask
    // touches only (sequenceId required — a CSR's one-off send keeps exactly
    // the template they picked; Codex P1, r1), and never the Day-0 touch
    // (controlled composition above). Operator-provided copy always wins;
    // private no-link check-ins and email touches keep their templates.
    // A null draft (gate off, no grounding, model down, failed verification,
    // or a recipient who isn't the account holder) falls through to the
    // template.
    // Always check recent cancellation / complaint / billing friction right
    // before ANY automated cadence SMS ask (fixed Day-0, day0Controlled,
    // follow-up, or retry) so a cancel text never gets a review
    // link (owner 2026-12-04). Manual sends (sequenceId == null) stay exempt.
    const frictionChecked = await precheckCommsFriction({ actualChannel, noLinkSend, customer, sequenceId, sequenceStep, voiceVisit, scheduledServiceId, serviceType, voiceTechName, techName, serviceDate });

    persistedBody = await require("./post-visit-followup").resolveCustomReviewBodyForSend({ channel: actualChannel, persistedBody, noLinkSend, sequenceStep, askContext, customer, contact, emailContact, voiceVisit, voiceTechName, techName });

    if (actualChannel === "sms" && !persistedBody && !noLinkSend && sequenceId != null && !day0Controlled) {
      // Identity guard (Codex P1, r1): the SMS goes to the RESOLVED service
      // contact. The account's call/SMS history only belongs to the account
      // holder — when the recipient is someone else (tenant, buyer, realtor),
      // skip drafting entirely so their message can't carry the account
      // holder's name or private conversation details. Checked BEFORE retry
      // reuse: a draft persisted for the account holder must not be re-sent
      // to a recipient who changed between attempts (Codex P1, r2).
      const recipientIsAccountHolder = !!(contact.phone && customer.phone
        && (toE164(contact.phone) || contact.phone) === (toE164(customer.phone) || customer.phone));

      // Retry reuse: a deferred/transiently-failed step re-enters here with no
      // customBody — reuse the draft already persisted for this exact step so
      // one touch can never send two different drafts (Codex P2, r1).
      // Step 0 is the fixed line (never reused) unless GATE_REVIEW_ASK_DAY0_COMMS is on.
      const fixedDay0 = isFixedDay0CadenceStep(techVoice, sequenceStep);
      if (recipientIsAccountHolder && !fixedDay0) {
        try {
          const prior = await db("review_requests")
            // Channel-scoped (codex #3235 r1 P2): a step that flipped
            // email→SMS between attempts must not resend the email intro
            // (no {review_url}, wrong shape) as the SMS body.
            .where({ sequence_id: sequenceId, sequence_step: sequenceStep, channel: "sms" })
            .whereNotNull("custom_body")
            .orderBy("created_at", "desc")
            .first();
          // A tech-voice draft speaks about its own day ("this morning",
          // "today"), so it is reused only on the ET calendar day it was
          // written; a retry that crosses midnight drafts afresh.
          const { etCalendarDayOf } = require("../utils/datetime-et");
          // Reused only in the mode that wrote it: under tech voice, a draft
          // the tech-voice writer made (fact-checked) on this same ET day;
          // with the switch off, never a tech-voice draft (it may say
          // "today" and would be recorded as personalized).
          const priorTechVoice = /_tech_voice$/.test(String(prior?.template_key || ""));
          const sameDay = techVoice
            ? priorTechVoice && !!prior?.created_at && etCalendarDayOf(prior.created_at) === etCalendarDayOf(new Date())
            : !priorTechVoice;
          // A draft from the older personalized writer is re-checked against
          // today's rules before reuse (neutral wording, Google named): one
          // saved before them ("Reply if anything's off") is dropped and the
          // step drafts afresh.
          // A tech-voice draft speaks as a technician about a visit type: it is
          // reused only while the row's attribution still matches the visit.
          const sameAttribution = !priorTechVoice || ((prior.technician_id || null) === (technicianId || null)
            && (prior.service_type || null) === (serviceType || null)
            && (prior.service_record_id || null) === (serviceRecordId || null)
            && (prior.service_date ? etCalendarDayOf(prior.service_date) : null) === (serviceDate ? etCalendarDayOf(serviceDate) : null));
          const reusable = prior?.custom_body && sameDay && sameAttribution && (priorTechVoice
            || require("./review-ask-drafter").verifyDraftBody(prior.custom_body,
              { firstName: firstNameFrom(contact.name) || customer.first_name || "" }) === null);
          if (reusable) persistedBody = prior.custom_body;
        } catch { /* reuse is best-effort; a fresh draft is still verified */ }
      }

      if (!persistedBody && recipientIsAccountHolder) {
        const Drafter = require("./review-ask-drafter");
        // The drafter's date is the day the visit was worked when that is earlier than
        // the record's date (a late close stamps the close day): review-visit-day.js,
        // owner 2026-10-27. The request row keeps the record's date.
        const { draftServiceDate } = require("./review-visit-day");
        const draftInput = {
          customer,
          recipientFirstName: firstNameFrom(contact.name) || customer.first_name || "",
          serviceType,
          techName,
          sequenceStep,
          serviceDate,
        };
        const drafted = techVoice
          ? await (voiceVisit ? Drafter.draftTechVoice({ ...draftInput, recipientName: contact.name, techName: voiceTechName, serviceRecordId: voiceVisit.serviceRecordId, scheduledServiceId, serviceDate: await draftServiceDate({ recordDate: voiceVisit.serviceDate, serviceRecordId: voiceVisit.serviceRecordId, scheduledServiceId }), serviceType: voiceVisit.serviceType, sequenceId, channel: "sms", frictionChecked }) : null)
          : await Drafter.draftAskBody({ ...draftInput, serviceDate: await draftServiceDate({ recordDate: serviceDate, serviceRecordId, scheduledServiceId }) });
        // A draft that repeats an earlier touch throws HeldTouch: nothing is
        // sent for this step (the sequence runner records the hold).
        if (drafted) persistedBody = drafted;
      }
      // Analytics provenance (Codex P1, r1): personalized touches must not be
      // credited to the control template — the outreach funnel groups by
      // template_key, so a gated rollout is only measurable with a distinct
      // variant key. Body resolution is unaffected (custom_body wins first;
      // _sendOutreachSms renders from the real templateId param).
      if (persistedBody) {
        recordedTemplateKey = `${smsTemplateId || "custom"}_${techVoice ? "tech_voice" : "personalized"}`;
      }
    }

    // Personalized EMAIL intro (same gate; owner 2026-08-05 — the email is
    // the touch that actually converted, so it gets the grounded opener too).
    // Cadence touches only, and only when the resolved email recipient IS the
    // account holder (same identity guard as SMS: the account's history must
    // not leak into a tenant/realtor's inbox). The drafted paragraph is
    // persisted on custom_body for retry reuse; the CTA button still carries
    // the tokenized link — the paragraph never does. Only when the ACTIVE
    // template version actually renders {{intro_paragraph}} (codex #3235 r6
    // P2): an operator-edited/republished version without the variable would
    // silently ignore the draft — paying for the LLM call and crediting
    // control copy to the personalized variant.
    // Tech voice drafts the review TEXTS only (owner ruling 2026-10-02): the
    // review email keeps its fixed company-voice copy, since a drafted tech
    // paragraph inside a company-signed email reads as two voices. A
    // tech-voice email (its own closing and sign-off) comes with the review
    // page work.
    if (actualChannel === "email" && !persistedBody && sequenceId != null && !techVoice
      && await this._emailIntroVariableActive()) {
      const recipientIsAccountHolder = !!(emailContact?.email && customer.email
        && String(emailContact.email).trim().toLowerCase() === String(customer.email).trim().toLowerCase());
      if (recipientIsAccountHolder) {
        try {
          const prior = await db("review_requests")
            // Channel-scoped (codex #3235 r1 P2): a step that flipped
            // SMS→email between attempts must not inject the persisted SMS
            // draft — its single-brace {review_url} placeholder would render
            // literally in the email paragraph.
            .where({ sequence_id: sequenceId, sequence_step: sequenceStep, channel: "email" })
            .whereNotNull("custom_body")
            .orderBy("created_at", "desc")
            .first();
          // Never a tech-voice draft (it may say "today" and would be
          // recorded as personalized), and an older personalized intro only
          // if it still passes today's checks (neutral wording, Google named).
          const priorTechVoice = /_tech_voice$/.test(String(prior?.template_key || ""));
          const reusable = prior?.custom_body && !priorTechVoice
            && require("./review-ask-drafter").verifyEmailIntro(prior.custom_body,
              { firstName: firstNameFrom(emailContact.name) || customer.first_name || "" }) === null;
          if (reusable) persistedBody = prior.custom_body;
        } catch { /* reuse is best-effort; a fresh draft is still verified */ }
        if (!persistedBody) {
          const Drafter = require("./review-ask-drafter");
          const draftInput = {
            customer,
            recipientFirstName: firstNameFrom(emailContact.name) || customer.first_name || "",
            serviceType,
            techName,
            sequenceStep,
            // The day the visit was worked, as for the SMS drafts (review-visit-day.js).
            serviceDate: await require("./review-visit-day").draftServiceDate({ recordDate: serviceDate, serviceRecordId, scheduledServiceId }),
          };
          const drafted = await Drafter.draftEmailIntro(draftInput);
          if (drafted) persistedBody = drafted;
        }
        if (persistedBody) {
          recordedTemplateKey = "review_request_email_personalized";
        }
      }
    }

    // Cap-exempt provenance survives the email fallback (codex #3235 r1 P1):
    // an email-only/email-preferred customer's FIRST-TREATMENT ask resolves
    // to email — recorded as a review_request_email* key it would count
    // toward the cap/cooldown and deterministically block the final-visit
    // cadence. Record it under first_treatment_ask_email* instead (both
    // listed in CAP_EXEMPT_TEMPLATE_KEYS; ASK_TOUCH_SQL still counts them
    // as asks for the funnel and supersede guards).
    if (actualChannel === "email" && templateId && OUTREACH.CAP_EXEMPT_TEMPLATE_KEYS.includes(templateId) && !noLinkSend) {
      recordedTemplateKey = persistedBody ? `${templateId}_email_personalized` : `${templateId}_email`;
    }

    // A no-link template (resolution_check / satisfaction_confirm) is a PRIVATE
    // check-in, not a review ask — so it must NOT trigger the legacy Day-3
    // straight-to-Google follow-up (processFollowups), which would turn the
    // recovery message into a public review request.
    const smsTpl = actualChannel === "sms" && smsTemplateId ? OUTREACH.getOutreachTemplate(smsTemplateId) : null;
    const isNoLinkSms = !!smsTpl && !smsTpl.body.includes("{review_url}");

    const token = generateToken();
    const [request] = await db("review_requests")
      .insert({
        token,
        customer_id: customer.id,
        service_record_id: serviceRecordId,
        location_id: locationId || resolveLocation(customer),
        technician_id: technicianId || null,
        tech_name: techName || null,
        service_type: serviceType || null,
        service_date: serviceDate || null,
        triggered_by: triggeredBy,
        channel: actualChannel,
        template_key: recordedTemplateKey,
        custom_body: persistedBody,
        sequence_id: sequenceId,
        sequence_step: sequenceStep,
        status: "pending",
        // Sequence touches, no-link check-ins AND one-ask-by-design templates
        // (first_treatment_ask sent manually — codex #3235 r12 P1) skip the
        // legacy Day-3 followup.
        // skipLegacyFollowup: the portal satisfaction ask opts out. Folding
        // that path into the outreach machinery must not silently ADD a
        // customer touch it never had — the Day-3 follow-up is a separate
        // decision for the owner to make, not a side effect of the fold.
        followup_sent: sequenceId || isNoLinkSms || skipLegacyFollowup || (templateId && OUTREACH.CAP_EXEMPT_TEMPLATE_KEYS.includes(templateId)) ? true : false,
        expires_at: expiresAt || new Date(Date.now() + 14 * 86400000).toISOString(),
      })
      .returning("*");

    // codex #4331 P2: a prior attempt AT THIS EXACT sequence step that came
    // back ambiguous (not accepted, not a definitive not_sent) is marked
    // 'failed' by _applyOutreachSendResult, but its sms_log reservation is
    // deliberately kept 'sending' as 72h ask-spacing evidence rather than
    // released there. This fresh row is what the sequence runner minted to
    // retry that same step — a NEW review_requests id, so the seam can never
    // key a release/promote back to the old row again once this attempt
    // takes over. Release it now, before this row's own reservation is
    // taken, so it stops accumulating as a permanently orphaned reservation
    // (invisible to reconcileStrandedSends, which only scans review_requests
    // rows still 'sending' — this one is 'failed'). Best-effort: a failure
    // here must not block the retry it is only cleaning up after.
    if (sequenceId != null) {
      try {
        const priorAttempts = await db("review_requests")
          .where({ sequence_id: sequenceId, sequence_step: sequenceStep })
          .whereNot("id", request.id)
          // A row still 'sending' is another attempt's live claim — its
          // provider request may be in flight — never touched here; only
          // the stranded-send reconciliation resolves that one.
          .whereNot("status", "sending")
          .select("id");
        for (const prior of priorAttempts) {
          // Retried once (codex #4331 P2, r2) — a transient blip on this
          // delete must not silently abandon the reservation for good: this
          // is the SAME DB the retry itself just sent successfully through,
          // so a retry clears it almost every time it can occur at all.
          const released = await stampWithRetry(
            () => releaseUnsentReservation({ requestId: prior.id, customerId: request.customer_id }),
            `prior cadence step reservation release (priorRequestId=${prior.id})`,
          );
          if (!released) {
            // Both attempts failed. Leave durable ownership instead of
            // abandoning it after one failure: mark the reservation
            // release_pending so reconcileStrandedSends' own release-pending
            // pass retries the SAME delete on its next tick — it stays
            // accountable rather than hidden and permanently counted stale
            // with nothing left responsible for it. Read-merge-write (this
            // file's existing convention for a jsonb metadata column) rather
            // than a raw concat, so the mock DB harnesses used across this
            // file's own tests don't need a raw() implementation.
            try {
              const reservationRow = await db("sms_log")
                .where({ status: "sending", customer_id: request.customer_id })
                .whereRaw("metadata->>'review_request_id' = ?", [String(prior.id)])
                .whereRaw("metadata->>'review_ask_reservation' = 'true'")
                .first("id", "metadata");
              if (reservationRow) {
                const existingMeta = typeof reservationRow.metadata === "string"
                  ? JSON.parse(reservationRow.metadata)
                  : (reservationRow.metadata || {});
                await db("sms_log").where({ id: reservationRow.id })
                  .update({ metadata: JSON.stringify({ ...existingMeta, release_pending: true }) });
              }
            } catch (markErr) {
              logger.error(`[review] marking a prior reservation release_pending failed (priorRequestId=${prior.id}): ${markErr.message}`);
            }
          }
        }
      } catch (err) {
        logger.warn(`[review] releasing a prior cadence step's reservation failed (sequenceId=${sequenceId} step=${sequenceStep} errType=${err?.name || "Error"})`);
      }
    }

    const reviewUrl = await buildReviewUrl(request, customer.id);

    // First name only (codex #3235 r2 P2): a full technician name blows the
    // one-segment budget on the {tech}-bearing templates, and the customer
    // knows the tech by first name anyway. A cadence touch signs with the
    // technician the RECORD resolves to (technician_id recovered above) ahead
    // of the name persisted on the sequence — that name is a cache written
    // at enrollment, and pre-deployment enrollments could cache a newer
    // visit's technician (codex #4139 r3). A manual send keeps the
    // operator's techName.
    const recordTechFirst = sequenceId != null && technicianId ? await technicianFirstName(technicianId) : null;
    const techFirst = recordTechFirst || firstNameFrom(techName) || (await technicianFirstName(technicianId)) || null;
    const vars = {
      first: firstNameFrom(contact.name) || customer.first_name || "",
      tech: techFirst || TECH_FALLBACK_SMS,
      // {sender} (day0_ask): the technician on the record, else the company —
      // the "Your tech" SMS fallback must not become "Your tech with Waves".
      sender: techFirst ? `${techFirst} with Waves` : OUTREACH.SENDER_FALLBACK,
      service_type: serviceType || "service",
      review_url: reviewUrl,
    };

    const dispatch = () => actualChannel === "email"
      ? this._sendOutreachEmail({ request, customer, contact: emailContact, reviewUrl, techName, manageRetryVia, introParagraph: persistedBody })
      : this._sendOutreachSms({ request, customer, contact, vars, templateId: smsTemplateId, customBody: persistedBody ?? customBody, manageRetryVia });
    // The runner owns the sequence lock. Private check-ins are not asks.
    if (sequenceId != null || noLinkSend) return dispatch();
    const result = await require("./review-ask-dispatch").dispatchReviewAsk(
      customer.id,
      dispatch,
      { skipSpacing: Boolean(staffComposer) },
    );
    if (!result?.code?.startsWith("REVIEW_")) return result;
    const nextAllowedAt = result.nextAllowedAt || new Date(Date.now() + 15 * 60000).toISOString();
    if (actualChannel === "email") {
      // No provider was called and no worker owns an email retry. Remove the
      // fresh attempt so it cannot inflate email-touch/sent reporting.
      // Retried once (codex #4332 P2, r2): the delete is a fresh, healthy-DB
      // write for REVIEW_ASK_SPACING/REVIEW_SEND_BUSY (both decided without
      // ever touching a flaky resource), so a retry clears the transient
      // blip that caused the first attempt to fail almost every time it can
      // occur at all. Only a genuine REVIEW_HISTORY_UNAVAILABLE outage is
      // likely to survive the retry too.
      const cleaned = await stampWithRetry(
        () => db.transaction(async (trx) => {
          const removed = await trx("review_requests").where({ id: request.id, status: "pending" }).del();
          if (removed) await trx("short_codes").where({ kind: "review", entity_type: "review_requests", entity_id: String(request.id) }).del();
        }),
        `blocked email ask cleanup (requestId=${request.id})`,
      );
      if (!cleaned) {
        // Both delete attempts failed. A left-'pending' row has no retry
        // owner and no scheduled_for — nothing will ever move it again, so
        // it would sit forever reading as a live queued ask to the review
        // queue and, worse, accumulate across every future retry that hits
        // the same outage. Fall back to the same terminal status every
        // other unsendable ask in this file resolves to (codex #4332 P2,
        // r2) so it stops looking active. This is a plain single-row
        // update, not the delete-plus-cascade above, so it survives
        // everything but the DB itself being unreachable.
        await db("review_requests").where({ id: request.id, status: "pending" })
          .update({ status: "suppressed" })
          .catch((markErr) => logger.error(`[review] blocked email ask fallback suppression failed (requestId=${request.id}): ${markErr.message}`));
      }
      return { ok: false, blocked: true, channel: "email",
        code: result.code, reason: result.reason, nextAllowedAt, httpStatus: result.httpStatus };
    }
    return this._applyOutreachSendResult(request,
      { ...result, deliveryOutcome: "not_sent", deferred: true, nextAllowedAt }, manageRetryVia, "sms");
  },

  async _sendOutreachSms({ request, customer, contact, vars, templateId, customBody, manageRetryVia }) {
    // Filled in by the handoff with the claim this attempt took, so any
    // bookkeeping below names THIS sender's claim and never another's.
    const sendClaim = {};
    const tpl = templateId ? OUTREACH.getOutreachTemplate(templateId) : null;
    let rawBody =
      typeof customBody === "string" && customBody.trim() ? customBody : tpl ? tpl.body : null;
    let prerendered = null;
    if (!rawBody) {
      // No outreach template and no custom body = the CANONICAL ask. Render
      // the same 'review_request' sms_template ReviewService.sendSMS falls
      // back to — including the {reservice_line} supply #3288 wired into
      // that template's render sites. This is how the gated satisfaction ask
      // keeps the free re-service clause the pre-fold path carried
      // (codex #3285 r5b); template lookup failure stays terminal.
      try {
        const smsTpl = require("../routes/admin-sms-templates");
        prerendered = await smsTpl.getTemplate("review_request", {
          first_name: vars.first || "",
          review_url: vars.review_url,
          tech_name: vars.tech || null,
          reservice_line: await require("./reservice-link").reserviceLineForCustomer(customer.id),
        });
      } catch { /* template lookup failed → terminal below */ }
      if (!prerendered) {
        await db("review_requests").where({ id: request.id }).update({ status: "failed" }).catch(() => {});
        return { ok: false, reason: "no_template", terminal: true, requestId: request.id };
      }
    }
    // Whether a /rate link is required is determined by the SELECTED TEMPLATE,
    // not the (possibly edited) body — so an operator who edits {review_url} out
    // of an ask template still gets the link appended rather than sending an ask
    // with no way to act on it. A pure custom body with no template is treated
    // as an ask (require the link); the issue/check-in templates carry no link.
    const isNoLink = !!(tpl && !tpl.body.includes("{review_url}"));
    const requiresLink = !isNoLink && (tpl ? tpl.body.includes("{review_url}") : true);
    // For a no-link check-in, force review_url empty so ANY {review_url} the
    // operator left/added in the edited body renders to nothing — send-request
    // skipped cap/cooldown for this template, so it must never carry a review link.
    const renderVars = isNoLink ? { ...vars, review_url: "" } : vars;
    // The canonical fallback arrives fully rendered by getTemplate (its own
    // placeholder set incl. reservice_line) — never re-run the outreach
    // renderer over it.
    let body = prerendered
      ?? OUTREACH.renderOutreachBody(rawBody, renderVars, { requireLink: requiresLink });
    // A tech-voice draft is verified to fit two segments around the SHORT
    // link. When the shortener degrades to the full tokenized URL, the draft
    // could render to three; send the step's fixed template instead and
    // record it as such (the template copy is short enough to absorb the
    // long link within the existing one-extra-segment trade below).
    if (/_tech_voice$/.test(String(request.template_key || "")) && customBody && !isNoLink) {
      const { countSegments } = require("./messaging/segment-counter");
      // Counted as delivered: sendCustomerMessage strips the URL scheme.
      const { stripSmsUrlScheme } = require("./messaging/sms-link-policy");
      const rendered = require("./messaging/gsm-normalize").normalizeGsmPunctuation(stripSmsUrlScheme(body));
      if (countSegments(rendered).segmentCount > 2) {
        // The step's own template, else the standard ask when the plan named
        // a key the registry does not have.
        const fallbackId = tpl ? templateId : "friendly_ask";
        const fallbackTpl = tpl || OUTREACH.getOutreachTemplate(fallbackId);
        body = OUTREACH.renderOutreachBody(fallbackTpl.body, renderVars, { requireLink: true });
        logger.info(`[review] tech-voice draft over two segments with the long link — template sent (requestId=${request.id} template=${fallbackId})`);
        // The row must say what is actually sent: if the stamp can't be
        // written, send nothing now and retry the step (nothing reserved or
        // sent yet), rather than send the template under a tech-voice row.
        try {
          await db("review_requests").where({ id: request.id }).update({ template_key: fallbackId, custom_body: null });
        } catch (err) {
          logger.warn(`[review] tech-voice long-link fallback stamp failed — retrying the step (requestId=${request.id}): ${err.message}`);
          // The canonical outcome routing keeps retry ownership right: a
          // cadence touch goes back to the SEQUENCE runner (row failed, step
          // retryable), never to processScheduled, which would resend the
          // row's stale draft and bypass this fallback.
          return this._applyOutreachSendResult(request,
            { deliveryOutcome: "not_sent", retryable: true, code: "FALLBACK_STAMP_FAILED" }, manageRetryVia, "sms");
        }
        request.template_key = fallbackId;
        // The review page: this request now carries the fixed text, not the
        // draft recorded for it (best effort, never blocks the send).
        await require("./review-ask-drafts").recordDraft(
          { customer: { id: request.customer_id }, sequenceId: request.sequence_id || null, sequenceStep: request.sequence_step ?? null, channel: "sms" },
          { outcome: "fallback", reason: "long_link", requestId: request.id },
        );
      }
    }

    // Segment observability (codex #3235 r3): the one-segment contract is
    // enforced on template copy and drafter output against the SHORT link;
    // when the shortener degrades, shortenOrPassthrough falls back to the
    // full tokenized URL (~112 GSM chars) and a second segment is the
    // deliberate trade — no ask copy fits one segment around that URL, and
    // dropping the ask or the link would cost more than the extra segment.
    // Log it so a shortener outage is visible instead of silent spend.
    try {
      const { countSegments } = require("./messaging/segment-counter");
      const seg = countSegments(require("./messaging/gsm-normalize").normalizeGsmPunctuation(body));
      if (seg.segmentCount > 1) {
        logger.warn(`[review] outreach SMS rendered to ${seg.segmentCount} segments (requestId=${request.id} template=${request.template_key || "custom"}) — likely short-url fallback`);
      }
    } catch { /* observability only */ }

    // Reserve asks before the provider boundary. A transport timeout/reset can
    // happen after Twilio accepted, so only an explicit not_sent result releases
    // this evidence. No-link check-ins retain their ordinary retry semantics.
    let result;
    let reservation = null;
    let providerStarted = false;
    let deliveryOutcome = null;
    try {
      if (OUTREACH.isAskTemplate(request.template_key)) {
        reservation = await reserveForRequest({ request, to: contact.phone, body, fromPhone: TWILIO_NUMBERS.getOutboundNumber(request.location_id) });
      }
      providerStarted = true;
      result = await sendCustomerMessage({
        to: contact.phone,
        body,
        channel: "sms",
        audience: "customer",
        purpose: "review_request",
        customerId: customer.id,
        identityTrustLevel: reviewSmsTrust(contact),
        entryPoint: "review_outreach_touch",
        metadata: {
          ...(request.sequence_id ? { review_sequence_id: request.sequence_id } : {}),
          // Stamped onto the sms_log row at send time so the stranded-send
          // reconciliation can prove this touch left regardless of template.
          review_request_id: request.id,
          // Only the canonical fallback (`prerendered`) is an sms_templates
          // render — a custom body or the code-defined outreach-templates
          // registry (OUTREACH.getOutreachTemplate) is neither, so it never
          // gets a guessed templateKey.
          ...(prerendered ? { templateKey: "review_request" } : {}),
        },
        preDispatchCheck: () => this._visitSummaryPreDispatch(request.service_record_id),
        withSmsHandoff: (dispatch) => require("./visit-completion-summary").reviewSendThroughSummaryHandoff(request.service_record_id, dispatch, undefined, { requestId: request.id, claimRef: sendClaim }),
      });
      deliveryOutcome = result?.deliveryOutcome;
    } catch (err) {
      const providerOutcome = err?.providerOutcome || null;
      const uncertain = providerStarted && !!reservation && providerOutcome?.deliveryOutcome !== "not_sent";
      const applyKnownOutcome = async () => {
        try {
          const applied = await this._applyOutreachSendResult(request, providerOutcome, manageRetryVia, "sms", sendClaim);
          if (providerOutcome?.deliveryOutcome === "accepted" || providerOutcome?.deliveryOutcome === "not_sent") {
            await releaseUnsentReservation({ requestId: request.id });
          }
          return applied;
        } catch (bookErr) {
          logger.error(`[review] outreach SMS post-handoff bookkeeping failed after a throw (requestId=${request.id} errType=${bookErr?.name || "Error"})`);
          if (providerOutcome?.deliveryOutcome === "accepted") {
            await promoteReviewSmsReservation({ reservation });
            return { ok: true, sent: true, channel: "sms", requestId: request.id, auditLogId: providerOutcome.auditLogId };
          }
          return { ok: false, deferred: true, uncertain: true, channel: "sms", requestId: request.id, code: providerOutcome?.code };
        }
      };
      // A provider ACCEPT that surfaced as a throw is definitive: stamp it
      // sent rather than leaving the row for reconciliation.
      if (providerOutcome?.deliveryOutcome === "accepted") return applyKnownOutcome();
      // A row the handoff left `sending` had its provider request made and
      // the response lost: it stays marked for the stranded-send
      // reconciliation (which proves or releases it), never reset here into
      // a row the scheduler or the sequence would send again. This runs
      // before the explicit-uncertain hold below because that hold rewrites
      // the row to `deferred`, which would take it away from the reconciler.
      if (await this._providerOutcomeUnknown(request.id)) {
        logger.error(`[review] outreach SMS outcome unknown after dispatch (requestId=${request.id} errType=${err?.name || "Error"})`);
        return { ok: false, retryable: false, uncertain: true, reason: "provider_uncertain", channel: "sms", requestId: request.id };

      }
      if (isExplicitlyUncertainOutcome(providerOutcome)) return applyKnownOutcome();
      if (!uncertain) await releaseUnsentReservation({ requestId: request.id });
      if (manageRetryVia === "cron") {
        await db("review_requests")
          .where({ id: request.id }).whereNot({ status: "sending" })
          .update({ status: "pending", scheduled_for: new Date(Date.now() + (uncertain ? ASK_SPACING_MS : 5 * 60 * 1000)) })

          .catch(() => {});
      } else {
        await db("review_requests").where({ id: request.id }).whereNot({ status: "sending" }).update({ status: "failed" }).catch(() => {});
      }
      logger.error(`[review] outreach SMS send threw (requestId=${request.id} errType=${err?.name || "Error"})`);
      return { ok: false, retryable: true, deferred: uncertain, channel: "sms", requestId: request.id,
        ...(uncertain ? { reason: "provider_uncertain", nextAllowedAt: new Date(reservation.reservedAt.getTime() + ASK_SPACING_MS) } : {}) };
    }

    // The claim belongs to another sender (Codex #4311 r29 P1): report it and
    // write nothing — every branch below would mark a row this send does not
    // own, including the park, which deletes it outright.
    if (result?.code === "REVIEW_CLAIM_LOST") {
      await releaseUnsentReservation({ requestId: request.id });
      logger.warn(`[review] outreach SMS handoff found the claim taken by another sender (requestId=${request.id})`);
      return { ok: false, retryable: false, claimLost: true, channel: "sms", requestId: request.id, reason: "review_claim_lost" };
    }
    const summaryVerdict = this._visitSummaryVerdictOutcome(result, request);
    if (summaryVerdict) {
      await releaseUnsentReservation({ requestId: request.id });
      // Parked: the parking operation removed or will remove the durable
      // row; unreadable: keep the ask pending for a later pass.
      if (summaryVerdict.reason === "summary_state_unavailable") {
        if (!await this._deferAskForUnavailableSummary(request, summaryVerdict.nextAllowedAt)) {
          return { ...summaryVerdict, deferred: false, reason: "visit_summary_defer_failed" };
        }
      } else if (!await this._parkAskAtProviderBoundary(request)) {
        // Nothing durable was written: no cron will pick this row up, so the
        // caller must retry now rather than trust a scheduled retry.
        return { ...summaryVerdict, deferred: false, reason: "visit_summary_park_failed" };
      }
      return summaryVerdict;
    }
    // A RETURNED provider failure is as ambiguous as a thrown one (pre-push
    // P1): the Twilio adapter catches provider errors and reports them as
    // `sent: false` / PROVIDER_FAILURE rather than raising, so the throw
    // branch above never sees them. If the durable row is still `sending`,
    // the provider request was made and its response was lost — the same
    // state the stranded-send reconciliation exists to prove or release.
    // Applying retry bookkeeping to it would reset the row to
    // pending/deferred/failed and let a second send go out on top of a
    // delivered one.
    // PROVEN non-delivery is not ambiguity (local audit, the same rule the
    // email rail now applies): the adapter reports `deliveryOutcome:
    // 'not_sent'` when nothing reached the carrier, so the claim this sender
    // holds is released and the ordinary failure bookkeeping runs. Left
    // `sending`, a no-link check-in has no SMS log for _inlineSendEvidence to
    // read, so the reconciliation would call it unavailable forever and the
    // ask — and its sequence — would never move again.
    const provenNotSent = result?.deliveryOutcome === "not_sent";
    if (provenNotSent) {
      await releaseUnsentReservation({ requestId: request.id });
      reservation = null;
    }
    if (provenNotSent && sendClaim.marked) {
      // Scoped to the claim THIS attempt took: a `not_sent` decided by a
      // validator before the handoff ran owns no claim, and the `sending` row
      // it would reset is another sender's (local audit).
      await db("review_requests").where({ id: request.id, status: "sending", claimed_at: sendClaim.claimedAt })
        .update({ status: "pending", claimed_at: null })
        .catch((releaseErr) => logger.error(`[review] releasing a proven-unsent SMS claim failed (requestId=${request.id}): ${releaseErr.message}`));
      // Released means NO LONGER OWNED (local audit on r45, the same rule the
      // handoff applies): another worker can claim the pending row before the
      // bookkeeping below runs, and writing by id alone would reset or
      // suppress that replacement's live `sending` claim.
      sendClaim.marked = false;
    }
    const sentinel = require("./sms-auto-send").suppressedSendSentinel(result);
    if (sentinel) {
      await db("review_requests").where({ id: request.id }).whereNot("status", "sending")
        .update({ status: "suppressed" });
      return { ok: false, blocked: true, terminal: true, channel: "sms",
        requestId: request.id, code: result.code || sentinel };
    }
    if (!provenNotSent && result?.sent === false && await this._providerOutcomeUnknown(request.id)) {
      logger.error(`[review] outreach SMS outcome unknown after a returned provider failure (requestId=${request.id} code=${result.code || "none"})`);
      return { ok: false, retryable: false, uncertain: true, reason: "provider_uncertain", channel: "sms", requestId: request.id };
    }
    try {
      const applied = await this._applyOutreachSendResult(request, result, manageRetryVia, "sms", sendClaim);
      if (deliveryOutcome === "accepted") await releaseUnsentReservation({ requestId: request.id });
      return applied;

    } catch (bookErr) {
      // The send already happened — do NOT requeue. Report based on what the
      // provider did; the audit log holds the full record for reconciliation.
      logger.error(
        `[review] post-send bookkeeping failed (requestId=${request.id} sent=${!!result?.sent} errType=${bookErr?.name || "Error"})`,
      );
      // Accepted avoids retry. Uncertainty retains its reservation and waits
      // for the full ask-spacing window. Definitive non-delivery stays on the
      // ordinary retry rail.
      if (reservation && deliveryOutcome !== "accepted" && deliveryOutcome !== "not_sent") {
        const nextAllowedAt = new Date(reservation.reservedAt.getTime() + ASK_SPACING_MS);
        // Direct/portal/admin asks promise an automatic retry to their caller.
        // Only make that promise after confirming processScheduled can see the
        // row. The reservation remains either way: the provider may have
        // accepted the SMS, so another ask must stay held for reconciliation.
        if (manageRetryVia === "cron") {
          const persistedRetryAt = await persistedReviewRetryAt(request.id).catch(() => null);
          if (!persistedRetryAt) {
            return { ok: false, blocked: true, channel: "sms", requestId: request.id,
              code: "SMS_DELIVERY_UNCERTAIN", reason: REVIEW_SEND_UNCERTAIN_REASON, nextAllowedAt };
          }
          return { ok: false, retryable: true, deferred: true, channel: "sms", requestId: request.id,
            reason: "provider_uncertain", nextAllowedAt: persistedRetryAt };
        }
        return { ok: false, retryable: true, deferred: true, channel: "sms", requestId: request.id,
          reason: "provider_uncertain", nextAllowedAt };
      }
      if (deliveryOutcome === "accepted") {
        await promoteReviewSmsReservation({ reservation });
        return { ok: true, sent: true, channel: "sms", requestId: request.id, auditLogId: result.auditLogId };
      }
      // A no-link check-in takes no reservation, but an explicitly-uncertain
      // handoff still means the customer may hold the text — it must not
      // fall back to the retryable rail over a bookkeeping blip (codex #4338
      // P1, round 3). Only a genuinely not-sent result stays retryable.
      if (isExplicitlyUncertainOutcome(result)) {
        return { ok: false, deferred: true, uncertain: true, channel: "sms", requestId: request.id, code: result?.code };
      }
      return { ok: false, retryable: true, channel: "sms", requestId: request.id, reason: "bookkeeping_failed" };
    }
  },

  async _applyOutreachSendResult(request, result, manageRetryVia, channel, sendClaim = null) {
    const deliveryOutcome = result?.deliveryOutcome;
    // When this attempt took NO claim of its own — a refusal decided by a
    // validator BEFORE the handoff ran — a `sending` row is another sender's
    // live claim, and its provider request may be in flight (Codex #4311 r33
    // P1). Every write below is scoped away from such a row; the owner's own
    // bookkeeping (or the stranded-send reconciliation) settles it.
    const unclaimed = !!sendClaim && !sendClaim.marked;
    const ownRow = () => {
      const q = db("review_requests").where({ id: request.id });
      return unclaimed ? q.whereNot("status", "sending") : q;
    };
    if (deliveryOutcome === "accepted") {
      const stamped = await stampWithRetry(
        () => ownRow().update({ sms_sent_at: new Date(), sent_at: new Date(), status: "sent" }),
        `outreach SMS sent stamp (requestId=${request.id})`,
      );
      if (!stamped) throw new Error(`Accepted SMS delivery stamp failed (requestId=${request.id})`);

      return { ok: true, sent: true, channel, requestId: request.id, auditLogId: result.auditLogId };
    }
    if (deliveryOutcome !== "accepted" && deliveryOutcome !== "not_sent" && OUTREACH.isAskTemplate(request.template_key)) {
      const retryAt = new Date(Date.now() + ASK_SPACING_MS);
      if (manageRetryVia === "cron") {
        await ownRow().update({ status: "pending", scheduled_for: retryAt });
      } else {
        await ownRow().update({ status: "failed" });
      }
      // No `uncertain` marker here on purpose: the sms_log reservation is the
      // durable evidence, so the sequence runner may retry THIS step after the
      // full ask-spacing window (nextAllowedAt) instead of holding the whole
      // sequence — the hold is for no-link check-ins, which take no reservation.
      return { ok: false, retryable: true, deferred: true, nextAllowedAt: retryAt,
        reason: "provider_uncertain", channel, requestId: request.id, code: result?.code };
    }
    if (isExplicitlyUncertainOutcome(result)) {
      // The provider handoff crossed the SDK boundary with no definitive
      // accept/reject (no SID, or an error thrown after acceptance) — the
      // customer may already hold this touch. Hold it out of
      // processScheduled rather than schedule an automatic resend, which
      // could duplicate a text that already landed (codex #4338 P1).
      // `uncertain: true` is a distinct marker from the generic
      // `deferred: true` below — a sequence-step caller (_runSequenceStep)
      // must hold the WHOLE sequence rather than schedule the same step
      // again in 30 minutes, which would re-run sendOutreachTouch and send
      // a second text (codex #4338 P1, round 2).
      await ownRow().update({ status: "deferred" });

      return { ok: false, deferred: true, uncertain: true, channel, requestId: request.id, code: result?.code };
    }
    const deferredRetryAt = retryAtForDeferredSend(result);
    if (deferredRetryAt) {
      if (manageRetryVia === "cron") {
        await ownRow().update({
          status: "pending",
          scheduled_for: deferredRetryAt,
        });
      } else {
        // The sequence cron owns retries — keep this row out of processScheduled.
        await ownRow().update({ status: "deferred" });
      }
      return { ok: false, deferred: true, nextAllowedAt: deferredRetryAt, channel, requestId: request.id, code: result?.code };
    }
    // Terminal: a policy block (opt-out/suppression) OR a non-retryable provider
    // failure (invalid / non-SMS-capable number). Suppress so a manual send
    // isn't rescheduled every 5 min and a cadence stops on an unfixable contact,
    // rather than retrying forever. CONSENT_LOOKUP_FAILED is a transient DB blip,
    // not terminal.
    const terminalBlock =
      result &&
      result.code !== "CONSENT_LOOKUP_FAILED" &&
      (result.terminal === true || (result.blocked && result.retryable !== true && !result.deferred));
    if (terminalBlock) {
      await ownRow().update({ status: "suppressed" });
      return { ok: false, blocked: true, terminal: true, channel, requestId: request.id, code: result?.code };
    }
    // Transient (provider failure / consent lookup blip). Claim-scoped like
    // every other write here (Codex #4311 r36 P1): a pre-handoff
    // CONSENT_LOOKUP_FAILED carries neither `retryable` nor `deferred`, so it
    // lands in this branch having taken no claim — and resetting a `sending`
    // row would hand another worker's live ask back to the scheduler.
    if (manageRetryVia === "cron") {
      await ownRow().update({
        status: "pending",
        scheduled_for: new Date(Date.now() + 5 * 60 * 1000),
      });
    } else {
      await ownRow().update({ status: "failed" });
    }
    return { ok: false, retryable: true, channel, requestId: request.id, code: result?.code };
  },

  /**
   * The outcome of an outreach email whose send THREW. There is NO standalone
   * email retry driver — processScheduled only re-sends SMS — so:
   *  • after dispatch, one-off → SendGrid MAY hold it, and "try again" would
   *    mint a fresh row (a fresh idempotency key) on top of it: count it as
   *    the ask (the cooldown stamp, retried once — it IS the duplicate guard,
   *    r11 P2) and tell the operator to check the email log (r9 P2);
   *  • sequence touch → the cron re-runs this step under its step-stable
   *    idempotency key: mark 'failed', report retryable;
   *  • one-off before dispatch → nothing would ever retry it: mark 'failed',
   *    report a hard failure so the caller never says "queued".
   */
  /**
   * True when the ask's row is still `sending`: the packet handoff marked
   * it durably before the provider request and left it so because the
   * request was made (a refusal or a pre-request throw returns it to
   * pending in the handoff itself). Such a row belongs to the stranded-send
   * reconciliation, and no caller may reset it.
   */
  async _providerOutcomeUnknown(requestId) {
    // A FAILED read is "unknown", not "released" (local audit): returning
    // false here is indistinguishable from a row that moved on, and the
    // caller would then reset a still-`sending` request and send a second
    // ask on top of one the provider already accepted. Unreadable state
    // keeps the claim standing for the reconciliation to judge.
    const row = await db("review_requests").where({ id: requestId }).first("status")
      .catch((err) => {
        logger.error(`[review] could not read the claim state (requestId=${requestId}): ${err.message} — treating the provider outcome as unknown`);
        return { status: "sending" };
      });
    return row?.status === "sending";
  },

  async _outreachEmailThrowOutcome({ request, manageRetryVia, dispatched, err }) {
    // A DEFINITE provider rejection (a 4xx SendGrid refusal) is proof the
    // message was not accepted — it is not the ambiguous outcome the
    // reconciliation exists for (local audit on r29). Leaving such a row
    // `sending` strands it for good: _emailSendEvidence reads the failed
    // email record as `unavailable`, so the reconciliation never releases it
    // and a sequence step sits with a NULL next_run_at forever. The claim
    // this sender owns is released here and the ordinary failure bookkeeping
    // below applies; only ambiguous outcomes keep the `sending` mark.
    const definiteRejection = dispatched && isDefiniteProviderRejection(err);
    if (definiteRejection) {
      await db("review_requests").where({ id: request.id, status: "sending" })
        .update({ status: "pending", claimed_at: null })
        .catch((releaseErr) => logger.error(`[review] releasing a definitively rejected email claim failed (requestId=${request.id}): ${releaseErr.message}`));
    }
    // A cadence touch whose request was made stays `sending` for the
    // reconciliation, which advances or releases the sequence on evidence;
    // the runner leaves the step claimed rather than retrying it.
    if (!definiteRejection && dispatched && manageRetryVia === "sequence" && await this._providerOutcomeUnknown(request.id)) {
      return { ok: false, retryable: false, uncertain: true, reason: "provider_uncertain", channel: "email", requestId: request.id };
    }
    // A definite 4xx rejection after dispatch is a plain failure, never an
    // ask — no cooldown stamp for an email nobody received (r16 P2).
    if (dispatched && !isDefiniteProviderRejection(err) && manageRetryVia !== "sequence") {
      const stamped = await stampWithRetry(
        () => db("review_requests").where({ id: request.id }).update({ status: "sent", sent_at: new Date() }),
        `uncertain outreach email cooldown stamp (requestId=${request.id})`,
      );
      // No stamp = no cooldown guard in the DB: the row is an unscheduled
      // pending ask the gates cannot see, so the OPERATOR is the guard — a
      // distinct reason says so ("do not send it again"; r13 P2).
      return { ok: false, terminal: true, channel: "email", requestId: request.id, reason: stamped ? "email_uncertain" : "email_uncertain_unrecorded" };
    }
    await db("review_requests").where({ id: request.id }).whereNot({ status: "sending" }).update({ status: "failed" }).catch(() => {});
    if (manageRetryVia === "sequence") {
      return { ok: false, retryable: true, channel: "email", requestId: request.id };
    }
    return { ok: false, terminal: true, channel: "email", requestId: request.id, reason: "email_send_failed" };
  },

  async _sendOutreachEmail({ request, customer, contact, reviewUrl, techName, manageRetryVia, introParagraph = null }) {
    // Same split as SMS (audit P1): only the SEND is in the retry-on-throw path.
    let result;
    // onQueued fires immediately before the provider call — a throw after it
    // MAY have reached SendGrid (GH Codex #3856 r9 P2).
    let dispatched = false;
    let summaryBlock = null;
    // The contact's OWN email switch, re-read at the provider handoff (codex
    // #6363 r22 P2): sendOutreachTouch read it before the template library's
    // own awaits; a decline that lands in between still holds the email —
    // the fence the inline copy's claim and the appointment email have.
    let contactDeclinedAtDispatch = false;
    try {
      const EmailLib = require("./email-template-library");
      result = await EmailLib.sendTemplate({
        templateKey: "review_request_email",
        to: contact.email,
        // The SendGrid request runs inside the packet handoff the SMS rail
        // uses, so a summary bounce reconciliation (which takes the packet
        // row before parking this outreach) waits for the send or parks the
        // ask before it could go out; the uncertainty verdict is judged under
        // that same held row.
        withProviderHandoff: async (dispatch) => {
          let started = false;
          let verdict;
          try {
            verdict = await require("./visit-completion-summary").reviewSendThroughSummaryHandoff(request?.service_record_id, async (trx, onProviderStart) => {
              started = true;
              // The handoff's own provider-boundary callback (local audit):
              // without it the handoff counts this send as undispatched and
              // releases the claim even when SendGrid accepted the message
              // and the request threw afterwards — the sequence would then
              // retry and the library re-sends a failed record under the
              // same idempotency key.
              if (typeof onProviderStart === "function") onProviderStart();
              await dispatch();
              return { ok: true };
            }, undefined, { requestId: request?.id });
          } catch (err) {
            if (started) throw err;
            verdict = { ok: false, code: "VISIT_SUMMARY_STATE_UNAVAILABLE", reason: "The visit summary state could not be read", retryable: true };
          }
          if (verdict.ok !== true) summaryBlock = { blocked: true, code: verdict.code };
          return verdict;
        },
        payload: {
          first_name: firstNameFrom(contact.name) || customer.first_name || "",
          review_url: reviewUrl,
          tech_name: techName || (await technicianFirstName(request?.technician_id)) || TECH_FALLBACK,
          // The template's opening paragraph is {{intro_paragraph}} — the
          // personalized draft when one verified, else the canonical generic
          // copy. Always supplied: a missing variable renders an empty
          // paragraph, never literal braces, but the email would read bare.
          intro_paragraph: introParagraph || GENERIC_EMAIL_INTRO,
        },
        recipientType: "customer",
        recipientId: customer.id,
        // Stable per sequence STEP (not per touch row): a sequence retry inserts
        // a fresh review_requests row, so a request.id-based key would change
        // each retry and bypass the email library's dedupe — re-sending the same
        // Day-4 email if a prior attempt was accepted but then threw.
        idempotencyKey:
          request.sequence_id != null && request.sequence_step != null
            ? `review_seq:${request.sequence_id}:${request.sequence_step}`
            : `review_touch:${request.id}`,
        suppressionGroupKey: "service_operational",
        categories: ["review_request"],
        // Provider rejections can echo the recipient address — keep the raw
        // SendGrid body out of the transport log; the sanitized catch below
        // (request id + error class) is the only log.
        suppressProviderErrorLog: true,
        onQueued: async () => {
          // Fail closed: an unreadable choices table reads as declined.
          // requireSlot (codex r27 P2): a contact the holder removed from
          // the slots since the recipient resolved is held too.
          if (await require("./contact-notification-prefs").contactDeclinesChannel(customer.id, contact, "email", { requireSlot: true })) {
            contactDeclinedAtDispatch = true;
            return false;
          }
          dispatched = true;
        },
      });
    } catch (err) {
      logger.error(`[review] outreach email send threw (requestId=${request.id} errType=${err?.name || "Error"} dispatched=${dispatched})`);
      return this._outreachEmailThrowOutcome({ request, manageRetryVia, dispatched, err });
    }
    if (contactDeclinedAtDispatch) {
      // The same terminal opt-out sendOutreachTouch reports when the contact's
      // switch was already off at its own read: nothing reached the provider.
      await db("review_requests").where({ id: request.id }).update({ status: "suppressed" })
        .catch((bookErr) => logger.error(`[review] post-decline email bookkeeping failed (requestId=${request.id} errType=${bookErr?.name || "Error"})`));
      return { ok: false, blocked: true, terminal: true, channel: "email", requestId: request.id, reason: "opted_out" };
    }

    // Send returned — bookkeeping failures here must NOT requeue (the email
    // library already deduped/sent). Report based on the result.
    if (result && result.sent) {
      const stamped = await stampWithRetry(
        () => db("review_requests").where({ id: request.id }).update({ status: "sent", sent_at: new Date() }),
        `outreach email sent stamp (requestId=${request.id})`,
      );
      if (stamped || manageRetryVia === "sequence") return { ok: true, sent: true, channel: "email", requestId: request.id };
      // The email WENT, but the one-off row is still an unscheduled pending
      // ask — invisible to checkUnscheduledAskGates — so reporting "sent"
      // would invite a second click and a duplicate. Terminal, and the
      // operator is told it went and not to resend (GH Codex #3856 r12 P2).
      // A sequence step keeps its step-stable idempotency key, so it stays ok.
      return { ok: false, terminal: true, channel: "email", requestId: request.id, reason: "email_sent_unrecorded" };
    }
    // A manual EMAIL ask has no retry owner (local audit P1): processScheduled
    // selects sms/null channels only and the sequence worker owns nothing
    // here, so parking it as pending-with-a-schedule promises a retry that
    // never comes and leaves a queued row in the way. Report it terminally
    // instead — the operator decides whether to re-send once the summary
    // settles.
    const manualEmailWithoutRetryOwner = manageRetryVia !== "sequence"
      && !request?.sequence_id
      && !require("./visit-completion-summary").PACKET_OWNED_REVIEW_TRIGGERS.includes(request?.triggered_by);
    if (summaryBlock && manualEmailWithoutRetryOwner
      && ["VISIT_SUMMARY_UNCERTAIN", "VISIT_SUMMARY_STATE_UNAVAILABLE"].includes(summaryBlock.code)) {
      await db("review_requests").where({ id: request.id, status: "pending" })
        .update({ status: "failed", scheduled_for: null })
        .catch((bookErr) => logger.error(`[review] terminal bookkeeping for a manual email ask failed (requestId=${request?.id}): ${bookErr.message}`));
      logger.warn(`[review] manual review email not sent: the visit summary is unsettled (requestId=${request?.id} code=${summaryBlock.code}) — no automatic retry owns this ask`);
      return { ok: false, terminal: true, channel: "email", requestId: request?.id, reason: "visit_summary_unsettled" };
    }
    if (summaryBlock?.code === "REVIEW_CLAIM_LOST") {
      logger.warn(`[review] outreach email handoff found the claim taken by another sender (requestId=${request?.id})`);
      return { ok: false, retryable: false, claimLost: true, channel: "email", requestId: request?.id, reason: "review_claim_lost" };
    }
    const summaryVerdict = summaryBlock && this._visitSummaryVerdictOutcome(summaryBlock, request);
    if (summaryVerdict) {
      if (summaryVerdict.reason === "summary_state_unavailable") {
        if (!await this._deferAskForUnavailableSummary(request, summaryVerdict.nextAllowedAt)) {
          return { ...summaryVerdict, channel: "email", deferred: false, reason: "visit_summary_defer_failed" };
        }
      } else if (!await this._parkAskAtProviderBoundary(request)) {
        return { ...summaryVerdict, channel: "email", deferred: false, reason: "visit_summary_park_failed" };
      }
      return { ...summaryVerdict, channel: "email" };
    }
    try {
      await db("review_requests").where({ id: request.id }).update({ status: "suppressed" });
      return { ok: false, blocked: true, terminal: true, channel: "email", requestId: request.id, reason: result?.reason || "email_blocked" };
    } catch (bookErr) {
      logger.error(`[review] post-send email bookkeeping failed (requestId=${request.id} errType=${bookErr?.name || "Error"})`);
      // A not-sent result keeps retryability so the cadence step isn't
      // stopped over a bookkeeping blip.
      return { ok: false, retryable: true, channel: "email", requestId: request.id, reason: "bookkeeping_failed" };
    }
  },

  /**
   * An ACTIVE review cadence owns this customer's asks (its touches can sit
   * 'deferred' where the queued-row check cannot see them). Only counted while
   * GATE_REVIEW_SEQUENCES is ON — with the gate off the cadence cron is frozen
   * and a stranded 'active' row must not lock the customer out forever.
   * Fail-closed: no .catch, a DB error throws.
   */
  async _activeCadenceFor(customerId) {
    const { isEnabled } = require("../config/feature-gates");
    if (!isEnabled("reviewSequences")) return false;
    const activeSeq = await db("review_sequences")
      .where({ customer_id: customerId, status: "active" }).first();
    return Boolean(activeSeq);
  },

  /**
   * A one-off ask about to text: a composer send mid-flight, or a queued
   * ('pending', scheduled) ASK row. Independent of cap / cooldown / cadence.
   * Returns {outcome: 'in_flight'} | {outcome: 'already_queued', nextAllowedAt,
   * queuedId} | null.
   */
  async _pendingOneOffAsk(customerId) {
    const inFlight = await this._unsentSendingAsk(customerId, { since: new Date(Date.now() - INLINE_CLAIM_STALE_MS) });
    if (inFlight) return { outcome: "in_flight" };
    const queued = await this._queuedOneOffAsk(customerId);
    if (queued) {
      // queuedId lets create()'s resend path distinguish "THIS row is the
      // queued one — dispatch it now" from "a different ask is queued".
      return { outcome: "already_queued", nextAllowedAt: queued.scheduled_for, queuedId: queued.id };
    }
    return null;
  },

  /**
   * A composer send mid-flight: its row is claimed ('sending') and unscheduled,
   * so neither the queued arm nor the delivered stats see it — yet the ask is
   * about to text. Block every canonical one-off path for the claim's lifetime
   * (`since` = the fresh-claim window; a claim older than the stale window is
   * reconciled by claimInlineForSend, not blocking).
   */
  async _unsentSendingAsk(customerId, { since }) {
    return db("review_requests")
      .where({ customer_id: customerId, status: "sending" })
      .whereNull("sms_sent_at")
      .where("claimed_at", ">=", since)
      .first("id");
  },

  /** A queued ('pending', scheduled) ASK row processScheduled will text. */
  async _queuedOneOffAsk(customerId) {
    return db("review_requests")
      .where({ customer_id: customerId, status: "pending" })
      .whereNull("sms_sent_at")
      .whereNotNull("scheduled_for")
      .whereRaw(OUTREACH.ASK_TOUCH_SQL)
      .orderBy("scheduled_for", "asc")
      .first();
  },

  /**
   * True while a review ASK is still on its way to this customer. It reads the
   * sources _stopFutureAsksLocked ends when a customer clicks: a one-off ask
   * queued (_queuedOneOffAsk) or holding a send reservation; an ask being
   * sent, or left `sending` with no send result (_unresolvedSendingAsk); a
   * cadence with an ask still to come (_cadenceAskToComeFor); and a delivered
   * ask whose text follow-up (processFollowups) could still go out. Each
   * reader counts ASKS only: the one-off gate (_pendingOneOffAsk) is not used
   * here, because its in-flight arm counts a claimed row of any template, a
   * private check-in included. The follow-up has no age
   * limit: the runner can defer it or reach its batch limit, so an ask older
   * than the 72-hour spacing can still have its reminder to come. For senders
   * of OTHER customer mail that must not land beside a review ask (the one-time
   * plan offer). A private no-link check-in is not an ask, queued or as a
   * cadence step. It reads rows only: an ask that is not a row yet (an
   * enrollment that follows a recovered visit summary) is out of its reach, as
   * review-click-guard.js says of every such list. Fail-closed like its parts:
   * a DB error throws.
   */
  async reviewAskOnItsWay(customerId) {
    if (await this._queuedOneOffAsk(customerId)) return true;
    if (await this._reservedPendingAsk(customerId)) return true;
    if (await this._unresolvedSendingAsk(customerId)) return true;
    if (await this._cadenceAskToComeFor(customerId)) return true;
    const followup = await this._followupPendingBase(db("review_requests").where({ customer_id: customerId })).first("id");
    return Boolean(followup);
  },

  /**
   * An ASK row still `sending`, at any claim age: its provider outcome is not
   * known (_providerOutcomeUnknown). Inside the claim window it is a send in
   * flight. Past it the row is still not settled: reconcileStrandedSends
   * finishes it as sent on proof, or releases it to the scheduler or to the
   * sequence cron, and they text it. A private no-link check-in is not an ask
   * (ASK_TOUCH_SQL): in flight, or left `sending` for good by design, it
   * holds nothing.
   */
  async _unresolvedSendingAsk(customerId) {
    return db("review_requests")
      .where({ customer_id: customerId, status: "sending" })
      .whereRaw(OUTREACH.ASK_TOUCH_SQL)
      .first("id");
  },

  /**
   * A cadence that can still send this customer a review ASK: one that is
   * active, parked while its opener is in flight (deferred / redeeming,
   * _parkDeferredFinal), or parked behind a bounced visit summary
   * (resumeVisitReviewOutreach brings it back), AND has a link-bearing ask
   * among its steps from the current one on. A cadence whose only steps left
   * are private check-ins sends no ask. Wider than _activeCadenceFor, which
   * answers who owns this customer's asks now. Counted only while
   * GATE_REVIEW_SEQUENCES is on, for the same reason: with the gate off
   * nothing redeems or resumes a row, and a stranded one must not hold the
   * customer forever. Fail-closed: a DB error throws.
   */
  async _cadenceAskToComeFor(customerId) {
    const { isEnabled } = require("../config/feature-gates");
    if (!isEnabled("reviewSequences")) return false;
    const Summary = require("./visit-completion-summary");
    const cadences = await db("review_sequences")
      .where({ customer_id: customerId })
      .where((q) => q.whereIn("status", ["active", "deferred", "redeeming"])
        .orWhere({ status: "stopped", stop_reason: Summary.PARKED_REVIEW_REASON }))
      .select("id", "plan", "current_step");
    return cadences.some((seq) => this._askRemains(seq));
  },

  /** True when a step of the cadence, from its current step on, is a link-bearing ask. */
  _askRemains(seq) {
    let steps;
    try { steps = Array.isArray(seq.plan) ? seq.plan : JSON.parse(seq.plan || "[]"); } catch { steps = []; }
    if (!Array.isArray(steps)) return false;
    return steps.slice(Number(seq.current_step) || 0).some((step) => OUTREACH.isAskTemplate(step?.templateKey));
  },

  /**
   * What a tracked /go click does about the later-ask paths it can reach
   * (one click, all of them): stops the clicked request's sequence
   * and every active / deferred cadence of the customer, relabels a cadence
   * parked for summary recovery so the recovery can no longer resume it (the
   * one-cadence-per-record rule then refuses a fresh enrollment too),
   * supersedes queued asks, and marks due Day-3 follow-ups handled. Returns
   * { stopped, outstanding }; a thrown failure or stopped:false means the caller
   * keeps the customer on the rate page.
   */
  /**
   * How the step runner applies each review-ask hold askHold returns
   * (review-ask-holds.js), by kind. Called under review-send:<customer>.
   */
  _applyAskHold: {
    async drop(seq, held, skipStep) {
      // Kept in review_ask_drafts too: the sequence's decision is only its
      // latest one, and the next step overwrites it. The row commits with the
      // advance or not at all (a failed or no-op advance leaves no drop on
      // the page, and a retry cannot add a second one). The history is best
      // effort: when it cannot be written, the step still advances.
      const Drafts = require("./review-ask-drafts");
      try {
        return await db.transaction((trx) => skipStep("ask_dropped_payment_hold", held.detail, {
          database: trx, onAdvanced: () => Drafts.recordPaymentDrop(seq, held.detail, trx),
        }));
      } catch (err) {
        Drafts.warnWrite("payment drop record", seq.customer_id, seq.id, err);
        return skipStep("ask_dropped_payment_hold", held.detail);
      }
    },
    async wait(seq, held) {
      await db("review_sequences").where({ id: seq.id, status: "active" }).update({
        next_run_at: held.retryAt, payment_hold_step: seq.current_step, payment_hold_since: held.heldSince,
        decision: sequenceDecision({ reason: "payment_hold", nextEvalAt: held.retryAt, detail: held.detail }), updated_at: new Date(),
      });
      return { ran: false, deferred: true, reason: "payment_hold", retryAt: held.retryAt };
    },
  },

  async stopFutureAsks(customerId, { reason = "clicked", lockWaitMs = 2000 } = {}) {
    // The stop runs under the SAME per-customer lock every dispatcher takes
    // around a provider handoff (processScheduled, the sequence step runner,
    // dispatchReviewAsk, sendGatedAsk, create): a click can never interleave
    // with an in-flight send. Bounded wait; a lock that never frees means we
    // cannot prove nothing is mid-send, so nothing is claimed stopped.
    const deadline = Date.now() + lockWaitMs;
    for (;;) {
      const result = await runExclusive(`review-send:${customerId}`, () => this._stopFutureAsksLocked(customerId, { reason }), { recordHealth: false, waitForSlot: false });
      if (!wasLockSkipped(result)) return result;
      if (Date.now() >= deadline) return { stopped: false, outstanding: ["lock_timeout"] };
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  },

  /**
   * The stop itself (caller holds review-send:<customer>). Returns
   * { stopped, outstanding }: `outstanding` names what could NOT be stopped —
   * a pending ask whose send reservation is still active (supersedeQueuedAsks
   * skips it). After the lock is won nothing is mid-send, so what remains is a
   * stranded reservation the reconciliation owns; the caller fails closed until
   * it settles.
   */
  async _stopFutureAsksLocked(customerId, { reason }) {
    // Only cadences whose REMAINING steps are all asks stop: one with a later
    // private no-link check-in stays active (its ask steps are skipped at send
    // time by the runner), since a click ends asks, not check-ins.
    const cadences = await db("review_sequences")
      .where({ customer_id: customerId })
      .whereIn("status", ["active", "deferred"])
      .select("id", "plan", "current_step");
    for (const seq of cadences) {
      if (this._clickDisposition(seq) === "stop") await this.stopReviewSequence(seq.id, reason);
    }
    const Summary = require("./visit-completion-summary");
    const parked = await db("review_sequences")
      .where({ customer_id: customerId, status: "stopped", stop_reason: Summary.PARKED_REVIEW_REASON })
      .select("id", "plan", "current_step");
    const parkedAsksOnly = parked.filter((p) => this._clickDisposition(p) === "stop").map((p) => p.id);
    if (parkedAsksOnly.length) {
      await db("review_sequences").whereIn("id", parkedAsksOnly).update({ stop_reason: reason, updated_at: new Date() });
    }
    await supersedeQueuedAsks(customerId);
    await this._followupPendingBase(db("review_requests").where({ customer_id: customerId }))
      .update({ followup_sent: true, followup_sent_at: new Date() });
    const outstanding = [];
    if (await this._reservedPendingAsk(customerId)) outstanding.push("reserved_send");
    return { stopped: outstanding.length === 0, outstanding };
  },

  /**
   * What a tracked click means for a cadence, by its REMAINING steps
   * (current_step on): "stop" when every remaining step is a link-bearing ask;
   * otherwise a later private check-in keeps it alive — "proceed" when the
   * current step is itself a check-in (send it), "skip" when it is an ask
   * (advance past it without sending).
   */
  _clickDisposition(seq, plan = null) {
    let steps = plan;
    if (!steps) {
      try { steps = Array.isArray(seq.plan) ? seq.plan : JSON.parse(seq.plan || "[]"); } catch { steps = []; }
    }
    const remaining = steps.slice(Number(seq.current_step) || 0);
    if (!remaining.some((step) => !OUTREACH.isAskTemplate(step?.templateKey))) return "stop";
    return OUTREACH.isAskTemplate(remaining[0]?.templateKey) ? "skip" : "proceed";
  },

  /** A pending ask with an active send reservation (see activeSendReservation). */
  async _reservedPendingAsk(customerId) {
    return db("review_requests")
      .where({ customer_id: customerId, status: "pending" })
      .whereNull("sms_sent_at")
      .whereExists(activeSendReservation)
      .first("id");
  },

  /**
   * Delivered asks whose text follow-up (processFollowups) could still go out:
   * the base predicate, WITHOUT its timing clauses (a row not yet old enough
   * will become eligible). Shared by processFollowups and stopFutureAsks.
   */
  _followupPendingBase(q) {
    return q
      .whereIn("status", ["sent", "opened"])
      // A texted ask only (email-only asks never get the text follow-up).
      .whereNotNull("sms_sent_at")
      .where({ followup_sent: false })
      .whereNull("rated_at")
      // Draft score taps are durable but not final. Do not send the
      // straight-to-Google reminder when the draft score already tells us the
      // customer was not a promoter.
      .where((builder) => builder.whereNull("score").orWhere("score", ">=", 8))
      .whereNotExists(function () {
        this.select(1)
          .from("customers")
          .whereRaw("customers.id = review_requests.customer_id")
          .whereNotNull("customers.deleted_at");
      });
  },

  /**
   * One cadence per SERVICE RECORD, ever: any sequence for the record (not a
   * start_failed retry, not a parked/redeeming deferred enrollment) makes a
   * fresh enrollment refuse.
   */
  async _priorSequenceForRecord(serviceRecordId) {
    return db("review_sequences")
      .where({ service_record_id: serviceRecordId })
      .whereRaw("stop_reason IS DISTINCT FROM 'start_failed'")
      .whereNotIn("status", ["deferred", "redeeming"])
      .first();
  },

  /**
   * The shared gate stack for an UNSCHEDULED review ask — used by
   * sendGatedAsk (admin one-off + portal satisfaction) AND by create() for
   * manual triggers (/trigger, /tech-trigger, the intelligence-bar tool), so
   * no unscheduled path can out-ask the caps.
   *
   * Checks, in order (each fails CLOSED — a DB error throws rather than
   * letting an at-cap / in-cooldown customer through):
   *   - active-cadence block: an active cadence already owns this customer's
   *     review ASKS (its touches can sit 'deferred' where the queued-row check
   *     cannot see them). Only enforced while GATE_REVIEW_SEQUENCES is ON —
   *     with the gate off the cadence cron is frozen, and a stranded 'active'
   *     row must not lock the customer out forever (Codex P2, PR #3104 r4).
   *   - lifetime 3-ask/180d cap and 30-day cooldown, channel-complete across
   *     SMS + email (getDeliveredAskStats).
   *   - queued-ask reuse: a pending row scheduled for processScheduled() with
   *     no sent timestamp means a second attempt would queue ANOTHER row and
   *     both would send. Only a queued ASK blocks (ASK_TOUCH_SQL) — a deferred
   *     no-link check-in must not read as already queued.
   *
   * isAsk=false (private no-link check-ins) bypasses everything by design.
   *
   * staffComposer=true (the staff Messages composer's Quick Links review link
   * only; owner ruling "send anytime"): skips the active-cadence block, the
   * 30-day cooldown and the 3-in-180-day cap. The queued/in-flight checks still
   * apply. Default false: every other caller is unchanged.
   *
   * @returns {{allowed: boolean, outcome?: string, nextAllowedAt?: *}}
   */
  async checkUnscheduledAskGates(customerId, { isAsk = true, staffComposer = false, allowActiveSequence } = {}) {
    if (!isAsk) return { allowed: true };
    if (!staffComposer && !allowActiveSequence && await this._activeCadenceFor(customerId)) return { allowed: false, outcome: "in_cadence" };

    if (!staffComposer) {
      const thirtyDaysAgo = Date.now() - 30 * 86400000;
      // No .catch → a DB error throws instead of silently reading as zero asks.
      const stats = await this.getDeliveredAskStats(customerId);
      if (stats.count >= 3) return { allowed: false, outcome: "at_cap" };
      if (stats.lastAt && new Date(stats.lastAt).getTime() >= thirtyDaysAgo) {
        return { allowed: false, outcome: "cooldown" };
      }
    }

    const pendingOneOff = await this._pendingOneOffAsk(customerId);
    if (pendingOneOff) return { allowed: false, ...pendingOneOff };
    return { allowed: true };
  },

  /**
   * Send ONE unscheduled review ask through the full gate stack — the single
   * entry point for every ask that is NOT a cadence step.
   *
   * Two callers: the admin one-off send (routes/admin-reviews.js) and the
   * customer-portal satisfaction prompt (routes/satisfaction.js). The portal
   * path used to text a BARE g.page link with no review_requests row at all, so
   * those asks were invisible to the 3-ask cap, the 30-day cooldown, the
   * already-reviewed flag, and the outreach funnel — a second review-ask
   * mechanism running beside this one. Both now land here.
   *
   * Gates applied, in order (each one fails CLOSED — a DB error throws rather
   * than letting an at-cap / in-cooldown customer through):
   *   - customer exists, is not archived, is not already marked as reviewed
   *   - has a consented SMS recipient
   *   - per-customer advisory lock, so a double-tap can't slip two asks past
   *     the cap
   *   - not already owned by an active cadence (asks only; no-link check-ins
   *     are deliberately exempt)
   *   - lifetime 3-ask/180d cap and 30-day cooldown (asks only)
   *   - an already-queued ask is reused rather than stacked
   *
   * Then delegates to sendOutreachTouch, which mints the token, writes the
   * review_requests row, and sends — so the ask is attributable like every
   * other touch.
   *
   * @returns {{ outcome: string, requestId?: string, reviewUrl?: string,
   *   locationId?: string, nextAllowedAt?: *, code?: string, reason?: string }}
   *   outcome ∈ sent | deferred | already_queued | in_cadence | at_cap |
   *   cooldown | blocked | send_failed | concurrent | no_customer | archived |
   *   already_reviewed | no_contact
   */
  async sendGatedAsk({
    customerId,
    customer: customerArg = null,
    channel = "sms",
    templateId = null,
    body = null,
    serviceType = null,
    techName = null,
    serviceDate = null,
    serviceRecordId = null,
    locationId = null,
    triggeredBy = "admin",
    manageRetryVia = "cron",
    skipLegacyFollowup = false,
    canonicalTemplate = false,
    strictChannel = false,
    staffComposer, allowActiveSequence,
  }) {
    const customer = customerArg
      || (customerId ? await db("customers").where({ id: customerId }).first() : null);
    if (!customer) return { outcome: "no_customer" };
    if (customer.deleted_at) return { outcome: "archived" };
    if (customer.has_left_google_review) return { outcome: "already_reviewed" };

    const { resolveServiceContactSmsRecipient } = require("./recipient-optin");
    const contact = await resolveServiceContactSmsRecipient(customer);
    if (channel === "sms" && !contact.phone) return { outcome: "no_contact" };

    const cid = customer.id;

    // Non-blocking per-customer lock — a second in-flight send to the same
    // customer is rejected rather than queued (audit O7).
    // recordHealth: false — per-customer lock, not a scheduled job.
    const result = await runExclusive(`review-send:${cid}`, async () => {
      // Private no-link check-ins (resolution_check / satisfaction_confirm) are
      // NOT review asks: they bypass the cap, the cooldown, the queued-ask
      // reuse, and the active-cadence block. getDeliveredAskStats ignores them.
      const isAsk = OUTREACH.isAskTemplate(templateId);

      const gate = await this.checkUnscheduledAskGates(cid, { isAsk, staffComposer: Boolean(staffComposer), allowActiveSequence });
      if (!gate.allowed) {
        return { outcome: gate.outcome, nextAllowedAt: gate.nextAllowedAt };
      }

      const loc = locationId
        ? locationId
        : resolveLocation(customer);

      let svcType = serviceType;
      let tName = techName;
      let svcDate = serviceDate;
      if (!svcType || !tName || !svcDate) {
        if (serviceRecordId) {
          // A record-scoped ask (the satisfaction route rates a SPECIFIC
          // service) fills its context from THAT record — the latest-completed
          // fallback below would stamp a newer service's type/date/tech onto a
          // row linked to an older record (codex #3285 r2).
          const sr = await db("service_records")
            .where({ "service_records.id": serviceRecordId })
            .leftJoin("technicians", "service_records.technician_id", "technicians.id")
            .select("service_records.*", "technicians.name as tech_name")
            .first()
            .catch(() => null);
          svcType = svcType || sr?.service_type || "pest control";
          tName = tName || sr?.tech_name || null;
          svcDate = svcDate || sr?.service_date || null;
        } else {
          // scheduled_services has no tech_name column — the technician
          // comes from the row the visit points at (codex #4139 r1: the
          // bare read always resolved null, so a drawer send with no
          // techName signed as the company).
          const lastSvc = await db("scheduled_services")
            .leftJoin("technicians", "scheduled_services.technician_id", "technicians.id")
            .where({ "scheduled_services.customer_id": cid, "scheduled_services.status": "completed" })
            .orderBy("scheduled_services.scheduled_date", "desc")
            .select("scheduled_services.service_type", "scheduled_services.scheduled_date", "technicians.name as tech_name")
            .first()
            .catch(() => null);
          svcType = svcType || lastSvc?.service_type || "pest control";
          tName = tName || lastSvc?.tech_name || null;
          svcDate = svcDate || lastSvc?.scheduled_date || null;
        }
      }

      const touch = await this.sendOutreachTouch({
        customer,
        channel,
        templateId,
        body: typeof body === "string" ? body : null,
        locationId: loc,
        techName: tName,
        serviceType: svcType,
        serviceDate: svcDate,
        serviceRecordId,
        triggeredBy,
        manageRetryVia,
        skipLegacyFollowup,
        canonicalTemplate,
        strictChannel,
        staffComposer: Boolean(staffComposer),
      });

      if (touch.ok && touch.sent) {
        // The caller may want to show the SAME tokenized destination in-app
        // (the portal's "Leave a review" button).
        let reviewUrl = null;
        try {
          const row = await db("review_requests")
            .select("token").where({ id: touch.requestId }).first();
          if (row?.token) reviewUrl = unshortenedReviewUrl(row.token);
        } catch { /* the in-app link is a nicety; the SMS already went */ }
        return {
          outcome: "sent",
          requestId: touch.requestId,
          reviewUrl,
          locationId: loc,
        };
      }
      if (touch.deferred) {
        // A cron-owned deferred result is caller-visible as "queued". Verify
        // the worker can really select it before suppressing the caller's
        // fallback or promising an automatic retry. Provider uncertainty is
        // different from an ordinary unqueued failure: its reservation stays
        // live, and the caller must be told to inspect delivery before retrying.
        if (manageRetryVia === "cron") {
          let persistedRetryAt = null;
          let verificationUnavailable = false;
          try {
            persistedRetryAt = await persistedReviewRetryAt(touch.requestId);
          } catch {
            // The scheduled_for WRITE may well have succeeded — only its
            // verification read failed (codex #4331 P2). Treated below
            // exactly like provider uncertainty, never like a confirmed-
            // missing schedule: reporting outcome 'error' here would tell
            // the satisfaction route nothing is queued, and it would expose
            // the bare Google review URL while processScheduled still owns
            // the pending row and later texts its tokenized ask — an
            // untracked click followed by a second solicitation.
            verificationUnavailable = true;
          }
          if (!persistedRetryAt) {
            if (verificationUnavailable || touch.reason === "provider_uncertain") {
              return { outcome: "blocked", code: "SMS_DELIVERY_UNCERTAIN", reason: REVIEW_SEND_UNCERTAIN_REASON,
                nextAllowedAt: touch.nextAllowedAt || null, requestId: touch.requestId };
            }
            return { outcome: "error", code: touch.code || null, reason: touch.reason || null,
              requestId: touch.requestId };
          }
          return { outcome: "deferred", nextAllowedAt: persistedRetryAt, requestId: touch.requestId };
        }
        return { outcome: "deferred", nextAllowedAt: touch.nextAllowedAt, requestId: touch.requestId };
      }
      if (touch.blocked || touch.terminal) {
        return { outcome: "blocked", code: touch.code || null, reason: touch.reason || null, nextAllowedAt: touch.nextAllowedAt || null,
          ...(touch.requestId ? { requestId: touch.requestId } : {}),
          ...(touch.httpStatus ? { httpStatus: touch.httpStatus } : {}) };
      }
      // 'send_failed' is a QUEUED outcome to callers (the satisfaction route
      // hides its fallback link on it), so only report it when a durable
      // retry actually exists — _applyOutreachSendResult can fail while
      // writing scheduled_for, leaving a pending row processScheduled() will
      // never select (codex #3285 r6). No persisted schedule = 'error', and
      // the caller shows its fallback instead of promising a text.
      if (touch.requestId) {
        const retryRow = await db("review_requests")
          .where({ id: touch.requestId })
          .first("scheduled_for")
          .catch(() => null);
        if (retryRow?.scheduled_for) {
          return { outcome: "send_failed", code: touch.code || null, reason: touch.reason || null };
        }
      }
      return { outcome: "error", code: touch.code || null, reason: touch.reason || null };
    }, { recordHealth: false });

    if (result && result.skipped) {
      // Reason-aware (codex #3285 r6): 'lease_held' means another send to
      // this customer is genuinely in flight (concurrent — suppress the
      // fallback; that send's text carries the link). 'no_connection' means
      // the callback NEVER RAN and nothing was persisted — that is an error,
      // not a queued ask.
      return { outcome: result.reason === "lease_held" ? "concurrent" : "error" };
    }
    return result;
  },

  /**
   * The customer's most recent still-live tokenized review link, or null.
   *
   * Used when an in-app "Leave a review" button needs a destination but no
   * fresh ask was minted — the customer is at cap, in cooldown, or already in a
   * cadence. Reusing their live token keeps the click attributable instead of
   * dropping to an untracked g.page URL. Never returns an expired or already
   * redeemed token, and never mints one (a button render is not an ask).
   */
  async livePortalReviewUrlFor(customerId) {
    const token = await this._liveReviewToken(customerId);
    return token ? unshortenedReviewUrl(token) : null;
  },

  /** The token behind livePortalReviewUrlFor (same predicate), or null. */
  async _liveReviewToken(customerId) {
    if (!customerId) return null;
    const row = await db("review_requests")
      .where({ customer_id: customerId })
      .whereNotNull("token")
      // Real review ASKS only (same predicate as getDeliveredAskStats): a
      // private no-link check-in row also has a token + sent stamp, and
      // exposing it as a CTA would attribute the click to a non-ask template
      // and corrupt the funnel (codex #3285 r4).
      .whereRaw(OUTREACH.ASK_TOUCH_SQL)
      // DELIVERED asks only: a pending scheduled row's token would hand the
      // portal a link whose ask processScheduled still sends afterward — the
      // customer clicks, then gets the SMS anyway (pre-push audit r2).
      .whereRaw("(sms_sent_at IS NOT NULL OR sent_at IS NOT NULL)")
      .where((b) => b.whereNull("expires_at").orWhere("expires_at", ">", new Date()))
      .whereNull("redirected_at")
      .whereNull("submitted_at")
      // Legacy finalized rows carry rated_at / status='rated' with BOTH
      // fields above null — handing that token out sends the customer to
      // /go's finality bounce (already-submitted rate page) instead of
      // Google (pre-push audit r4b). Same finality predicate as everywhere.
      // Grouped with whereNull: `NULL NOT IN (...)` is UNKNOWN in Postgres,
      // so a bare whereNotIn would silently drop live legacy rows whose
      // status is NULL (pre-push audit r5).
      .whereNull("rated_at")
      .where((b) => b.whereNull("status").orWhereNotIn("status", ["submitted", "reviewed", "rated"]))
      .orderBy("created_at", "desc")
      .first()
      .catch(() => null);
    return row?.token || null;
  },

  /**
   * Start a multi-touch review cadence for one customer. Idempotent: a customer
   * with an active sequence returns that one instead of starting a second
   * (also enforced by the partial unique index). Fires step 0 immediately.
   */
  /**
   * Park a series-final enrollment durably while its opener's send is in
   * flight (codex #3243 r21 P2): a 'deferred' row (outside the one-active
   * index) that the sequence cron redeems once the opener settles.
   * started_at carries the intended firstTouchAt; completed_at records the
   * parking time for the 24h age cap. Write failures propagate.
   */
  async _parkDeferredFinal({ customerId, customer, plan, locationId, serviceType, techName, serviceRecordId, scheduledServiceId, startedBy, firstTouchAt, seriesFinal, customerRequested = null, askContext, decision = null }) {
    const existingPark = await db("review_sequences")
      .where({ customer_id: customerId })
      .whereIn("status", ["deferred", "redeeming"])
      .first();
    if (existingPark) return;
    const parkAt = new Date(Date.now() + 10 * 60 * 1000);
    await db("review_sequences").insert({
      customer_id: customerId,
      // The completion panel's "Customer asked for the link" and the
      // enrollment's reason ride the park so redemption keeps both.
      customer_requested: customerRequested ? JSON.stringify(customerRequested) : null,
      decision: sequenceDecision({
        reason: "opener_in_flight",
        nextEvalAt: parkAt,
        enrollmentReason: parseDecision(decision)?.reason || null,
      }),
      // Canonical resolution at park time — the sweep later passes this back
      // as an EXPLICIT locationId, so persisting raw nearest_location_id here
      // would bypass the resolver and send the redeemed final cadence to the
      // geographically-nearest profile (the downtown-Sarasota misroute) even
      // though ordinary sequences resolve canonically (codex #3285 r5).
      location_id: locationId || resolveLocation(customer || {}),
      status: "deferred",
      stop_reason: "opener_in_flight",
      plan: JSON.stringify(Array.isArray(plan) && plan.length ? plan : OUTREACH.DEFAULT_SEQUENCE_PLAN),
      current_step: 0,
      touches_sent: 0,
      next_run_at: parkAt,
      series_final: seriesFinal === true,
      service_record_id: serviceRecordId || null,
      scheduled_service_id: scheduledServiceId || null,
      tech_name: techName || null,
      service_type: serviceType || null,
      started_by: startedBy || null,
      started_at: firstTouchAt || null,
      ...require("./post-visit-followup").askContextInsertColumn(askContext),
      completed_at: new Date(),
    });
  },

  // In-flight supersession re-check spacing — a knob so tests don't wait
  // real provider-settle seconds.
  _SUPERSEDE_RETRY_DELAY_MS: 1500,
  /**
   * The already_active outcome of startReviewSequence — every path that
   * finds another active cadence (the up-front lookup, and the two
   * unique-index race recoveries) returns through here so a "customer asked
   * for the link" capture is never lost (codex #4140 r4 P2, r9 P2). Only
   * customer_requested is written: the schedule is not moved (a second ask
   * inside the window is what the 3-day rule spaces) and updated_at is the
   * runner's claim stamp (claimIsStale) and must not be refreshed. If the
   * winner settled before capture, retry enrollment with all gates intact.
   */
  async _alreadyActive(active, customerRequested, retryEnrollment) {
    if (!active) return retryEnrollment();
    let requestRecorded = false;
    if (customerRequested) {
      const captured = await db("review_sequences").where({ id: active.id, status: "active" })
        .whereNull("customer_requested").update({ customer_requested: JSON.stringify(customerRequested) });
      if (!captured) {
        const winner = await db("review_sequences").where({ id: active.id, status: "active" }).first();
        if (!winner?.customer_requested) return retryEnrollment();
        active = winner; // another completion already recorded the set-once capture
      }
      requestRecorded = true;
    }
    return { started: false, reason: "already_active", sequence: active, requestRecorded };
  },


  async startReviewSequence(options, captureRetries = 1) {
    const { customerId, plan, startedBy, locationId, serviceType, techName, serviceRecordId, scheduledServiceId = null, firstTouchAt = null, seriesFinal = false, customerRequested = null, askContext, decision = null } = options;
    const retryEnrollment = () => {
      // Re-run caps and visit dedupe too: the settled winner may have sent.
      // Persistent contention must fail visibly, never claim a lost capture.
      if (captureRetries <= 0) throw new Error("Active review cadence changed during request capture");
      return this.startReviewSequence(options, captureRetries - 1);
    };
    const customer = await db("customers").where({ id: customerId }).first();
    if (!customer) throw new Error("Customer not found");
    if (customer.deleted_at) throw new Error("Customer is archived");
    if (customer.has_left_google_review) return { started: false, reason: "already_reviewed" };

    let supersedeOpenerId = null;
    const active = await db("review_sequences").where({ customer_id: customerId, status: "active" }).first();
    if (active) {
      // A zero-sent series opener yields to its own series' FINAL enrollment
      // (codex #3243 r7 P1): daily trapping checks can complete the final
      // before the opener's smart-window ask ever sends — rejecting here
      // left the opener to stop itself as series_completed at send time, so
      // NEITHER ask went out and nothing re-enrolled the final. Supersede
      // ONLY when the active sequence provably belongs to this enrollment's
      // series (the exemption walk) and has delivered nothing; any error
      // falls back to the reject (never risks a duplicate ask).
      // Proof only here — the actual stop commits atomically WITH the
      // replacement insert below (codex #3243 r9 P2): stopping up front let
      // any later enrollment failure strand the customer with the opener
      // dead and no final cadence.
      // An IN-FLIGHT opener is non-supersedable (codex #3243 r18 P2): the
      // step runner's atomic claim NULLs next_run_at while sendOutreachTouch
      // awaits the provider, and stopping the row would not cancel that
      // call — the opener ask could still deliver alongside the
      // replacement's. Only a scheduled, unclaimed opener yields. But a
      // single-trigger final must not be permanently lost either (codex
      // #3243 r20 P2): the provider call settles in seconds, so wait
      // briefly and re-check — supersede a still-zero-sent opener, or
      // enroll fresh once it completed.
      let proceedFresh = false;
      let parkFinal = false;
      if (seriesFinal) {
        try {
          const seriesIds = await this._seriesExemptSequenceIds(customerId, { serviceRecordId, scheduledServiceId });
          if (seriesIds.includes(active.id)) {
            if (active.next_run_at != null) {
              const delivered = await db("review_requests")
                .where({ sequence_id: active.id, status: "sent" })
                .first();
              if (!delivered) supersedeOpenerId = active.id;
            } else {
              for (let attempt = 0; attempt < 4 && !supersedeOpenerId && !proceedFresh; attempt += 1) {
                await new Promise((resolve) => { setTimeout(resolve, this._SUPERSEDE_RETRY_DELAY_MS); });
                const refreshed = await db("review_sequences").where({ id: active.id }).first();
                if (!refreshed || refreshed.status !== "active") {
                  // The opener settled (completed/stopped) — the one-active
                  // constraint is gone; enroll the final fresh. Its sent
                  // ask stays cap-exempt via the series walk (owner 1+3).
                  proceedFresh = true;
                } else if (refreshed.next_run_at != null) {
                  // Send settled back into a schedule (failed/retrying) —
                  // a still-zero-sent opener yields normally.
                  const delivered = await db("review_requests")
                    .where({ sequence_id: active.id, status: "sent" })
                    .first();
                  if (!delivered) supersedeOpenerId = active.id;
                  break;
                }
              }
              if (!supersedeOpenerId && !proceedFresh) parkFinal = true;
            }
          }
        } catch (err) {
          logger.warn(`[review] opener-supersede check failed (customerId=${customerId}): ${err.message} — keeping already_active`);
        }
      }
      if (parkFinal) {
        // Deliberately OUTSIDE the proof's catch (r26 P2): a parking-write
        // failure must propagate to the caller, never degrade into
        // already_active with no retry.
        await this._parkDeferredFinal({ customerId, customer, plan, locationId, serviceType, techName, serviceRecordId, scheduledServiceId, startedBy, firstTouchAt, seriesFinal, customerRequested, askContext, decision });
        return { started: false, reason: "deferred_inflight", deferred: true };
      }
      if (!supersedeOpenerId && !proceedFresh) {
        // No new cadence starts, but "the customer asked for the link" is
        // still a fact about this customer (codex #4140 r4 P2): record who
        // asked and when on the ACTIVE cadence so the Reviews page shows the
        // capture instead of dropping it. Its schedule is not moved — a
        // second ask inside the window is what the 3-day rule (PR 3) spaces.
        // Only customer_requested is written: updated_at is the runner's
        // claim stamp (claimIsStale) and must not be refreshed here.
        return this._alreadyActive(active, customerRequested, retryEnrollment);
      }
    }

    // One cadence per SERVICE RECORD, ever (codex #3235 r3 P1): the legacy
    // create() deduped by service_record_id, and the cadence path used to be
    // implicitly safe via the cap — but the cap-exempt first-treatment ask
    // broke that: its one-step sequence completes on send, so a second
    // enrollment for the same visit (completion first, paid-invoice webhook
    // later) would re-send the identical ask. start_failed rows may retry.
    // Fail CLOSED — a lookup error must not risk a duplicate text.
    if (serviceRecordId) {
      // Parked/redeeming deferred enrollments are not deliveries (codex
      // #3243 r21 P2) — they must not dedupe-block a real enrollment.
      const priorForRecord = await this._priorSequenceForRecord(serviceRecordId);
      if (priorForRecord) {
        return { started: false, reason: "service_record_enrolled", sequence: priorForRecord };
      }
    }
    // Record-less enrollments dedupe by the persisted visit id (codex #3235
    // r10 P2): the admin-schedule path can complete a visit before its
    // service_records row exists, and a completion retry after the cooldown
    // would otherwise re-send the identical one-step ask for the same visit.
    if (scheduledServiceId) {
      const priorForVisit = await db("review_sequences")
        .where({ scheduled_service_id: scheduledServiceId })
        .whereRaw("stop_reason IS DISTINCT FROM 'start_failed'")
        .whereNotIn("status", ["deferred", "redeeming"])
        .first();
      if (priorForVisit) {
        return { started: false, reason: "service_record_enrolled", sequence: priorForVisit };
      }
    }

    // The first touch is an immediate ask, so enforce the same lifetime cap +
    // 30-day cooldown as a one-off send (the candidate list already filters on
    // these, but this endpoint can be hit directly / in bulk / racing a recent
    // send). Counts asks across BOTH channels. Fail CLOSED — a DB blip must not
    // let an at-cap / in-cooldown customer through (no .catch → it throws and
    // the route records the customer as not-started). Day 3/4 still bypass cooldown.
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000);
    // seriesFinal scopes the first-treatment exemption to THIS series'
    // sequence ids (codex #3235 r4+r6 P1) — see getDeliveredAskStats.
    const enrollExemptIds = seriesFinal
      ? await this._seriesExemptSequenceIds(customerId, { serviceRecordId, scheduledServiceId })
      : [];
    const stats = await this.getDeliveredAskStats(customerId, { exemptSequenceIds: enrollExemptIds });
    if (stats.count >= 3) return { started: false, reason: "at_cap" };
    if (stats.lastAt && new Date(stats.lastAt).getTime() >= thirtyDaysAgo.getTime()) {
      return { started: false, reason: "cooldown" };
    }

    // Supersede any already-queued ASK (post-service auto, or a deferred
    // retry): otherwise processScheduled() would fire it AND the cadence's
    // Day-0 touch → a duplicate review request. Only ASKS are superseded — a
    // queued private no-link check-in (ASK_TOUCH_SQL excludes it) is left alone.
    // Fail CLOSED — if this can't run, abort the start (no .catch → it throws and
    // the route records not-started) rather than risk a stranded duplicate ask.
    //
    // An IN-FLIGHT ask is not supersedable, the same rule this function already
    // applies to an in-flight opener above. sendSMS re-asserts 'pending' and
    // opens its sms_log reservation before the provider call, but that no-op
    // write's row lock is gone by the time the provider is dialed — nothing
    // outside a transaction can hold a row across a network call. Suppressing
    // in that window did not stop the text: it delivered anyway, stamped the
    // row back to 'sent', and this very cadence then read it as an outside ask
    // and stopped as 'superseded', costing the customer every follow-up touch
    // (codex #4331 P1). The unresolved reservation IS the in-flight marker, so
    // skip those rows; they settle within the 72-hour sweep, and a delivered
    // one is real evidence the spacing and standdown rules then act on.
    await supersedeQueuedAsks(customerId);

    const usePlan = Array.isArray(plan) && plan.length ? plan : OUTREACH.DEFAULT_SEQUENCE_PLAN;
    let svcType = serviceType;
    let tName = techName;
    if (!svcType || !tName) {
      // scheduled_services has no tech_name column — the name comes from the
      // technician row the visit points at (the old read always fell through
      // to a hardcoded owner name). When the caller names the visit
      // (scheduledServiceId — the record-less completion path), THAT row is
      // the source; a record-scoped enrollment (serviceRecordId, e.g. a paid
      // invoice on an older visit) resolves through the record's own linked
      // visit (codex #4139 r2); the customer-wide latest completed visit is
      // only for an unscoped manual enrollment, so a same-day sibling or a
      // later visit can never lend its technician to this ask.
      let visitId = scheduledServiceId || null;
      if (!visitId && serviceRecordId) {
        const rec = await db("service_records")
          .where({ id: serviceRecordId })
          .first("scheduled_service_id")
          .catch(() => null);
        visitId = rec?.scheduled_service_id || null;
      }
      const lastSvc = visitId || !serviceRecordId
        ? await db("scheduled_services")
          .leftJoin("technicians", "scheduled_services.technician_id", "technicians.id")
          .where(visitId
            ? { "scheduled_services.id": visitId }
            : { "scheduled_services.customer_id": customerId, "scheduled_services.status": "completed" })
          .orderBy("scheduled_services.scheduled_date", "desc")
          .select("scheduled_services.service_type", "technicians.name as tech_name")
          .first()
          .catch(() => null)
        : null;
      svcType = svcType || lastSvc?.service_type || null;
      tName = tName || lastSvc?.tech_name || null;
    }
    // resolveLocation() routes city → zip → geo first — nearest_location_id
    // (pure straight-line geography, the signal that mis-routed downtown
    // Sarasota) is only its last resort, for rows with no usable address
    // signals at all (tracking-number leads with an area-label "city").
    const locId = locationId || resolveLocation(customer);

    let sequence;
    const insertReplacement = () => db.transaction(async (trx) => {
        // The opener stop commits WITH the replacement insert (codex #3243
        // r9 P2) — and the one-active partial index means the stop cannot
        // simply be deferred outside the insert's transaction. A concurrent
        // state change on the opener aborts into the already_active
        // recovery below, exactly like an index collision.
        if (supersedeOpenerId) {
          const stopped = await trx("review_sequences")
            .where({ id: supersedeOpenerId, status: "active" })
            // whereNotNull: a cron claim that landed between the proof and
            // this commit means the send is in flight — abort into the
            // already_active recovery instead of stopping mid-send.
            .whereNotNull("next_run_at")
            .update({ status: "stopped", stop_reason: "superseded_by_final", next_run_at: null, completed_at: new Date(), updated_at: new Date() });
          if (!stopped) {
            const raceErr = new Error("opener changed state mid-enrollment");
            raceErr.code = "OPENER_SUPERSEDE_RACE";
            throw raceErr;
          }
        }
        return trx("review_sequences")
          .insert({
          customer_id: customerId,
          location_id: locId,
          status: "active",
          plan: JSON.stringify(usePlan),
          current_step: 0,
          touches_sent: 0,
          // Without firstTouchAt: insert with next_run_at NULL so the cron
          // (which only picks rows with a non-null next_run_at <= now) can't
          // grab this row and fire step 0 in parallel with the inline
          // _runSequenceStep below — the cron lock serializes cron workers,
          // not this admin path. _runSequenceStep sets next_run_at when it
          // advances/retries.
          // With firstTouchAt (post-service auto-enroll): the Day-0 touch is
          // NOT fired inline — it's scheduled at the smart send window and the
          // sequence cron delivers it.
          next_run_at: firstTouchAt || null,
          // Persisted so the step runner applies the series-final cap
          // exemption deterministically (codex #3235 r5 P1).
          series_final: seriesFinal === true,
          service_record_id: serviceRecordId || null,
          // Visit identity for the runner's lineage walk — the record row
          // may not exist on the admin-schedule path (codex #3235 r7 P1).
          scheduled_service_id: scheduledServiceId || null,
          tech_name: tName,
          service_type: svcType,
          started_by: startedBy || null, started_at: new Date(),
          customer_requested: customerRequested ? JSON.stringify(customerRequested) : null,
          ...require("./post-visit-followup").askContextInsertColumn(askContext),
          decision: decision || sequenceDecision({
            reason: customerRequested ? "customer_requested" : firstTouchAt ? "operator_timing" : "immediate",
            plannedAt: firstTouchAt || new Date(),
            nextEvalAt: firstTouchAt || new Date(),
          }),
        })
          .returning("*");
      });
    try {
      [sequence] = await insertReplacement();
    } catch (err) {
      if (err?.code === "OPENER_SUPERSEDE_RACE") {
        // The opener stopped ITSELF (its cron re-resolution can close it as
        // series_completed) between the proof and this commit (codex #3243
        // r10 P1). Another active sequence in its place is a genuine
        // already_active; NO active sequence means the final's cadence must
        // still be created — retry once without the stop.
        const existing = await db("review_sequences").where({ customer_id: customerId, status: "active" }).first();
        if (existing && existing.id === supersedeOpenerId && existing.next_run_at == null) {
          // The cron CLAIMED the opener between the proof and the commit
          // (codex #3243 r27 P2) — its send is now in flight, so the final
          // parks durably instead of vanishing into already_active.
          await this._parkDeferredFinal({ customerId, customer, plan, locationId, serviceType, techName, serviceRecordId, scheduledServiceId, startedBy, firstTouchAt, seriesFinal, customerRequested, askContext, decision });
          return { started: false, reason: "deferred_inflight", deferred: true };
        }
        if (existing) return this._alreadyActive(existing, customerRequested, retryEnrollment);
        supersedeOpenerId = null;
        try {
          [sequence] = await insertReplacement();
        } catch (retryErr) {
          if (retryErr?.code === "23505") {
            const raced = await db("review_sequences").where({ customer_id: customerId, status: "active" }).first();
            return this._alreadyActive(raced, customerRequested, retryEnrollment);
          }
          throw retryErr;
        }
      } else if (err?.code === "23505") {
        const existing = await db("review_sequences").where({ customer_id: customerId, status: "active" }).first();
        return this._alreadyActive(existing, customerRequested, retryEnrollment);
      } else {
        throw err;
      }
    }

    // Scheduled start: the cron fires step 0 at firstTouchAt; nothing to run
    // inline. (The stop conditions re-run inside _runSequenceStep at send
    // time, so a customer who reviews/opts out in the gap is still skipped.)
    if (firstTouchAt) {
      return { started: true, sequence, scheduledFor: firstTouchAt };
    }

    let firstTouch;
    try {
      firstTouch = await this._runSequenceStep(sequence.id);
      if (firstTouch?.reason === "customer_lock_held") {
        // Only this newly inserted immediate start lacks a retry timestamp.
        // Do not requeue arbitrary NULL schedules in the lock wrapper: those
        // can be live claims belonging to another worker.
        const nextEvalAt = new Date();
        await db("review_sequences")
          .where({ id: sequence.id, status: "active" })
          .whereNull("next_run_at")
          .update({ next_run_at: nextEvalAt, decision: sequenceDecision({ reason: "customer_lock_held", nextEvalAt }), updated_at: nextEvalAt });
      }
    } catch (err) {
      // The Day-0 touch threw during setup (insert / short-link / send). The
      // step's own catch restored next_run_at for a CRON retry, but for a
      // START the operator is told it failed — so DON'T leave an active row the
      // cron would fire later. Stop it and report not-started.
      await db("review_sequences")
        .where({ id: sequence.id, status: "active" })
        .update({ status: "stopped", stop_reason: "start_failed", next_run_at: null, completed_at: new Date(), updated_at: new Date() })
        .catch(() => {});
      return { started: false, reason: "send_failed" };
    }
    const refreshed = await db("review_sequences").where({ id: sequence.id }).first();
    // If the immediate first touch stopped the cadence (no contact, just opted
    // out, already reviewed), report it as NOT started so the route doesn't
    // count a phantom "started" — the row is already stopped and nothing runs.
    if (refreshed && refreshed.status === "stopped") {
      return { started: false, reason: refreshed.stop_reason || "stopped", sequence: refreshed, firstTouch };
    }
    return { started: true, sequence: refreshed, firstTouch };
  },

  /** Run the current step of one sequence (send + advance, or stop). */
  // A due step runs under the same per-customer try-lock scheduled and one-off
  // ask dispatch take (codex #4141 r4 P1): the 'review-sequences' and
  // 'review-requests-scheduled' job locks are distinct, so two paths could read
  // no recent delivery and both text inside 72 h. A held lock leaves the row
  // due; the next tick re-picks it.
  async _runSequenceStep(sequenceId) {
    const seq = await db("review_sequences").where({ id: sequenceId }).first();
    if (!seq || seq.status !== "active") return { ran: false, reason: "not_active" };
    const result = await runExclusive(`review-send:${seq.customer_id}`, () => this._runSequenceStepUnlocked(sequenceId), { recordHealth: false });
    // Read the skip through cron-lock's own helper, the way
    // review-ask-dispatch reads the very same lock family. A private
    // contract with runExclusive's return shape here would stop detecting a
    // held lock the moment that shape changes, and a due step would run as
    // if unlocked — the race this slice exists to close.
    if (wasLockSkipped(result)) return { ran: false, deferred: true, reason: "customer_lock_held" };
    return result;
  },

  async _runSequenceStepUnlocked(sequenceId) {
    const seq = await db("review_sequences").where({ id: sequenceId }).first();
    if (!seq || seq.status !== "active") return { ran: false, reason: "not_active" };
    // Re-read under the customer's send lock: a row moved to a later time
    // after the runner selected it (pullAskAfterHeldReport takes the same
    // lock) is not due yet.
    if (seq.next_run_at && new Date(seq.next_run_at).getTime() > Date.now()) return { ran: false, deferred: true, reason: "not_due" };
    // A smart-window ask whose report the send window still queues (worker
    // downtime can bring this runner back before the scheduled-SMS rail)
    // waits for that report; the reason stays smart_window so the replay's
    // pullAskAfterHeldReport still finds it.
    const reportQueuedUntil = await this._heldReportQueuedRetryAt(seq);
    if (reportQueuedUntil) {
      await db("review_sequences").where({ id: seq.id, status: "active" }).whereNull("customer_requested")
        .update({ next_run_at: reportQueuedUntil, decision: sequenceDecision({ reason: "smart_window", plannedAt: reportQueuedUntil, nextEvalAt: reportQueuedUntil }), updated_at: new Date() });
      return { ran: false, deferred: true, reason: "report_queued", retryAt: reportQueuedUntil };
    }
    let plan = Array.isArray(seq.plan) ? seq.plan : JSON.parse(seq.plan || "[]");
    const customer = await db("customers").where({ id: seq.customer_id }).first();

    // Late-arriving series context (codex #3235 r9 P1): completion enrolls
    // BEFORE staff book the follow-up from the completion CTA, so the plan
    // persisted at enrollment can be stale by the first send. Re-resolve
    // once, while NOTHING has been sent, for auto enrollments only — an
    // operator-started sequence keeps its explicit plan. A re-resolve that
    // says skip (now a middle visit) stops the sequence; a changed plan and
    // series flags are persisted before any guard reads them.
    if (seq.started_by === "post_service" && (seq.touches_sent || 0) === 0 && (seq.current_step || 0) === 0) {
      try {
        const re = await this.resolveSequencePlanForEnrollment({
          customerId: seq.customer_id,
          serviceRecordId: seq.service_record_id,
          scheduledServiceId: seq.scheduled_service_id,
          // A recorded "customer asked for the link" never takes the results-visit skip.
          customerRequested: seq.customer_requested || null,
          askContext: seq.ask_context || null,
        });
        if (re.error) {
          // Defer, never send on a possibly-stale plan (codex #3235 r19 P1):
          // a follow-up booked after enrollment may have flipped this to a
          // single first-treatment ask, so retry the classification next tick.
          const nextEvalAt = new Date(Date.now() + 30 * 60 * 1000);
          await db("review_sequences")
            .where({ id: seq.id, status: "active" })
            .update({ next_run_at: nextEvalAt, decision: sequenceDecision({ reason: "plan_reresolution_unavailable", nextEvalAt }), updated_at: new Date() })
            .catch(() => {});
          return { ran: false, deferred: true, reason: "plan_reresolution_unavailable" };
        }
        if (re.skip) {
          await db("review_sequences").where({ id: seq.id }).update({
            status: "stopped",
            stop_reason: re.skip,
            next_run_at: null,
            completed_at: new Date(),
            updated_at: new Date(),
          });
          return { ran: false, stopped: true, reason: re.skip };
        }
        const swap = await persistReresolvedPlan(seq, plan, re);
        plan = swap.plan;
        if (swap.deferred) return swap.deferred;
      } catch {
        // Same posture as re.error (codex r19): a blip mid-swap must defer,
        // not send against a possibly half-updated plan/flag pair.
        const nextEvalAt = new Date(Date.now() + 30 * 60 * 1000);
        await db("review_sequences")
          .where({ id: seq.id, status: "active" })
          .update({ next_run_at: nextEvalAt, decision: sequenceDecision({ reason: "plan_reresolution_unavailable", nextEvalAt }), updated_at: new Date() })
          .catch(() => {});
        return { ran: false, deferred: true, reason: "plan_reresolution_unavailable" };
      }
    }

    const stop = async (reason) => {
      await db("review_sequences").where({ id: seq.id }).update({
        status: reason === "completed" ? "completed" : "stopped",
        stop_reason: reason,
        next_run_at: null,
        completed_at: new Date(),
        updated_at: new Date(),
      });
      return { ran: false, stopped: true, reason };
    };
    // A tracked click ends the link-bearing ASKS only; a private no-link
    // check-in (resolution_check / satisfaction_confirm) is not a review ask and
    // still goes out. Returns a runner result, or null to carry on and send the
    // current step (a check-in).
    // Skip the current ask without sending: advance exactly as after a send
    // (same schedule), but no touch is counted. `claimed`: the step's send
    // claim (next_run_at NULL) is already taken. `onAdvanced` runs on
    // `database` only when the cadence row actually moved (it is still active).
    const skipStep = async (reason, detail = null, { database = db, onAdvanced = null } = {}) => {
      const step = seq.current_step;
      const nextStep = step + 1;
      // The skipped step was the last: the cadence is done, as after a send.
      if (nextStep >= plan.length) {
        const moved = await database("review_sequences").where({ id: seq.id, status: "active" }).update({
          status: "completed", stop_reason: "completed", current_step: nextStep, next_run_at: null,
          completed_at: new Date(), decision: sequenceDecision({ reason, detail }), updated_at: new Date(),
        });
        if (moved && onAdvanced) await onAdvanced();
        return { ran: true, sent: false, stepSkipped: true, completed: true, reason, step };
      }
      const next_run_at = nextTouchRunAt({ startedAt: seq.started_at, step: plan[nextStep], previousStep: plan[step] || null });
      const moved = await database("review_sequences").where({ id: seq.id, status: "active" }).update({
        current_step: nextStep,
        next_run_at,
        decision: sequenceDecision({ reason, plannedAt: next_run_at, nextEvalAt: next_run_at, detail }),
        updated_at: new Date(),
      });
      if (moved && onAdvanced) await onAdvanced();
      // Never `skipped`: that is runExclusive's held-lock shape, and
      // _runSequenceStep would report this step as a busy lock.
      return { ran: true, sent: false, stepSkipped: true, reason, step };
    };
    const handleClick = async () => {
      const disposition = this._clickDisposition(seq, plan);
      if (disposition === "stop") return stop("clicked");
      if (disposition === "proceed") return null;
      return skipStep("ask_skipped_review_link_clicked");
    };
    // Parking a sequence behind its summary is resumable, so it must never
    // overwrite a stop an operator recorded while this step was running.
    this._parkSequence = async (sequenceId) => {
      const Summary = require("./visit-completion-summary");
      await db("review_sequences").where({ id: sequenceId, status: "active" }).update({
        status: "stopped", stop_reason: Summary.PARKED_REVIEW_REASON, completed_at: new Date(), updated_at: new Date(),
      });
      return { ran: false, stopped: true, reason: Summary.PARKED_REVIEW_REASON };
    };

    if (!customer || customer.deleted_at) return stop("deleted");
    if (customer.has_left_google_review) return stop("reviewed");
    try {
      if (await customerHasLinkedGoogleReview(seq.customer_id)) return stop("reviewed");
    } catch {
      /* google_reviews may not exist */
    }
    // Stop once the customer has ENGAGED with any touch in this cadence — the
    // /rate flow marks the row submitted/rated (score/category) WITHOUT setting
    // has_left_google_review or a google_reviews row, so a passive/detractor who
    // gave private feedback must not keep getting Day-3/7 review asks.
    const submitted = await db("review_requests")
      .where({ sequence_id: seq.id })
      .whereNotNull("submitted_at")
      .first()
      .catch(() => null);
    const rated = submitted
      ? null
      : await db("review_requests")
          .where({ sequence_id: seq.id })
          .whereNotNull("rated_at")
          .first()
          .catch(() => null);
    // Also catch a NON-PROMOTER draft score tap — /rate/:token/score stores
    // score + category WITHOUT submitted_at, and the touch is followup_sent=true
    // so the legacy low-score path won't catch it either. A detractor/passive
    // who tapped a low score must not keep getting Day-3/7 review asks.
    const lowDraft = submitted || rated
      ? null
      : await db("review_requests")
          .where({ sequence_id: seq.id })
          .whereNotNull("score")
          .whereNot("category", "promoter")
          .first()
          .catch(() => null);
    if (submitted || rated || lowDraft) return stop("responded");
    // Direct-link engagement: with GATE_REVIEW_DIRECT_LINK there is no submit
    // event — the tracked redirect stamping redirected_at IS the response.
    // The redirect route stops the sequence inline; this is the backstop for
    // legacy google_review_clicked stamps and any missed inline stop.
    const clicked = await db("review_requests")
      .where({ sequence_id: seq.id })
      .where((b) => b.whereNotNull("redirected_at").orWhere("google_review_clicked", true))
      .first()
      .catch(() => null);
    if (clicked) {
      const handled = await handleClick();
      if (handled) return handled;
    }
    if (seq.current_step >= plan.length) return stop("completed");
    // The send-time guard also runs BEFORE the spacing / cap holds for an ask
    // step, so a click ends (or skips) it now instead of leaving it deferred for
    // days; sendOutreachTouch re-checks at the provider boundary.
    if (OUTREACH.isAskTemplate(plan[seq.current_step]?.templateKey)
      && await ClickGuard.touchSuppressedByClick(seq.customer_id, {
        serviceRecordId: seq.service_record_id,
        scheduledServiceId: seq.scheduled_service_id,
        fallbackAnchor: seq.created_at || seq.started_at || null,
      })) {
      const handled = await handleClick();
      if (handled) return handled;
    }
    // Same-series exemption set, computed once for the cap check AND the
    // supersession check below (codex #3235 r2+r5+r6 P1s): the visit-1 ask
    // of THIS sequence's own series never supersedes or caps its final
    // cadence; any other sequence's ask still does.
    const runnerExemptIds = seq.series_final === true
      ? await this._seriesExemptSequenceIds(seq.customer_id, { serviceRecordId: seq.service_record_id, scheduledServiceId: seq.scheduled_service_id })
      : [];
    const runnerExempt = new Set(runnerExemptIds);

    // Keep the whole cadence within the lifetime 3-ask cap: a customer who had
    // 1-2 prior asks must not reach 4-5 via the cadence. Delivered ask touches
    // (incl. this cadence's own) are counted, so the sequence stops once 3 is hit.
    let askStats;
    try {
      // The persisted enrollment-time flag (codex #3235 r5 P1) gates the
      // exemption; the exempt set is the SAME-SERIES sequence ids (r6 P1),
      // so another series' first-treatment ask still counts here. The
      // series-final cadence itself still delivers its full 3 (owner 1+3).
      askStats = await this.getDeliveredAskStats(seq.customer_id, { exemptSequenceIds: runnerExemptIds });
    } catch {
      // Fail CLOSED: sendOutreachTouch does NOT enforce the lifetime cap, so a
      // stats blip must defer the step (retry next tick), not send a 4th ask.
      const nextEvalAt = new Date(Date.now() + 30 * 60 * 1000);
      await db("review_sequences")
        .where({ id: seq.id, status: "active" })
        .update({ next_run_at: nextEvalAt, decision: sequenceDecision({ reason: "cap_stats_unavailable", nextEvalAt }), updated_at: new Date() })
        .catch(() => {});
      return { ran: false, deferred: true, reason: "cap_stats_unavailable" };
    }
    if (askStats.count >= 3) return stop("capped");
    try {
      const prefs = await db("notification_prefs").where({ customer_id: seq.customer_id }).first();
      if (prefs && prefs.review_request === false) return stop("opted_out");
      if (prefs && prefs.sms_enabled === false && prefs.email_enabled === false) return stop("opted_out");
    } catch {
      /* ignore */
    }
    // A combined-visit summary parked as uncertain (a bounce) must settle
    // before its review ask reaches a provider: the step parks the sequence
    // under the reason the closeout coordinator resumes.
    if (seq.service_record_id) {
      const Summary = require("./visit-completion-summary");
      const parked = await Summary.visitSummaryUncertainForRecord(seq.service_record_id);
      if (parked === null) {
        // Persisted like the other deferrals, or the due timestamp would
        // select this sequence again on every cron pass.
        const retryAt = new Date(Date.now() + 30 * 60 * 1000);
        await db("review_sequences").where({ id: seq.id, status: "active" }).update({ next_run_at: retryAt, updated_at: new Date() });
        return { ran: false, deferred: true, retryAt, reason: "summary_state_unavailable" };
      }
      if (parked) return this._parkSequence(seq.id);
    }

    // Gate-toggle hygiene (Codex P2, r4): while GATE_REVIEW_SEQUENCES is off
    // the cron freezes active rows in place — completions deliver legacy asks
    // in the meantime, and re-enabling the gate would otherwise resume relic
    // steps. Two deterministic retirements:
    //  - stale: a step OVERDUE by more than 7 days can only be a resumed
    //    relic (normal cron lag is minutes). Overdue-based, NOT age-based —
    //    an operator may legitimately schedule the first touch up to 30 days
    //    out, and that step arrives just-due, never deeply overdue
    //    (Codex P2, r5). A NULL next_run_at (inline start) is brand new.
    //  - superseded: an ask DELIVERED outside this sequence since 30 days ago
    //    (legacy path, manual one-off) means the customer was already
    //    contacted — another touch inside the cooldown would double-ask.
    const dueAtMs = seq.next_run_at ? new Date(seq.next_run_at).getTime() : null;
    if (dueAtMs != null && Number.isFinite(dueAtMs) && Date.now() - dueAtMs > 7 * 86400000) {
      return stop("stale");
    }
    let recentAskRows = [];
    let lastAskAt = null;
    let askLookupFailed = false;
    try {
      const supersedeSince = new Date(Date.now() - 30 * 86400000);
      // Confirmed deliveries can permanently supersede a cadence. An
      // unresolved legacy follow-up reservation is separate evidence: it
      // holds the 72-hour spacing floor below but cannot prove delivery.
      [recentAskRows, lastAskAt] = await Promise.all([
        deliveredAskRows(seq.customer_id, { since: supersedeSince, includeReservations: false }),
        lastDeliveredAskAt(seq.customer_id, { since: supersedeSince }),
      ]);
    } catch {
      askLookupFailed = true; // hygiene check is best-effort; the 3-day rule fails closed (below)
    }
    const externallyAsked = recentAskRows.some(
      (r) => r.sequence_id !== seq.id
        && !(OUTREACH.CAP_EXEMPT_TEMPLATE_KEYS.includes(r.template_key)
          && r.sequence_id && runnerExempt.has(r.sequence_id)),
    );
    if (externallyAsked) return stop("superseded");

    // Mid-cadence manual-ask standdown (codex #3235 r1 P1): the owner can
    // hand-send an ask AFTER enrollment (evening of a next-morning Day-0, or
    // between Day 0 and Day 4). Scoped to evidence since the sequence
    // started. This standdown is distinct from the 72-hour dispatch floor:
    // an operator-started cadence still needs spacing from earlier staff asks.
    let manualAskRecent = false;
    if (seq.started_at) {
      try {
        // An ambiguous attempt enforces spacing below; it does not prove a
        // staff send that should permanently retire this cadence.
        manualAskRecent = await this.manualReviewAskSentRecently(seq.customer_id, {
          since: seq.started_at, failClosed: true, includeReservations: false,
        });
      } catch (err) {
        askLookupFailed = true; // (codex #4141 r4 P1)
        logger.warn(`[review] staff-ask lookup failed (sequenceId=${seq.id}): ${err.message}`);
      }
    }

    if (manualAskRecent) return stop("manual_ask_recent");

    // Yearly review ask was removed (owner 2026-12-14); retire any historical active row without sending.
    if (seq.started_by === "yearly") return stop("yearly_removed");

    // Tap pause (owner 2026-11-02, D3): an automatic cadence stands down when the customer
    // tapped a tracked review link in the last 180 days (a tap on this cadence stopped it above). A
    // cadence a person started, or one the customer asked for (its own stamp or its visit record),
    // keeps going. A failed lookup defers an ask step (below).
    if (seq.started_by === "post_service" && !seq.customer_requested) {
      let tapPaused = false;
      try {
        tapPaused = await ClickGuard.tapPauseActive(seq.customer_id)
          && !await ClickGuard.customerAskedForLink({ serviceRecordId: seq.service_record_id });
      } catch (err) {
        askLookupFailed = true;
        logger.warn(`[review] tap-pause lookup failed (sequenceId=${seq.id}): ${err.message}`);
      }
      if (tapPaused) return stop("tap_pause");
    }

    // The 3-day rule, re-checked at the dispatch boundary (owner ruling
    // 2026-09-07): the schedule computed at the last send can be overtaken —
    // a Day-0 held by the send window and sent late, a retry, a same-series
    // first-treatment ask — so the last DELIVERED ask decides, not the plan.
    // A held step keeps its place: next_run_at moves to lastSent + 72h (then
    // the weekday shift), the decision says why, and nothing is dropped.
    // Only an ask is spaced: a private no-link check-in an admin plan names
    // (resolution_check / satisfaction_confirm) is a support message and
    // must not wait 72 h behind the last ask (codex #4141 r1).
    const stepForSpacing = plan[seq.current_step] || {};
    // By TEMPLATE regardless of the requested channel (codex #4141 r3 P2): an
    // admin plan may label a no-link check-in "email"; sendOutreachTouch
    // forces it to SMS anyway, and it is still a support message, not an ask.
    // A template-less step (the default email nudge) counts as an ask.
    const stepIsAsk = OUTREACH.isAskTemplate(stepForSpacing.templateKey);
    let manualAskAt = null;
    if (stepIsAsk) {
      try {
        manualAskAt = await this.manualReviewAskSentRecently(seq.customer_id, {
          since: new Date(Date.now() - ASK_SPACING_MS), failClosed: true, returnAt: true,
        });
      } catch {
        askLookupFailed = true;
      }
    }
    if (stepIsAsk && askLookupFailed) {
      // No evidence is not "no ask": an unavailable lookup (either source)
      // defers the step instead of sending inside the promised 72 h
      // (codex #4141 r1 P1, r4 P1); a no-link check-in proceeds.
      const nextEvalAt = new Date(Date.now() + 30 * 60 * 1000);
      await db("review_sequences")
        .where({ id: seq.id, status: "active" })
        .update({ next_run_at: nextEvalAt, decision: sequenceDecision({ reason: "spacing_lookup_unavailable", nextEvalAt }), updated_at: new Date() });
      return { ran: false, deferred: true, reason: "spacing_lookup_unavailable", retryAt: nextEvalAt };
    }
    const anchorMs = Math.max(lastAskAt ? lastAskAt.getTime() : 0, manualAskAt ? manualAskAt.getTime() : 0);
    if (stepIsAsk && anchorMs && Date.now() - anchorMs < ASK_SPACING_MS) {
      let spacedAt = new Date(anchorMs + ASK_SPACING_MS);
      if (stepForSpacing.weekdaysOnly) spacedAt = shiftToWeekdayMorning(spacedAt);
      await db("review_sequences")
        .where({ id: seq.id, status: "active" })
        .update({ next_run_at: spacedAt, decision: sequenceDecision({ reason: "spacing", plannedAt: spacedAt, nextEvalAt: spacedAt }), updated_at: new Date() });
      return { ran: false, deferred: true, reason: "spacing", retryAt: spacedAt };
    }
    // Review-ask holds (GATE_REVIEW_ASK_TECH_VOICE, owner rulings
    // 2026-10-01), read for an ask after every other check
    // (review-ask-holds.js askHold decides; this applies it). Every hold is
    // recorded with its reason (the review page shows it).
    const step = plan[seq.current_step] || {};
    const stepHold = await applyPreSendStepHolds(this, { seq, plan, step, stepIsAsk, skipStep });
    if (stepHold) return stepHold;

    // Final atomic claim right before sending: an admin Stop (or a completing
    // touch on a sibling row) can land between the reads above and here. Flip
    // next_run_at to NULL only if the row is STILL active — if 0 rows update,
    // it was stopped/completed concurrently, so bail without sending. (The
    // value is restored to the real schedule on success/retry below.)
    const claimed = await db("review_sequences")
      .where({ id: seq.id, status: "active" })
      .update({ next_run_at: null, updated_at: new Date() });
    if (!claimed) return { ran: false, reason: "not_active" };

    let outcome;
    try {
      outcome = await this.sendOutreachTouch({
        customer,
        channel: step.channel || "sms",
        templateId: step.templateKey || null,
        locationId: seq.location_id,
        techName: seq.tech_name,
        serviceType: seq.service_type,
        // serviceDate is NOT passed here: sendOutreachTouch recovers the real
        // service_date (and technician) from service_record_id — or from the
        // persisted visit id when no record backs the sequence (codex #3235
        // r8 P2) — which grounds both the touch row and the drafter's
        // "completed N days ago" fact; seq.started_at would shadow that.
        serviceRecordId: seq.service_record_id,
        scheduledServiceId: seq.scheduled_service_id,
        sequenceId: seq.id,
        sequenceStep: seq.current_step,
        triggeredBy: "sequence",
        manageRetryVia: "sequence",
        askContext: seq.ask_context,
        strictChannel: Boolean(step.strictChannel), eveningCutoff: { seq, step },
      });
    } catch (err) {
      // The drafted touch repeats an earlier one or hit recent customer friction:
      // held, never reworded. Nothing was sent; the cadence moves to its next step.
      if (err?.heldTouch) return skipStep(heldTouchSkipReason(err.heldTouch), err.heldTouch);
      // The claim above cleared next_run_at; if the touch throws BEFORE handling
      // its own outcome (e.g. the review_requests insert or short-link fails),
      // restore a retry time so the cron picks the sequence up again instead of
      // stranding it with next_run_at = null.
      const nextEvalAt = new Date(Date.now() + 30 * 60 * 1000);
      await db("review_sequences")
        .where({ id: seq.id, status: "active" })
        .update({ next_run_at: nextEvalAt, decision: sequenceDecision({ reason: "send_error_retry", nextEvalAt }), updated_at: new Date() })
        .catch(() => {});
      throw err;
    }

    if (outcome.ok && outcome.sent) {
      const nextStep = seq.current_step + 1;
      // The post-send advance/complete is conditional on status='active': if an
      // admin Stop landed WHILE sendOutreachTouch was awaiting Twilio/SendGrid,
      // status is now 'stopped' and these update 0 rows — so a stop during the
      // send window is honored (the next touch won't be scheduled) rather than
      // silently undone by re-activating the row.
      // A summary bounce can park this sequence after the provider accepted
      // the step but before this bookkeeping (the packet handoff ends at
      // provider return). The delivered step is still recorded on the parked
      // row — status untouched — so the recovery resumes the NEXT step at its
      // schedule instead of replaying the one that went out.
      const advanceSentStep = async (updates) => {
        const active = await db("review_sequences").where({ id: seq.id, status: "active" }).update(updates);
        if (active) return active;
        const Summary = require("./visit-completion-summary");
        return db("review_sequences").where({ id: seq.id, status: "stopped", stop_reason: Summary.PARKED_REVIEW_REASON }).update(updates);
      };
      if (nextStep >= plan.length) {
        await advanceSentStep({
          status: "completed",
          stop_reason: "completed",
          current_step: nextStep,
          touches_sent: seq.touches_sent + 1,
          last_touch_at: new Date(),
          next_run_at: null,
          completed_at: new Date(),
          updated_at: new Date(),
        });
        return { ran: true, sent: true, completed: true, step: seq.current_step };
      }
      // main's 72-hour cadence spacing (#4330 — the next touch is placed
      // from the PREVIOUS step too) through this branch's advanceSentStep,
      // which falls back to the PARKED row when the step was parked
      // mid-send.
      const next_run_at = nextTouchRunAt({ startedAt: seq.started_at, step: plan[nextStep], previousStep: plan[seq.current_step] || null });
      await advanceSentStep({
        current_step: nextStep,
        touches_sent: seq.touches_sent + 1,
        last_touch_at: new Date(),
        next_run_at,
        decision: sequenceDecision({ reason: "follow_up_scheduled", plannedAt: next_run_at, nextEvalAt: next_run_at }),
        updated_at: new Date(),
      });
      return { ran: true, sent: true, step: seq.current_step };
    }

    if (outcome.reason === "visit_summary_parked") return this._parkSequence(seq.id);
    if (outcome.uncertain) {
      // The provider handoff crossed the SDK boundary with no definitive
      // accept/reject — the customer may already hold this touch. Hold the
      // WHOLE sequence rather than reschedule this step: the generic
      // 30-minute retry below would re-run sendOutreachTouch and send a
      // second text (codex #4338 P1). next_run_at stays null and status
      // stays 'active' (not the enrollment-only 'deferred' lifecycle
      // _sweepDeferredEnrollments owns, which restarts via
      // startReviewSequence rather than resuming this step) so the due
      // sweep's next_run_at scan never re-picks this row automatically;
      // stopReviewSequence still reaches an 'active' row for a manual stop.
      // The step stays claimed for reconcileStrandedSends, which advances
      // the sequence on proof of the send or reschedules it when the
      // provider reports none.
      await db("review_sequences").where({ id: seq.id }).update({
        decision: sequenceDecision({ reason: "provider_outcome_uncertain" }),
        updated_at: new Date(),
      });
      return { ran: false, deferred: true, uncertain: true, step: seq.current_step };
    }
    if (outcome.terminal || outcome.blocked) {
      if (outcome.reason === "no_contact") return stop("no_contact");
      if (outcome.reason === "already_reviewed") return stop("reviewed");
      if (outcome.reason === "review_link_clicked") return (await handleClick()) || stop("clicked");
      return stop("opted_out");
    }

    // Deferred / transient → retry this step later without advancing. Only a
    // real quiet-hours hold is a planned send at the window; every other
    // deferral (provider blip, consent lookup, push in flight) carries a
    // synthesized nextAllowedAt too, so classify by the outcome code, not by
    // the presence of a retry time (codex #4140 r1).
    let retryAt = outcome.nextAllowedAt ? new Date(outcome.nextAllowedAt) : new Date(Date.now() + 30 * 60 * 1000);
    // A weekdays-only step keeps its constraint on the retry too: a Friday
    // evening quiet-hours hold would otherwise plan Saturday 08:00, and the
    // spacing floor being satisfied by then lets the touch go out on a
    // weekend (codex #4330 P2). Weekday retries pass through unchanged.
    if (plan[seq.current_step]?.weekdaysOnly) retryAt = shiftToWeekdayMorning(retryAt);
    const decision = outcome.code === "QUIET_HOURS_HOLD"
      ? sequenceDecision({ reason: "send_window", plannedAt: retryAt, nextEvalAt: retryAt })
      : sequenceDecision({ reason: outcome.reason || "provider_retry", nextEvalAt: retryAt });
    await db("review_sequences").where({ id: seq.id }).update({ next_run_at: retryAt, decision, updated_at: new Date() });
    return { ran: false, deferred: true, retryAt };
  },

  /** Cron: advance all due review sequences. Gated by GATE_REVIEW_SEQUENCES. */
  /**
   * Redeem enrollments parked while an opener's send was in flight (codex
   * #3243 r21 P2). At-most-once via delete-claim; already_active re-parks
   * with backoff (preserving the original parking time for the 24h age
   * cap); any other non-start (dedupe, cap, engagement) is terminal.
   */
  async _sweepDeferredEnrollments() {
    // Claim WITHOUT deleting (codex #3243 r23 P2): the parking row is the
    // one-shot final's only durable retry, and an outage that fails the
    // start would likely fail a restore-insert too. The lease is a status
    // flip ('redeeming'); the row is removed only on a successful or
    // terminal result, and a crash mid-redeem is reclaimed after 15
    // minutes via the stale leg.
    const due = await db("review_sequences")
      .where({ status: "deferred" })
      .whereNotNull("next_run_at")
      .where("next_run_at", "<=", new Date())
      .limit(10);
    const stale = await db("review_sequences")
      .where({ status: "redeeming" })
      .where("updated_at", "<=", new Date(Date.now() - 15 * 60 * 1000))
      .limit(10);
    let redeemed = 0;
    for (const row of [...due, ...stale]) {
      const claimed = await db("review_sequences")
        .where({ id: row.id, status: row.status })
        .update({ status: "redeeming", updated_at: new Date() });
      if (!claimed) continue;
      const parkedAt = row.completed_at ? new Date(row.completed_at).getTime() : 0;
      if (parkedAt && Date.now() - parkedAt > 24 * 3600000) {
        logger.warn(`[review] deferred final expired unredeemed (customerId=${row.customer_id})`);
        await db("review_sequences").where({ id: row.id }).del();
        continue;
      }
      // startReviewSequence always returns an outcome object (every path
      // above returns { started, reason }); a throw is the catch below.
      let result;
      // The parked row's own enrollment reason (opener_in_flight carries the
      // final's reason) becomes the redeemed sequence's decision; the park
      // time is its planned/next-eval instant (codex #4140 r5).
      const parkedReason = parseDecision(row.decision)?.enrollmentReason || null;
      const parkedAtISO = row.started_at || new Date();
      try {
        result = await this.startReviewSequence({
          customerId: row.customer_id,
          plan: typeof row.plan === "string" ? JSON.parse(row.plan) : row.plan,
          startedBy: row.started_by,
          locationId: row.location_id,
          serviceType: row.service_type,
          techName: row.tech_name,
          serviceRecordId: row.service_record_id,
          scheduledServiceId: row.scheduled_service_id,
          firstTouchAt: row.started_at ? new Date(row.started_at) : null,
          seriesFinal: row.series_final === true,
          customerRequested: parseDecision(row.customer_requested), askContext: parseDecision(row.ask_context),
          decision: parkedReason ? sequenceDecision({ reason: parkedReason, plannedAt: parkedAtISO, nextEvalAt: parkedAtISO }) : null,
        });
      } catch (err) {
        logger.error(`[review] deferred enrollment redeem failed (customerId=${row.customer_id} errType=${err?.name || "Error"})`);
        // Release the lease with backoff — the row survives the outage.
        await db("review_sequences")
          .where({ id: row.id, status: "redeeming" })
          .update({ status: "deferred", next_run_at: new Date(Date.now() + 30 * 60 * 1000), updated_at: new Date() })
          .catch(() => {});
        continue;
      }
      if (result.started) {
        redeemed += 1;
        await db("review_sequences").where({ id: row.id, status: "redeeming" }).del();
        continue;
      }
      if (result.reason === "already_active") {
        // Opener still active — release with backoff.
        await db("review_sequences")
          .where({ id: row.id, status: "redeeming" })
          .update({ status: "deferred", next_run_at: new Date(Date.now() + 30 * 60 * 1000), updated_at: new Date() });
        continue;
      }
      if (result.reason === "deferred_inflight") {
        // startReviewSequence may have seen THIS claimed row as the
        // existing park and inserted nothing (codex #3243 r24 P2) — only
        // drop it when a DISTINCT replacement actually exists; otherwise
        // release it back with backoff, or a hung provider call would
        // consume the sole durable retry.
        const replacement = await db("review_sequences")
          .where({ customer_id: row.customer_id, status: "deferred" })
          .where("id", "!=", row.id)
          .first();
        if (replacement) {
          await db("review_sequences").where({ id: row.id, status: "redeeming" }).del();
          // Carry the original parking time so the age cap stays honest.
          await db("review_sequences")
            .where({ id: replacement.id, status: "deferred" })
            .update({ completed_at: row.completed_at || new Date() });
        } else {
          await db("review_sequences")
            .where({ id: row.id, status: "redeeming" })
            .update({ status: "deferred", next_run_at: new Date(Date.now() + 30 * 60 * 1000), updated_at: new Date() });
        }
        continue;
      }
      // Terminal (dedupe, cap, engagement, resolver skip) — done with it.
      await db("review_sequences").where({ id: row.id, status: "redeeming" }).del();
    }
    return { redeemed };
  },

  async processReviewSequences() {
    let redeemed = 0;
    try {
      ({ redeemed } = await this._sweepDeferredEnrollments());
    } catch (err) {
      logger.error(`[review] deferred-enrollment sweep failed (errType=${err?.name || "Error"})`);
    }
    const due = await db("review_sequences")
      .where({ status: "active" })
      .whereNotNull("next_run_at")
      .where("next_run_at", "<=", new Date())
      .orderBy("next_run_at", "asc")
      .limit(25);
    let sent = 0;
    let stopped = 0;
    let completed = 0;
    let deferred = 0;
    for (const seq of due) {
      try {
        const r = await this._runSequenceStep(seq.id);
        if (r.sent) sent++;
        if (r.completed) completed++;
        else if (r.stopped) stopped++;
        if (r.deferred) deferred++;
      } catch (err) {
        logger.error(`[review] sequence step failed (sequenceId=${seq.id} errType=${err?.name || "Error"})`);
      }
    }
    if (sent || stopped || completed || deferred || redeemed) {
      logger.info(`[review] Sequences: ${sent} sent, ${completed} completed, ${stopped} stopped, ${deferred} deferred, ${redeemed} redeemed`);
    }
    return { sent, stopped, completed, deferred, redeemed };
  },

  // The combined-visit summary this ask follows must not be parked as
  // uncertain at the moment the provider is contacted.
  async _visitSummaryPreDispatch(serviceRecordId) {
    if (!serviceRecordId) return { ok: true };
    const uncertain = await require("./visit-completion-summary").visitSummaryUncertainForRecord(serviceRecordId);
    if (uncertain === null) return { ok: false, code: "VISIT_SUMMARY_STATE_UNAVAILABLE", reason: "The visit summary state could not be read", retryable: true };
    return uncertain ? { ok: false, code: "VISIT_SUMMARY_UNCERTAIN", reason: "The visit summary this review follows is awaiting recovery" } : { ok: true };
  },

  // A blocked summary verdict at the provider is never a policy block: a
  // parked summary parks the ask (resumable), an unreadable state defers it.
  _visitSummaryVerdictOutcome(result, request) {
    if (!result?.blocked || !["VISIT_SUMMARY_UNCERTAIN", "VISIT_SUMMARY_STATE_UNAVAILABLE"].includes(result.code)) return null;
    const parked = result.code === "VISIT_SUMMARY_UNCERTAIN";
    return { ok: false, retryable: true, deferred: true, channel: "sms", requestId: request?.id,
      reason: parked ? "visit_summary_parked" : "summary_state_unavailable",
      nextAllowedAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() };
  },

  async stopReviewSequence(sequenceId, reason = "manual", { trx = null, repoint = null } = {}) {
    // A parked series final ('deferred', _parkDeferredFinal) is a durable
    // enrollment too: it blocks a new cadence for the customer and only the
    // redemption sweep ever touches it, so the stop path must reach it or
    // the owner has no way to clear it (codex #4140 r18 P2). A 'redeeming'
    // row is the sweep's 15-minute lease mid-flight — every lease
    // transition is status-guarded, so it is left to settle (deferred,
    // active, or gone) and the caller retries; stopped: false says so.
    const now = new Date();
    const updated = await (trx || db)("review_sequences")
      .where({ id: sequenceId })
      .whereIn("status", ["active", "deferred"])
      .update({
        ...(repoint ? { [repoint.column]: repoint.winnerId } : {}),
        status: "stopped",
        stop_reason: reason,
        next_run_at: null,
        completed_at: now,
        updated_at: now,
      });
    return { stopped: updated > 0 };
  },


  /**
   * True when the ACTIVE review_request_email version renders the
   * {{intro_paragraph}} variable — the precondition for drafting/attributing
   * a personalized email intro (codex #3235 r6 P2). Fail-closed: template
   * copy sends, no drafting spend, honest analytics.
   */
  async _emailIntroVariableActive() {
    try {
      const t = await db("email_templates")
        .where({ template_key: "review_request_email" })
        .select("active_version_id")
        .first();
      if (!t?.active_version_id) return false;
      const v = await db("email_template_versions")
        .where({ id: t.active_version_id })
        .select("blocks")
        .first();
      const blocks = typeof v?.blocks === "string" ? v.blocks : JSON.stringify(v?.blocks || "");
      return blocks.includes("{{intro_paragraph}}");
    } catch {
      return false;
    }
  },

  /**
   * Sequence ids whose delivered first-treatment ask belongs to the SAME
   * treatment series as the given service record (codex #3235 r6 P1): the
   * cap/cooldown exemption must not blanket-hide every first-treatment ask —
   * two back-to-back series would otherwise reach 5 asks in the rolling
   * window. Series lineage: the current visit's parent/followup-source
   * visit(s), or (named two-treatment packages without linkage) prior
   * completed same-service visits in the last 60 days. Fail-open to [] —
   * no exemption means FEWER sends, never more.
   */
  /**
   * Technician-declared initial setup (codex #3243 r10 P2): rodent_trapping
   * reports REQUIRE trap_visit_type, frozen into service_data's
   * typedReportSnapshot (or a companion snapshot when trapping rides a
   * combined visit). Absence or a parse failure falls back to inference —
   * the declaration is an override, not a gate.
   */
  async _declaredTrapVisitType({ serviceRecordId = null, scheduledServiceId = null } = {}) {
    // Returns 'initial' | 'followup' | null (codex #3243 r14 P2: the
    // explicit "Follow-up check" declaration is a position signal too —
    // collapsing it into "not declared" sent a duplicate opener ask when
    // the window missed the real prior).
    // DB failures PROPAGATE (codex #3243 r13 P1): collapsing them into
    // "not declared" let a genuine new setup inherit the old program's
    // position — the resolver's retry/plan_resolution_failed path must see
    // the error. Only parse/shape problems fall back to inference.
    let record = null;
    if (serviceRecordId) {
      record = await db("service_records").where({ id: serviceRecordId }).select("service_data").first();
    }
    if (!record && scheduledServiceId) {
      record = await db("service_records")
        .where({ scheduled_service_id: scheduledServiceId })
        .orderBy("created_at", "desc")
        .select("service_data")
        .first();
    }
    if (!record?.service_data) return null;
    try {
      const data = typeof record.service_data === "string" ? JSON.parse(record.service_data) : record.service_data;
      const snapshots = [
        data?.typedReportSnapshot,
        ...(Array.isArray(data?.companionReportSnapshots) ? data.companionReportSnapshots : []),
      ];
      for (const snap of snapshots) {
        const t = String(snap?.values?.trap_visit_type || "").trim();
        if (t === "Initial setup") return "initial";
        if (t === "Follow-up check") return "followup";
        // Wildlife reports carry no trap_visit_type (codex #3243 r15 P2) —
        // derive the boundary from trap_actions: a pure install opens a
        // series; check/capture actions without an install are follow-ups.
        // Mixed or absent actions stay undeclared. The chips control
        // persists the value as a COMMA-JOINED STRING (codex #3243 r16 P2)
        // — accept both forms.
        const rawActions = snap?.values?.trap_actions;
        const actions = Array.isArray(rawActions)
          ? rawActions.map(String)
          : String(rawActions || "").split(",").map((a) => a.trim()).filter(Boolean);
        if (actions.length) {
          const installed = actions.includes("Trap installed") || actions.includes("One-way door installed");
          // 'Bait/lure refreshed' is deliberately NOT a check signal — new
          // traps get baited at setup too, and counting it made every real
          // install read as mixed/undeclared.
          const checked = actions.some((a) => [
            "Trap checked", "Capture removed", "Traps reset", "Trap removed", "No activity at traps",
          ].includes(a));
          if (installed && !checked) return "initial";
          if (checked && !installed) return "followup";
        }
      }
      return null;
    } catch {
      return null;
    }
  },

  async _isDeclaredInitialTrapVisit(args) {
    return (await this._declaredTrapVisitType(args)) === "initial";
  },

  /**
   * Engagement across a set of sequence ids (codex #3243 r11+r13 P1): a
   * customer who responded to any of the series' asks — sequence stopped
   * responded/clicked, request submitted/reviewed/rated, tracked redirect,
   * rated_at, legacy click stamp, or an abandoned NON-PROMOTER score tap
   * (the step runner's own lowDraft predicate) — must not receive the
   * final cadence. Separate simple queries by design (no OR groups).
   */
  async _seriesEngagement(seriesIds = []) {
    if (!seriesIds.length) return false;
    const engaged = (await db("review_sequences").whereIn("id", seriesIds).whereIn("stop_reason", ["responded", "clicked"]).first())
      || (await db("review_requests").whereIn("sequence_id", seriesIds).whereIn("status", ["submitted", "reviewed", "rated"]).first())
      || (await db("review_requests").whereIn("sequence_id", seriesIds).whereNotNull("redirected_at").first())
      || (await db("review_requests").whereIn("sequence_id", seriesIds).whereNotNull("rated_at").first())
      || (await db("review_requests").whereIn("sequence_id", seriesIds).where({ google_review_clicked: true }).first())
      || (await db("review_requests").whereIn("sequence_id", seriesIds).whereNotNull("score").whereNot("category", "promoter").first());
    return !!engaged;
  },

  async _seriesExemptSequenceIds(customerId, { serviceRecordId = null, scheduledServiceId = null, strict = false } = {}) {
    try {
      let visitId = scheduledServiceId || null;
      if (!visitId && serviceRecordId) {
        const sr = await db("service_records")
          .where({ id: serviceRecordId })
          .select("scheduled_service_id")
          .first();
        visitId = sr?.scheduled_service_id || null;
      }
      if (!visitId) return [];
      const visit = await db("scheduled_services as s")
        .leftJoin("services as sv", "s.service_id", "sv.id")
        .where("s.id", visitId)
        .select("s.id", "s.parent_service_id", "s.followup_source_service_id", "s.service_id", "s.scheduled_date", "s.property_id", "s.service_address_line1", "s.service_address_line2", "s.service_address_city", "s.service_address_zip", "s.window_start", "s.created_at", "sv.service_key", "sv.follow_up_interval_days")
        .first();
      if (!visit) return [];
      // Walk the FULL ancestor chain (codex #3235 r7 P1): in a 3+ visit
      // series the final visit's immediate parent is the middle visit, and
      // only the chain's first visit carries the exempt ask. Bounded depth
      // + cycle guard.
      // Traverse until the chain ends (codex #3235 r11 P1: trapping
      // programs legitimately reach visit 9+); the seen-set is the real
      // terminator, the depth cap is only a runaway guard.
      const seen = new Set([visit.id]);
      let sourceIds = [];
      const ancestorRows = [];
      let cursor = visit;
      for (let depth = 0; depth < 50; depth += 1) {
        const next = cursor.parent_service_id || cursor.followup_source_service_id;
        if (!next || seen.has(next)) break;
        seen.add(next);
        sourceIds.push(next);
        cursor = await db("scheduled_services as s")
          .leftJoin("services as sv", "s.service_id", "sv.id")
          .where("s.id", next)
          .select("s.id", "s.parent_service_id", "s.followup_source_service_id", "s.service_id", "s.scheduled_date", "s.property_id", "s.service_address_line1", "s.service_address_line2", "s.service_address_city", "s.service_address_zip", "s.window_start", "s.created_at", "sv.service_key", "sv.follow_up_interval_days")
          .first();
        if (!cursor) break;
        ancestorRows.push(cursor);
      }
      // Trapping merges family history INTO linked ancestry (codex #3243 r4
      // P1) rather than falling back either/or: a final linked only to the
      // middle visit made sourceIds nonempty, so the unlinked opener's
      // first_treatment_ask stayed unexempted and the cooldown rejected the
      // intended final cadence.
      if (visit.service_id && TRAPPING_MULTI_TREATMENT_KEYS.has(visit.service_key)
        // A declared initial IS its series' opener — nothing behind it
        // belongs to this series, so the family walk is skipped entirely
        // (codex #3243 r11 P1); linked ancestry (if any) stands alone.
        && !(await this._isDeclaredInitialTrapVisit({ scheduledServiceId: visit.id }))) {
        // Breadth-first opener trace (r3 P2 + r4 P1): every discovered
        // visit anchors its own window — adjacent checks chain past one
        // window's span (days 0/20/40) — and the seeds are the visit PLUS
        // its linked ancestors: linkage bridges date gaps the walk can't
        // cross, the walk reaches unlinked visits linkage can't. The
        // seen-set terminates; the hop cap is a runaway guard.
        const intervalDays = Number(visit.follow_up_interval_days) > 0 ? Number(visit.follow_up_interval_days) : 15;
        const windowDays = trappingWindowDaysFor(visit.service_key, intervalDays);
        const seriesKeys = trappingSeriesKeysFor(visit.service_key);
        const inPremise = await trappingPremiseMatcher(customerId, visit);
        const collectedRows = new Map(); // walk discoveries: id -> row
        const walkSelect = ["ps.id", "ps.scheduled_date", "ps.property_id", "ps.service_address_line1", "ps.service_address_line2", "ps.service_address_city", "ps.service_address_zip", "ps.window_start", "ps.created_at", "psv.service_key as service_key", "psv.follow_up_interval_days as follow_up_interval_days"];
        // The declared-opener boundary is GLOBAL across dequeues (codex
        // #3243 r12 P1): later cursors re-open windows behind the opener,
        // so the bound persists (and retro-prunes) rather than living one
        // iteration.
        let boundOpener = null;
        const afterBound = (r) => {
          if (!boundOpener || r.id === boundOpener.id) return true;
          const day = etDayWindow(r.scheduled_date, 0).anchorStr;
          const bDay = etDayWindow(boundOpener.scheduled_date, 0).anchorStr;
          if (day > bDay) return true;
          return day === bDay && compareSameDayVisits(r, boundOpener) >= 0;
        };
        // Linked ancestry is cut at the nearest declared initial too (codex
        // #3243 r13 P1): a stale link THROUGH the opener must not exempt
        // the previous program's ask. The cut opener seeds the walk's
        // global bound; ancestry ids without row data (broken chain) are
        // kept — unknown, not judged.
        let ancestryRows = ancestorRows;
        for (let i = 0; i < ancestorRows.length; i += 1) {
          if (await this._isDeclaredInitialTrapVisit({ scheduledServiceId: ancestorRows[i].id })) {
            boundOpener = ancestorRows[i];
            ancestryRows = ancestorRows.slice(0, i + 1);
            break;
          }
        }
        const keptAncestryIds = new Set(ancestryRows.map((r) => r.id));
        const ancestorById = new Map(ancestorRows.map((r) => [r.id, r]));
        const seedIds = new Set(sourceIds.filter((id) => keptAncestryIds.has(id) || !ancestorById.has(id)));
        const queue = [visit, ...ancestryRows.filter((r) => r.scheduled_date != null)];
        // Exhaust the queue (codex #3243 r6 P2): a dequeue cap truncated
        // long chains — each cursor can enqueue several same-window
        // siblings, starving the path to the opener. Termination is the
        // seen-set (nothing enqueues twice); the collected-size bound is a
        // runaway guard sized far above any real program.
        // Per-cursor windows follow the ORIGINATING program (codex #3243
        // r17 P2): a cross-key final (the return rides the generic
        // followup SKU) must not widen an exclusion program's tight
        // boundary — each cursor hops with its OWN key's window, and the
        // final's first hop borrows the nearest prior line row's key when
        // its own key is the generic followup SKU.
        let visitWindowDays = windowDays;
        let originWindowDays = null;
        if (GENERIC_TRAP_CHECK_KEYS.has(visit.service_key)) {
          const peekW = etDayWindow(visit.scheduled_date, 60);
          const nearestRows = await db("scheduled_services as ps")
            .leftJoin("services as psv", "ps.service_id", "psv.id")
            .where("ps.customer_id", customerId)
            .where("ps.status", "completed")
            .where("ps.scheduled_date", "<", peekW.anchorStr)
            .where("ps.scheduled_date", ">=", peekW.floorStr)
            .whereIn("psv.service_key", seriesKeys)
            .orderBy("ps.scheduled_date", "desc")
            .select(...walkSelect);
          // A same-day opener (exclusion set up the morning of its first
          // check) sits outside the strict earlier-date window (codex
          // #3243 r26 P2) — include earlier-same-day candidates.
          const sameDayOrigin = await db("scheduled_services as ps")
            .leftJoin("services as psv", "ps.service_id", "psv.id")
            .where("ps.customer_id", customerId)
            .where("ps.status", "completed")
            .where("ps.scheduled_date", peekW.anchorStr)
            .whereIn("psv.service_key", seriesKeys)
            .select(...walkSelect);
          nearestRows.push(...sameDayOrigin.filter((r) => r.id !== visit.id && compareSameDayVisits(r, visit) < 0));
          // The origin is the most recent BASE-key row — generic middle
          // checks ride the followup SKU and must not reset the boundary
          // to the 30-day check floor (codex #3243 r18 P2). Same-date ties
          // break by appointment order (r25 P2) — DB row order must not
          // pick the wrong origin key/window.
          const originRow = nearestRows
            .filter((r) => inPremise(r) && r.service_key && !GENERIC_TRAP_CHECK_KEYS.has(r.service_key))
            .sort((a, b) => {
              const dayA = etDayWindow(a.scheduled_date, 0).anchorStr;
              const dayB = etDayWindow(b.scheduled_date, 0).anchorStr;
              if (dayA !== dayB) return dayB < dayA ? -1 : 1;
              return compareSameDayVisits(b, a) < 0 ? -1 : 1;
            })[0] || null;
          if (originRow) {
            const ni = Number(originRow.follow_up_interval_days) > 0 ? Number(originRow.follow_up_interval_days) : intervalDays;
            originWindowDays = trappingWindowDaysFor(originRow.service_key, ni);
            visitWindowDays = originWindowDays;
          }
        }
        let firstHop = true;
        while (queue.length && collectedRows.size < 300) {
          const c = queue.shift();
          const cKey = c.service_key || visit.service_key;
          const cInterval = Number(c.follow_up_interval_days) > 0 ? Number(c.follow_up_interval_days) : intervalDays;
          // Generic-followup cursors inherit the ORIGIN window too — every
          // middle check of an exclusion program hops with the exclusion
          // boundary, not the check floor.
          const cWindow = firstHop && c.id === visit.id
            ? visitWindowDays
            : (GENERIC_TRAP_CHECK_KEYS.has(cKey) && originWindowDays != null
              ? originWindowDays
              : trappingWindowDaysFor(cKey, cInterval));
          firstHop = false;
          const w = etDayWindow(c.scheduled_date, cWindow);
          const rows = await db("scheduled_services as ps")
            .leftJoin("services as psv", "ps.service_id", "psv.id")
            .where("ps.customer_id", customerId)
            .where("ps.status", "completed")
            .where("ps.scheduled_date", "<", w.anchorStr)
            .where("ps.scheduled_date", ">=", w.floorStr)
            .whereIn("psv.service_key", seriesKeys)
            .select(...walkSelect);
          // Same-day earlier siblings (r5 P2): a same-date setup visit sits
          // outside the strictly-earlier window — order by appointment
          // window / created_at relative to this cursor.
          const sameDay = await db("scheduled_services as ps")
            .leftJoin("services as psv", "ps.service_id", "psv.id")
            .where("ps.customer_id", customerId)
            .where("ps.status", "completed")
            .where("ps.scheduled_date", w.anchorStr)
            .whereIn("psv.service_key", seriesKeys)
            .select(...walkSelect);
          const fresh = [...rows, ...sameDay.filter((r) => compareSameDayVisits(r, c) < 0)]
            .filter((r) => r.id !== visit.id && !collectedRows.has(r.id) && inPremise(r));
          // A declared initial is ITS series' opener (codex #3243 r11 P1):
          // it stays in the exemption set, but nothing EARLIER than it —
          // in this window or via further traversal — belongs to this
          // series; those asks must keep counting toward cap/cooldown.
          const declaredFlags = new Map();
          for (const r of fresh) {
            declaredFlags.set(r.id, await this._isDeclaredInitialTrapVisit({ scheduledServiceId: r.id }));
          }
          for (const r of fresh) {
            // The NEAREST declared initial wins; raising the bound also
            // retro-prunes anything admitted before it was known.
            if (declaredFlags.get(r.id) && (!boundOpener || afterBound(r))) {
              boundOpener = r;
              for (const [id, row] of [...collectedRows]) {
                if (!afterBound(row)) collectedRows.delete(id);
              }
            }
          }
          for (const r of fresh) {
            if (!afterBound(r)) continue;
            collectedRows.set(r.id, r);
            if (!declaredFlags.get(r.id)) {
              queue.push(r);
            }
          }
        }
        // Seeds re-filter against the FINAL bound (codex #3243 r14 P1): the
        // walk can discover an UNLINKED declared opener after the seeds were
        // fixed, and a linked old-program ancestor must not survive the
        // union that pruned its walk-discovered twin. Ancestry ids without
        // row data stay — unknown, not judged.
        sourceIds = [...new Set([
          ...[...seedIds].filter((id) => {
            const row = ancestorById.get(id);
            return !row || row.scheduled_date == null || afterBound(row);
          }),
          ...collectedRows.keys(),
        ])];
      } else if (!sourceIds.length && visit.service_id) {
        // Same anchoring as the plan resolver (codex #3235 r10 P1): the
        // series' earlier visits, relative to THIS visit's date — never a
        // now-relative window that payment-deferred enrollment would skew.
        // Packages stay same-service, 2x-interval.
        const intervalDays = Number(visit.follow_up_interval_days) > 0 ? Number(visit.follow_up_interval_days) : 15;
        const windowDays = Math.min(60, intervalDays * 2);
        const w = etDayWindow(visit.scheduled_date, windowDays);
        const priors = await db("scheduled_services")
          .where({ customer_id: customerId, service_id: visit.service_id, status: "completed" })
          .where("id", "!=", visit.id)
          .where("scheduled_date", "<", w.anchorStr)
          .where("scheduled_date", ">=", w.floorStr)
          .select("id");
        sourceIds = priors.map((r) => r.id);
      }
      if (!sourceIds.length) return [];
      // Two lookups (codex #3235 r8 P1): a first-visit sequence enrolled
      // before its service_records row existed carries only
      // scheduled_service_id — record-mapped matching alone misses it.
      const records = await db("service_records")
        .whereIn("scheduled_service_id", sourceIds)
        .select("id");
      const byRecord = records.length
        ? await db("review_sequences")
            .whereIn("service_record_id", records.map((r) => r.id))
            .select("id")
        : [];
      const byVisit = await db("review_sequences")
        .whereIn("scheduled_service_id", sourceIds)
        .select("id");
      return [...new Set([...byRecord, ...byVisit].map((r) => r.id))];
    } catch (err) {
      // strict = the ENGAGEMENT consumer (codex #3243 r13 P1): a swallowed
      // failure there reads as "not engaged" and sends three more asks to a
      // customer who already responded — propagate so the resolver defers.
      // Non-strict consumers (cap/cooldown exemption) keep the fail-open []
      // — a missing exemption means FEWER sends, never more.
      if (strict) throw err;
      logger.warn(`[review] series-exempt lookup failed (customerId=${customerId}): ${err.message} — no exemption`);
      return [];
    }
  },

  /**
   * Channel-complete "review asks delivered" stats for one customer — counts
   * every review_requests row actually sent on SMS OR email (audit: the old
   * sms_log-only count missed email asks, so a customer could exceed the cap /
   * dodge the cooldown via email). Used by the cap + 30-day cooldown guards.
   */
  async getDeliveredAskStats(customerId, { exemptSequenceIds = [] } = {}) {
    // Cap window (owner policy 2026-07-30): the 3-ask cap is a ROLLING
    // 180-day window, not lifetime — a customer who never engages becomes
    // eligible for a fresh cadence every ~6 months. `lastAt` (the 30-day
    // cooldown input) is still all-time.
    //
    // Exemption scope (codex #3235 r4 P1 + r6 P1): a first-treatment ask is
    // invisible to cap/cooldown ONLY when it belongs to the series whose
    // final visit is enrolling — exemptSequenceIds carries that series'
    // sequence ids (_seriesExemptSequenceIds). A template-key-only filter
    // would also hide OTHER series' first asks and let back-to-back series
    // reach 5 asks in the window. Rows are filtered in JS because the
    // predicate needs the (key, sequence) pair, not a static SQL list.
    const rows = await db("review_requests")
      .where({ customer_id: customerId })
      .whereRaw("(sms_sent_at IS NOT NULL OR sent_at IS NOT NULL)")
      .whereRaw(ASK_TOUCH_SQL)
      .select("template_key", "sequence_id", "sms_sent_at", "sent_at")
      // The LATER channel: a Both row whose email leg was retried on day 29
      // restarts the cooldown from the email, not the text (r13 P2).
      .orderByRaw("GREATEST(sms_sent_at, sent_at) DESC")
      .limit(200);
    const exempt = new Set(exemptSequenceIds);
    const counted = rows.filter((r) => !(
      OUTREACH.CAP_EXEMPT_TEMPLATE_KEYS.includes(r.template_key)
      && r.sequence_id && exempt.has(r.sequence_id)
    ));
    const windowStartMs = Date.now() - ASK_CAP_WINDOW_DAYS * 86400000;
    const times = counted
      .map((r) => Math.max(...[r.sms_sent_at, r.sent_at].filter(Boolean).map((v) => new Date(v).getTime())))
      .filter((t) => Number.isFinite(t));
    return {
      count: times.filter((t) => t >= windowStartMs).length,
      lastAt: times.length ? new Date(Math.max(...times)) : null,
    };
  },

  /** Batched getDeliveredAskStats for the candidate list. */
  async getDeliveredAskStatsBatch(ids = []) {
    if (!ids.length) return {};
    // Same rolling 180-day cap window as getDeliveredAskStats; last_at stays
    // all-time (cooldown input).
    const windowStart = new Date(Date.now() - ASK_CAP_WINDOW_DAYS * 86400000);
    // ASK_TOUCH: the outreach candidate list has no series context, so it
    // counts every delivered ask including first-treatment ones (codex r4).
    const rows = await db("review_requests")
      .whereIn("customer_id", ids)
      .whereRaw("(sms_sent_at IS NOT NULL OR sent_at IS NOT NULL)")
      .whereRaw(ASK_TOUCH_SQL)
      .groupBy("customer_id")
      .select(
        "customer_id",
        db.raw("COUNT(*) FILTER (WHERE GREATEST(sms_sent_at, sent_at) >= ?) AS count", [windowStart]),
        db.raw("MAX(GREATEST(sms_sent_at, sent_at)) AS last_at"),
      );
    const map = {};
    rows.forEach((r) => {
      map[r.customer_id] = { askCount: Number(r.count) || 0, lastAsked: r.last_at };
    });
    return map;
  },

  /** Map of customerId → active sequence summary (for candidate annotation). */
  async getActiveSequencesForCustomers(ids = []) {
    if (!ids.length) return {};
    // Parked series finals (deferred / redeeming, _parkDeferredFinal) are a
    // durable enrollment too (codex #4140 r12 P2): after the opener settles
    // and before the redemption sweep the customer has no active row, and
    // the page must not read that as "no cadence" and offer Start Cadence.
    // An active row wins over a parked one for the same customer.
    const rows = await db("review_sequences").whereIn("customer_id", ids).whereIn("status", ["active", "deferred", "redeeming"]);
    const map = {};
    rows.forEach((r) => {
      const parked = r.status !== "active";
      if (parked && map[r.customer_id] && !map[r.customer_id].parked) return;
      const plan = Array.isArray(r.plan) ? r.plan : JSON.parse(r.plan || "[]");
      const nextFrom = r.next_run_at ? new Date(Math.max(new Date(r.next_run_at).getTime(), Date.now())) : null;
      // An active row overdue by more than 7 days is retired as `stale` by
      // _runSequenceStep at its next pickup, never sent — promising a tick
      // for it would advertise a delivery that cannot occur (codex #4140
      // r24 P2). Same predicate as the runner's guard.
      const staleRetire = !parked && nextFrom != null
        && Date.now() - new Date(r.next_run_at).getTime() > 7 * 86400000;

      map[r.customer_id] = {
        id: r.id,
        parked,
        staleRetire,
        currentStep: r.current_step,
        totalSteps: plan.length,
        nextRunAt: r.next_run_at,
        // The worker tick that will actually pick the row up (null while the
        // runner holds the claim). An overdue row (missed tick, gate re-enabled
        // between ticks) is picked up at the next tick from NOW, not at a tick
        // that has already passed (codex #4140 r8).
        nextSendTickAt: nextFrom && !staleRetire ? (parked ? nextCadenceTickAt(nextFrom) : nextSendTickFor(plan[r.current_step], nextFrom)) : null,
        // An ask step can swap channel at send time (sendOutreachTouch: the
        // intended channel unavailable, the other allowed) — email→SMS then
        // meets the send window, SMS→email escapes it — so the page shows the
        // other channel's tick when it differs (codex #4140 r14, r16 P2).
        ...fallbackTickFor(plan[r.current_step], parked ? null : nextFrom),
        // next_run_at NULL on an active row = the runner holds the send claim
        // right now (or an inline start is in progress). The claim stamps
        // updated_at; one older than the runner's own reconciliation horizon
        // is a stranded claim (process exit mid-send), not a live one — the
        // cron never re-selects a NULL schedule, so say so instead of
        // "Sending now" forever (codex #4140 r1).
        sending: !parked && r.next_run_at == null && !claimIsStale(r),
        stranded: !parked && r.next_run_at == null && claimIsStale(r),
        decision: parseDecision(r.decision),
        customerRequested: parseDecision(r.customer_requested),
      };
    });
    return map;
  },

  /**
  /**
   * Real conversion funnel + velocity for the Review Outreach dashboard
   * (audit O1). `reviewed` / `conversionRate` track sent asks that clicked
   * through to Google (redirected_to_google / live promoter submit);
   * `attributedGoogleReviews` / `attributedConversionRate` track actual linked
   * live Google reviews deduplicated 1:1 to each customer's newest prior sent
   * ask within 30 days.
   */
  async getOutreachAnalytics({ days = 90 } = {}) {
    const {
      loadAttributedGoogleReviews,
      tallyAttributedGoogleReviews,
      formatOutreachAnalytics,
    } = require("./review-outreach-attribution");
    const window = Math.max(1, Math.min(365, Number(days) || 90));
    const since = new Date(Date.now() - window * 86400000);

    // The live /rate/<token> flow (review-gate.js) records score / category /
    // submitted_at — NOT the legacy rating / rated_at / redirected_to_google
    // (those belong to the older review-public.js submitRating path). Count
    // BOTH families so the funnel reflects real conversions on either flow.
    // A bare 8-10 score TAP stores category='promoter' with no submitted_at and
    // no Google redirect (review-gate.js /score). Those drafts must NOT count as
    // rated/promoter/Google-directed — so the live-flow promoter is gated on submitted_at.
    const SENT_SQL = "(sms_sent_at IS NOT NULL OR sent_at IS NOT NULL)";
    const RATED_SQL = "(submitted_at IS NOT NULL OR rated_at IS NOT NULL)";
    const OPENED_SQL = "(opened_at IS NOT NULL OR submitted_at IS NOT NULL OR rated_at IS NOT NULL)";
    const PROMOTER_SQL = "((category = 'promoter' AND submitted_at IS NOT NULL) OR rating >= 7)";
    const REVIEWED_SQL = "(redirected_to_google = true OR (category = 'promoter' AND submitted_at IS NOT NULL))";

    // The funnel measures review ASKS, so exclude no-link private check-ins
    // (same predicate as the cap stats).
    const [funnel] = await db("review_requests")
      .where("created_at", ">=", since)
      .whereRaw(ASK_TOUCH_SQL)
      .select(
        db.raw(`COUNT(*) FILTER (WHERE ${SENT_SQL}) AS sent`),
        db.raw(`COUNT(*) FILTER (WHERE ${OPENED_SQL}) AS opened`),
        db.raw(`COUNT(*) FILTER (WHERE ${RATED_SQL}) AS rated`),
        db.raw(`COUNT(*) FILTER (WHERE ${PROMOTER_SQL}) AS promoters`),
        db.raw(`COUNT(*) FILTER (WHERE ${REVIEWED_SQL}) AS reviewed`),
        db.raw("COUNT(*) FILTER (WHERE channel IN ('email', 'both')) AS email_touches"),
      );

    const breakdown = (col) =>
      db("review_requests")
        .where("created_at", ">=", since)
        .whereRaw(SENT_SQL)
        .whereRaw(ASK_TOUCH_SQL)
        .groupBy(col)
        .select(
          col,
          db.raw("COUNT(*) AS sent"),
          db.raw(`COUNT(*) FILTER (WHERE ${REVIEWED_SQL}) AS reviewed`),
        );

    const byLocation = await breakdown("location_id");
    const byTemplate = await breakdown("template_key");
    const byChannel = await breakdown("channel");

    let googleByLocation = [];
    let velocity = [];
    try {
      googleByLocation = await db("google_reviews")
        .where("reviewer_name", "!=", "_stats")
        .where("review_created_at", ">=", since)
        .groupBy("location_id")
        .select("location_id", db.raw("COUNT(*) AS reviews"), db.raw("ROUND(AVG(star_rating)::numeric, 2) AS avg_rating"));
      velocity = await db("google_reviews")
        .where("reviewer_name", "!=", "_stats")
        .where("review_created_at", ">=", since)
        .select(db.raw("date_trunc('week', review_created_at) AS week"), db.raw("COUNT(*) AS reviews"))
        .groupByRaw("date_trunc('week', review_created_at)")
        .orderByRaw("date_trunc('week', review_created_at) ASC");
    } catch {
      /* google_reviews may not exist */
    }

    const attributedRows = await loadAttributedGoogleReviews(db, since, {
      sentSql: SENT_SQL,
      askTouchSql: ASK_TOUCH_SQL,
    });
    const attributed = tallyAttributedGoogleReviews(attributedRows);
    const activeSequences = Number(
      (await db("review_sequences").where("status", "active").count("* as c").first().catch(() => ({ c: 0 })))?.c,
    ) || 0;

    return formatOutreachAnalytics({
      window, funnel, byLocation, byTemplate, byChannel, googleByLocation, velocity, attributed, activeSequences,
    });
  },

  /** Server-backed activity feed (audit O3 — replaces the localStorage log). */
  async getOutreachActivity({ limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = await db("review_requests as rr")
      .leftJoin("customers as c", "c.id", "rr.customer_id")
      .whereRaw("COALESCE(rr.sms_sent_at, rr.sent_at, rr.submitted_at, rr.rated_at, rr.opened_at) IS NOT NULL")
      .select(
        "rr.id",
        "rr.status",
        "rr.channel",
        "rr.template_key",
        "rr.location_id",
        "rr.sms_sent_at",
        "rr.sent_at",
        "rr.opened_at",
        "rr.submitted_at",
        "rr.rated_at",
        "rr.rating",
        "rr.score",
        "rr.category",
        "rr.redirected_to_google",
        "rr.sequence_id",
        "rr.triggered_by",
        "c.first_name",
        "c.last_name",
      )
      .orderByRaw("COALESCE(rr.submitted_at, rr.rated_at, rr.opened_at, rr.sms_sent_at, rr.sent_at, rr.created_at) DESC")
      .limit(lim);

    return rows.map((r) => {
      const name = `${r.first_name || ""} ${r.last_name || ""}`.trim() || "Customer";
      // Score (live /rate flow) and rating (legacy) both express NPS; promoters
      // (score 8-10 / category 'promoter' / rating ≥7) are the ones directed to
      // Google.
      const nps = r.score ?? r.rating ?? null;
      const isRated = r.submitted_at != null || r.rated_at != null;
      // Same submitted-gate as the funnel: a score-tap draft isn't a promoter.
      const isPromoter =
        r.redirected_to_google === true ||
        (r.category === "promoter" && r.submitted_at != null) ||
        (r.rating != null && r.rating >= 7);
      let type = "sent";
      let msg;
      if (isPromoter) {
        type = "reviewed";
        msg = `${name} was sent to Google (promoter)`;
      } else if (isRated) {
        type = "rated";
        msg = `${name} rated ${nps ?? "?"}/10`;
      } else {
        const via = r.sequence_id ? "cadence" : r.triggered_by === "auto" ? "auto" : "manual";
        msg = `Review request sent to ${name} (${r.channel || "sms"}, ${via})`;
      }
      return {
        id: r.id,
        type,
        channel: r.channel || "sms",
        locationId: r.location_id,
        message: msg,
        at: r.submitted_at || r.rated_at || r.opened_at || r.sms_sent_at || r.sent_at,
      };
    });
  },

  // ── Stats ──
  async getStats() {
    const [totals] = await db("review_requests").select(
      db.raw("COUNT(*) as total"),
      db.raw("COUNT(*) FILTER (WHERE rated_at IS NOT NULL) as rated"),
      db.raw(
        "COUNT(*) FILTER (WHERE redirected_to_google = true) as sent_to_google",
      ),
      db.raw(
        "COUNT(*) FILTER (WHERE rating >= 7 AND rated_at IS NOT NULL) as promoters",
      ),
      db.raw(
        "COUNT(*) FILTER (WHERE rating <= 4 AND rated_at IS NOT NULL) as detractors",
      ),
      db.raw("COUNT(*) FILTER (WHERE sms_sent_at IS NOT NULL) as sms_sent"),
      db.raw(
        "ROUND(AVG(rating) FILTER (WHERE rated_at IS NOT NULL), 1) as avg_rating",
      ),
      db.raw("COUNT(*) FILTER (WHERE triggered_by = 'tech') as tech_triggered"),
      db.raw("COUNT(*) FILTER (WHERE triggered_by = 'auto') as auto_triggered"),
    );

    const smsSent = parseInt(totals.sms_sent) || 1;
    const rated = parseInt(totals.rated);
    const sentToGoogle = parseInt(totals.sent_to_google);

    return {
      total: parseInt(totals.total),
      smsSent,
      rated,
      sentToGoogle,
      promoters: parseInt(totals.promoters),
      detractors: parseInt(totals.detractors),
      avgRating: parseFloat(totals.avg_rating) || 0,
      rateRate: Math.round((rated / smsSent) * 100), // % who submitted a rating
      reviewRate: Math.round((sentToGoogle / smsSent) * 100), // % sent to Google
      techTriggered: parseInt(totals.tech_triggered),
      autoTriggered: parseInt(totals.auto_triggered),
    };
  },
};

// "Never asked" (the first review ask, owner 2026-10-26): the customer has no
// review_requests row that was texted (sms_sent_at) or emailed (sent_at), and is not
// marked customers.has_left_google_review. The ONE reader: the completion panel's
// "First review ask" flag and the completion's saved review choice both call it.
// A missing customer, a marked-reviewed customer or a read failure is NOT never-asked
// (false): the lock only ever adds an ask for a customer we can prove was never asked.
// `database`: a caller inside a transaction (the visit-closeout packet's records phase) passes its
// trx, so the read never takes a second pool connection; savepointRead keeps a failed read from
// aborting that transaction.
// Hard suppression (DNC / wrong-number) on a phone. messaging_suppression.phone is E.164 (written by
// the Twilio path), so normalize before matching or a formatted "(941)…" number misses the DNC row.
async function phoneIsSuppressed(phone) {
  if (!phone) return false;
  try {
    const e164 = toE164(phone) || phone;
    return !!(await db("messaging_suppression").where({ phone: e164, active: true }).first());
  } catch {
    return false; // table may not exist → treat as not suppressed
  }
}

// The one linked-review predicate: ANY google_reviews row linked to the customer.
async function customerHasLinkedGoogleReview(customerId, database = db) {
  return Boolean(await database("google_reviews").where({ customer_id: customerId }).first("id"));
}

async function customerNeverAskedForReview(customerId, database = db) {
  if (!customerId) return false;
  try {
    return await require("../utils/savepoint-read").savepointRead(database, async (conn) => {
      const customer = await conn("customers").where({ id: customerId }).first("id", "has_left_google_review");
      if (!customer || customer.has_left_google_review) return false;
      const asked = await conn("review_requests")
        .where({ customer_id: customerId })
        .where((q) => q.whereNotNull("sms_sent_at").orWhereNotNull("sent_at"))
        .first("id");
      return !asked;
    });
  } catch (err) {
    logger.warn(`[review-request] never-asked read failed for ${customerId}: ${err.message}`);
    return false;
  }
}

// The visit a first ask would follow, or null when the lock never
// applies to it. A re-service keeps today's choice whether it carries is_callback or only the
// re-service key or name (services/re-service.js isReService; 5 of 49 re-service visits from
// June to October 2026 had is_callback false). A read failure is null too: today's behavior.
async function firstAskLockVisit(serviceId, database = db) {
  if (!serviceId) return null;
  try {
    const visit = await require("../utils/savepoint-read").savepointRead(database, (conn) => conn("scheduled_services as s")
      .leftJoin("services as sv", "s.service_id", "sv.id")
      .where("s.id", serviceId)
      .first("s.customer_id", "s.is_callback", "s.service_type", "sv.service_key"));
    if (!visit || visit.is_callback === true) return null;
    if (require("./re-service").isReService({ serviceKey: visit.service_key, serviceType: visit.service_type })) return null;
    return visit;
  } catch (err) {
    logger.warn(`[review-request] first-ask visit read failed for ${serviceId}: ${err.message}`);
    return null;
  }
}

// The first review ask, the rule for a saved review choice: for a
// never-asked customer, "no ask" is honored ONLY with one of the off reasons below; any other
// "no ask" stays an ask. Returns null when the lock does not apply (the customer
// was asked before, is marked reviewed or cannot be read): the caller's choice stands as it was.
// Otherwise { requestReview, forcedOn, optOutReason }. The one place the rule lives: the
// completion calls it, and the visit-closeout packet reads the marker it leaves on the record.
// PUT /admin/schedule/:id/status keeps the posted choice: no UI completes through it, and it
// carries no reason and saves no review decision.
const FIRST_ASK_OPT_OUT_REASON = "complaint_on_site";
// GATE_REVIEW_ALREADY_REVIEWED (owner 2026-11-04): the second off reason. The completion that saves it
// also marks the customer as reviewed, so no later visit asks again.
const ALREADY_LEFT_REVIEW_REASON = "already_left_review";
// The off reasons the lock honors now, in the order the completion panel offers them.
function firstAskOptOutReasons() {
  return require("../config/feature-gates").reviewAlreadyReviewedLive()
    ? [FIRST_ASK_OPT_OUT_REASON, ALREADY_LEFT_REVIEW_REASON]
    : [FIRST_ASK_OPT_OUT_REASON];
}
async function firstAskLockChoice({ customerId, requestReview, optOutReason }, database = db) {
  if (!(await customerNeverAskedForReview(customerId, database))) return null;
  if (requestReview !== false) return { requestReview: true, forcedOn: false, optOutReason: null };
  const reasoned = firstAskOptOutReasons().includes(optOutReason);
  return { requestReview: !reasoned, forcedOn: !reasoned, optOutReason: reasoned ? optOutReason : null };
}

// GATE_REVIEW_ALREADY_REVIEWED: the completion panel's "Already left a Google review" box. The visit's
// customer is marked customers.has_left_google_review (the mark every review ask skips on, "already_reviewed"):
// { reviewedOn } with the Eastern date of the newest linked live Google review, else the day the mark was set
// (null when neither is known). null when the customer is not marked, the visit is unknown or a read fails:
// the panel then shows today's box.
async function alreadyReviewedForVisit(serviceId, database = db) {
  if (!serviceId) return null;
  try {
    return await require("../utils/savepoint-read").savepointRead(database, async (conn) => {
      const customer = await conn("scheduled_services as s")
        .join("customers as c", "c.id", "s.customer_id")
        .where("s.id", serviceId)
        .first("c.id", "c.has_left_google_review", "c.review_marked_at");
      if (!customer || customer.has_left_google_review !== true) return null;
      const review = await conn("google_reviews")
        .where({ customer_id: customer.id })
        .whereNull("missing_since")
        .whereNotNull("review_created_at")
        .orderBy("review_created_at", "desc")
        .first("review_created_at");
      const at = review?.review_created_at || customer.review_marked_at || null;
      return { reviewedOn: at ? etDateString(new Date(at)) : null };
    });
  } catch (err) {
    logger.warn(`[review-request] already-reviewed read failed for ${serviceId}: ${err.message}`);
    return null;
  }
}

ReviewService.__private = {
  lastDeliveredAskAt,
  retryAtForDeferredSend,
  isExplicitlyUncertainOutcome,
  calculateReviewSendPlan,
  nextCadenceTickAt,
  REVIEW_EVERY_5_TICK_MINUTES,
  reviewCadenceTickMinutes,
  reportTextAnchorFromNotes,
  LEGACY_REVIEW_TICK_MINUTES,
  sequenceDecision,
  nextTouchRunAt,
  clampDelayedReviewSendET,
  eveningCutoffRetryAt,
  resolvePostServiceFirstTouch,
  shiftToWeekdayMorning,
  buildReviewUrl,
  persistedReviewRetryAt,
};

// The tokenized review destination in its long form, honoring
// GATE_REVIEW_DIRECT_LINK (/go vs the rate page). Route handlers that hand a
// review link back to a caller (tech-trigger) must use this — never build a
// raw /rate/<token> URL, which bypasses the gate and the click stamp.
ReviewService.unshortenedReviewUrl = unshortenedReviewUrl;
ReviewService.REVIEW_TOKEN_RE = REVIEW_TOKEN_RE;
ReviewService.LEGACY_REVIEW_DELAY_MINUTES = LEGACY_REVIEW_DELAY_MINUTES;
ReviewService.REVIEW_AFTER_REPORT_DELAY_MINUTES = REVIEW_AFTER_REPORT_DELAY_MINUTES;
ReviewService.supersedeQueuedAsks = supersedeQueuedAsks;
ReviewService.customerNeverAskedForReview = customerNeverAskedForReview;
ReviewService.customerHasLinkedGoogleReview = customerHasLinkedGoogleReview;
ReviewService.firstAskLockVisit = firstAskLockVisit;
ReviewService.firstAskLockChoice = firstAskLockChoice;
ReviewService.FIRST_ASK_OPT_OUT_REASON = FIRST_ASK_OPT_OUT_REASON;
ReviewService.ALREADY_LEFT_REVIEW_REASON = ALREADY_LEFT_REVIEW_REASON;
ReviewService.firstAskOptOutReasons = firstAskOptOutReasons;
ReviewService.alreadyReviewedForVisit = alreadyReviewedForVisit;
ReviewService.reserveSendableReviewSms = reserveSendableReviewSms;
ReviewService.resultsVisitSkip = resultsVisitSkip;

// The review page reads the same delivered-ask evidence the sender trusts.
ReviewService.reviewAskDeliveryEvidenceFor = reviewAskDeliveryEvidenceFor;
// Shared with rodent-trap-visits.js: the booking notice lists one premise's
// trapping visits with the same premise rules.
ReviewService.trappingPremiseMatcher = trappingPremiseMatcher;

module.exports = ReviewService;
