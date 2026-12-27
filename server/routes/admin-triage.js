/**
 * Triage Inbox — review queue for calls the AI pipeline flagged for a human.
 *
 * triage_items rows are written by the call-recording-processor when
 * CALL_EXTRACTION_V2_DRIVES_ROUTING is enabled and a call can't be safely
 * auto-routed (out-of-area, ambiguous scheduling, missing address, low
 * confidence, etc.). This route lets Virginia list + resolve/dismiss them.
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { lockTriageCall } = require('../utils/triage-locks');
const { addressNoticeAnswer, mismatchedCallIds, ADDRESS_CONFIRMATION_REASONS } = require('../services/address-ask-notice');
const { confirmSelectedAddress } = require('../services/address-ask-confirm');
const { pickAddress, previewAddressChange } = require('../services/address-pick');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, requireAdmin);

// Cards whose payload.customer_ids lists the customers to open: the list resolves each to its live merge
// survivor (owed_customer_open_ids).
const OWED_CUSTOMER_LIST_REASONS = ['missing_first_name', 'family_account_candidates', 'name_spelling_differs', 'new_number_booking'];
// Cards only an admin sees and settles: property-role proposals embed the customer's other property
// addresses, and a family-account suggestion lists customers and the caller's number for the office to
// link. Hidden from the tech list and counts, and refused on every shared transition.
// Cards whose transitions must carry the version (expected_updated_at) the operator saw: a reprocess
// refreshes them in place (codex r22 / r27 / r30 P1, the owed-first-name list, the family suggestion; the
// phone-yes sweep rewrites its card's yes).
const VERSION_BOUND_REASONS = [
  'property_role_confirm', 'reschedule_link_promise', 'on_file_house_number_conflict', 'attached_booking_followup_unbooked',
  'auto_booking_skipped_after_approval', 'missing_first_name', 'text_number_differs', 'family_account_candidates', 'name_spelling_differs',
  'call_prepay_choice', 'call_phone_yes', 'new_number_booking',
];
// call_prepay_choice (GATE_CALL_PREPAY_CHOICE): the card carries the customer's estimate amount, and its one tap leads to an invoice: admin only.
// call_phone_yes (GATE_CALL_PHONE_YES_ACCEPT): the card asks the office to accept an estimate (a billing decision): admin only.
const ADMIN_ONLY_REASONS = ['property_role_confirm', 'family_account_candidates', 'name_spelling_differs', 'call_prepay_choice', 'call_phone_yes', 'unresolved_billing_party', 'new_number_booking'];
// Cards settled by their own Resolve / Dismiss / Apply, never by a call verdict: /verdict answers 400 with
// the instruction for the card instead (a verdict would close it, and the call's other cards, without doing
// what the card asks).
const NOT_A_VERDICT_MESSAGES = {
  email_bounce_reverify: 'This card is a bounced-email follow-up, not a call verdict — use Resolve instead.',
  property_role_confirm: 'This card is a pending property-role confirmation, not a call verdict — use Apply or Dismiss instead.',
  reschedule_link_promise: 'This card is a parked reschedule-link promise, not a call verdict — use Resolve or Dismiss instead.',
  attached_booking_followup_unbooked: 'This card is an owed follow-up visit, not a call verdict — book the follow-up and use Resolve instead.',
  missing_first_name: 'This card is an owed first-name capture, not a call verdict — enter the first name on the customer record, then use Resolve or Dismiss.',
  family_account_candidates: 'This card suggests accounts for a family caller, not a call verdict — confirm the account, link the call, then use Resolve or Dismiss.',
  text_number_differs: 'This card is a no-text line to fix on the customer, not a call verdict — update the phones, then use Resolve (or Line can get texts).',
  name_spelling_differs: 'This card is a name-spelling check, not a call verdict — fix the name on the record if the spelling is theirs, then use Resolve or Dismiss.',
  call_prepay_choice: 'This card offers to accept the customer\u2019s estimate as annual prepay, not a call verdict — use Accept as annual prepay, or Resolve or Dismiss.',
  call_phone_yes: 'This card asks the office to accept the customer\u2019s estimate, not a call verdict — use Accept as pay per application, or accept it from the estimate, then use Resolve or Dismiss.',
  new_number_booking: 'This card asks whether a new number belongs to this customer, not a call verdict — use Confirm number or Remove number.',
  unresolved_billing_party: 'This card holds billing for an unresolved third-party payer, not a call verdict — verify billing on the schedule, then use Resolve or Dismiss.',
};

// A card that carries a staged visit change (Communications -> Promises) is settled there: applied, confirmed
// or dismissed. A call verdict or a sibling's verdict must never close it, or the customer's request is lost.
function stagedVisitChange(payload) {
  if (payload?.reschedule_proposal) return 'reschedule proposal';
  return payload?.cancel_proposal ? 'cancellation request' : null;
}

const OPEN_STATES = ['open', 'in_progress'];
const ALL_STATES = ['open', 'in_progress', 'resolved', 'dismissed'];
// Decision-support feedback (Phase 1). Captured from the triage inbox and the
// auto-routed review list; nothing here changes routing automatically.
const VERDICTS = ['accept', 'deny'];
const WRONG_FIELDS = ['name', 'address', 'service', 'scheduling', 'consent', 'spam_status', 'routing'];
// The skipped_reason values a house-number conflict's settlement / hold
// stamps on its recovery task — the subtype whose Accept must not overwrite
// the call's calibration row.
const CONFLICT_RECOVERY_REASONS = new Set([
  'address_confirmed_on_file_after_house_number_dispute', 'house_number_dispute_denied_appointment_unbooked',
  'address_correction_needed_on_retained_visit', 'retained_visit_review_after_denial', 'house_number_dispute_card_unfiled',
]);
// History-spanning review queue: rows from BOTH decision versions must stay
// visible (pre-bump v2-1.0.0 rows + current v2-1.1.0 rows).
const { withLockedRouteDecisions, leftJoinRouteFeedback, resolveDisplayedRouteDecision, STALE_ROUTE_DECISION, ROUTE_DECISION_XMIN_TEXT, isListedRouteDecision, routeDecisionsListedScope } = require('../services/call-routing-gates');

// A deny rejects the call's UNIT evidence only when it is a whole-call deny
// (no wrong_fields) or names the address — a field-scoped deny (service,
// scheduling, name …) leaves the customer's accepted unit standing, or a
// later service-correction reprocess drafts the whole building (codex r15
// P1 on #3804).
function denyRejectsUnitEvidence(wrongFields) {
  return wrongFields.length === 0 || wrongFields.includes('address');
}

function sanitizeWrongFields(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter((f) => WRONG_FIELDS.includes(f)))];
}

// Codex round-4 P2 (PR #4807): the ONE place that lifts a
// callback_number_needed hold — shared by the single-card /resolve
// transition (transitionCore) and the bulk call-verdict route below, so the
// two writers can never drift on the update itself the way the two
// customer-facing clearance writers (admin-triage's own resolve path and
// customer-contact-fanout.js's phone-edit fanout) once drifted on their
// status filter (round-3 P2, same PR). CLEARABLE (NONTERMINAL + terminal-
// but-clearable statuses — round-5 P2), not just pending/confirmed: a
// visit already en_route/on_site is still live, and a rescheduled row can
// still be a GROUPED SIBLING of the visit the customer was rebooked onto
// (see scheduled-service-statuses.js's own doc comment on
// CLEARABLE_SCHEDULED_SERVICE_STATUSES).
//
// Codex round 6 (PR #4807, structural): the SMS hold itself is now keyed on
// the disclaimed NUMBER (disclaimed_number_holds — every SMS `to` is
// checked in sendCustomerMessage), so no send decision reads
// scheduled_services.callback_number_hold_at any more; the per-visit
// update below survives only for call_sms_cleared_at, the call-level
// clearance the pre-visit card-request sweep and outbound-review-confirm
// read (that is also why round-6 P2's "retained terminal member strands
// its siblings" can no longer happen — the group pre-check resolves the
// customer's number, not any member's hold column).
//
// The NUMBER hold (codex round 7 P1, PR #4807): the two card closures mean
// different things about the disclaimed number, and only one of them says
// anything about that number being safe to text:
//
//   CALLBACK_CARD_VERDICT.VERIFIED_SAME_NUMBER — the single-card /resolve:
//     the office's explicit word that the number the caller disclaimed is
//     actually fine to text. That is the ONE clearance of the number-keyed
//     row (clear_reason 'verified_same_number').
//   CALLBACK_CARD_VERDICT.REPLACEMENT_NUMBER — the bulk /verdict, whose
//     prerequisite (CALLBACK_NUMBER_UNVERIFIED pre-check) is that
//     customers.phone has MOVED OFF the disclaimed number. That verifies
//     the replacement, not the old destination: the card closes and the
//     visits' call-level clearance lands, but the number-keyed row for the
//     OLD number stays ACTIVE — the send predicate checks it globally, so
//     clearing it would immediately let every duplicate customer, lead, or
//     queued message addressed to that shared/office line text it again.
//
// A customer phone edit on its own clears nothing either
// (customer-contact-fanout.js leaves the disclaimed number held; the
// replacement simply has no hold row).
const CALLBACK_CARD_VERDICT = Object.freeze({
  VERIFIED_SAME_NUMBER: 'verified_same_number',
  REPLACEMENT_NUMBER: 'replacement_number',
});
// A hold armed because the call's VALID extraction said the line cannot get texts (ani_cannot_text) is
// marked payload.no_text_hold on both of its cards (call-routing-gates payload stamp). Exactly ONE thing
// clears that hold: the explicit "Line can get texts" action on the text_number_differs card. Closing
// callback_number_needed never does, in either close order, whatever the other card's state.
function parsePayload(payload) {
  if (typeof payload !== 'string') return payload || null;
  try { return JSON.parse(payload); } catch { return null; }
}
function cardCarriesNoTextHold(item) {
  return parsePayload(item?.payload)?.no_text_hold === true;
}

// A callback_number_needed card still OPEN on the call that stands for "that is not my number": filed
// without the no-text mark, or marked ownership_disclaimed because the caller BOTH disclaimed the number
// and said the line cannot get texts (codex #6112 r8 P1). "Line can get texts" proves only that the line
// takes SMS, never who owns it, so only that card's own Resolve verifies the number.
async function disclaimedCardOpen(trx, callLogId) {
  const { OWNERSHIP_DISCLAIMER_CARD_SQL } = require('../services/disclaimed-number-holds');
  // Open, in progress OR dismissed: Dismiss means no number was verified, so a dismissed ownership
  // card still blocks "Line can get texts" (codex #6112 r12; same rule as the cross-call release).
  const open = await trx('triage_items')
    .where({ call_log_id: callLogId, reason_code: 'callback_number_needed' })
    .whereIn('status', [...OPEN_STATES, 'dismissed'])
    .whereRaw(OWNERSHIP_DISCLAIMER_CARD_SQL)
    .first('id');
  return !!open;
}

// A release of some lines of a call (phoneKeys) must not stamp the call-wide clearance on a visit whose
// recipient phone is a line this call STILL holds: the visit evidence helper
// (disclaimedNumberHoldEvidenceForVisit) reads "stamped and not cleared + an active hold on the customer's
// phone" as held, and a cleared stamp would make a still-held line look released (#6292 r3 P1). So the
// clearance is per visit, by the customer's phone: visits on a released line (or on no held line) clear; visits
// on a line the call still actively holds keep a null clearance until that line is released too.
async function visitsOnStillHeldLines(trx, callLogId, phoneKeys, liveHeldVisits) {
  const Holds = require('../services/disclaimed-number-holds');
  const rows = await Holds.callLineRows(trx, callLogId);
  const stillHeld = new Set(rows.filter((r) => r.active && !phoneKeys.includes(r.key)).map((r) => r.key));
  if (!stillHeld.size) return [];
  const visits = await liveHeldVisits().select('id', 'customer_id');
  const customerIds = [...new Set(visits.map((v) => v.customer_id).filter(Boolean))];
  if (!customerIds.length) return [];
  const phones = new Map((await trx('customers').whereIn('id', customerIds).select('id', 'phone')).map((c) => [c.id, Holds.holdPhoneKey(c.phone)]));
  return visits.filter((v) => stillHeld.has(phones.get(v.customer_id))).map((v) => v.id);
}

async function clearCallbackNumberHold(trx, callLogId, { clearedBy = null, numberVerdict: requestedVerdict, noTextHold = false, phoneKeys = null } = {}) {
  if (!Object.values(CALLBACK_CARD_VERDICT).includes(requestedVerdict)) {
    // Explicit by construction: a new caller must say which meaning it is.
    throw new Error(`clearCallbackNumberHold: unknown numberVerdict ${requestedVerdict}`);
  }
  // A no-text card's close is never a verified-same-number verdict: visits clear, the number stays held.
  const numberVerdict = noTextHold ? CALLBACK_CARD_VERDICT.REPLACEMENT_NUMBER : requestedVerdict;
  const { CLEARABLE_SCHEDULED_SERVICE_STATUSES } = require('../services/scheduled-service-statuses');
  const liveHeldVisits = () => trx('scheduled_services')
    .where({ source_call_log_id: callLogId })
    .whereIn('status', CLEARABLE_SCHEDULED_SERVICE_STATUSES)
    .whereNotNull('callback_number_hold_at');
  const keepIds = phoneKeys ? await visitsOnStillHeldLines(trx, callLogId, phoneKeys, liveHeldVisits) : [];
  const visits = await liveHeldVisits()
    .modify((q) => { if (keepIds.length) q.whereNotIn('id', keepIds); })
    .update({
      // call_sms_cleared_at >= callback_number_hold_at by construction
      // (GREATEST) so the call-level clearance post-dates the hold stamp.
      call_sms_cleared_at: trx.raw('GREATEST(callback_number_hold_at, now())'),
      updated_at: new Date(),
    });
  const numbers = numberVerdict === CALLBACK_CARD_VERDICT.VERIFIED_SAME_NUMBER
    ? await require('../services/disclaimed-number-holds').clearDisclaimedNumberHoldsForCall({
      callLogId, clearedBy, reason: CALLBACK_CARD_VERDICT.VERIFIED_SAME_NUMBER, phoneKeys, conn: trx,
    })
    : 0;
  return { visits, numbers, numberVerdict };
}

// What the route tells the operator about the disclaimed number after the
// card closes — the two meanings above, spelled out.
function callbackNumberReply(numberVerdict, numbersCleared) {
  if (numberVerdict === CALLBACK_CARD_VERDICT.VERIFIED_SAME_NUMBER) {
    return {
      verdict: numberVerdict,
      disclaimed_number_hold: 'cleared',
      number_holds_cleared: numbersCleared || 0,
      message: 'Number verified — texts to the number the caller disclaimed are allowed again.',
    };
  }
  return {
    verdict: numberVerdict,
    disclaimed_number_hold: 'kept',
    number_holds_cleared: 0,
    message: 'Card closed. The number stays blocked for texts: only a replacement number was verified, or another open card on this call still says the line cannot get texts.',
  };
}

// text_number_differs card (owner ruling 2026-10-08): the caller's line cannot get texts.
//   RESOLVE = "the phones are updated": nothing proved the line can get texts, so the number-keyed hold
//     STAYS; only the visits' call-level clearance lifts (the replacement-number meaning).
//   DISMISS just closes the card: nothing changes, the hold stays.
//   RESOLVE with lineCanGetTexts ("Line can get texts", its own button and confirm) closes the card and
//     releases the hold, unless a plain disclaimed callback_number_needed card is open (its own Resolve).
// LOCK ORDER (every line release, this path and releaseClosedNoTextHold): per-call lockTriageCall (taken by
// the caller) -> phone-wide pg_advisory_xact_lock(hashtext('no_text_line:' || E.164)), one per line being
// released, sorted -> hold rows -> visit rows.
// WHICH LINES: a call can hold several lines. The held-lines panel names one (`line_e164`): only that line
// is released, on this call and on every other call that holds it; a line this call does not actively hold
// is a 409 (NO_TEXT_LINE_NOT_HELD) and nothing changes. The inbox card names none: it releases EVERY line
// the call ACTIVELY holds (each under its own phone lock), never "the newest" by guess and never a line the
// call already released; with none active the card still resolves and no line is touched (lines_released: []).
function lineNotHeldError() {
  const err = new Error('That line is no longer held by this call. Reload the held lines and review the latest.');
  err.statusCode = 409;
  err.code = 'NO_TEXT_LINE_NOT_HELD';
  return err;
}

// True when this call once held `key` (a hold row, or a card binding for it) and holds it no longer.
async function lineReleasedMeanwhile(trx, callLogId, key) {
  const Holds = require('../services/disclaimed-number-holds');
  const entry = (await Holds.callLineRows(trx, callLogId)).find((row) => row.key === key);
  if (entry) return !entry.active;
  const bound = await trx.raw(
    `SELECT 1 FROM triage_items t, jsonb_array_elements(COALESCE(t.payload->'hold_bindings', '[]'::jsonb)) b
      WHERE t.call_log_id = ? AND t.reason_code = 'text_number_differs' AND b->>'line_e164' = ? LIMIT 1`,
    [callLogId, key],
  );
  return (bound?.rows || []).length > 0;
}

// The named line is already released: no lock, no propagation; the card still resolves.
function alreadyReleasedResult(key) {
  return {
    cleared: { visits: 0, numbers: 0, numberVerdict: CALLBACK_CARD_VERDICT.VERIFIED_SAME_NUMBER },
    lines: [], blocked: [], alreadyReleased: [key],
  };
}

// The office verified the LINE, not one call: a shared office or relay number holds one row per call that
// said it cannot get texts, and the send boundary blocks on any of them. Lift every no-text hold on each
// released line (never a plain disclaimed-number hold: its own card releases it) and the visit-level holds
// of the calls that placed them, touching only that line on those calls (codex #6112 r7 P2).
async function releaseNoTextLines(trx, callLogId, assignedTo, lineE164) {
  const Holds = require('../services/disclaimed-number-holds');
  const VERIFIED = CALLBACK_CARD_VERDICT.VERIFIED_SAME_NUMBER;
  // Only lines the call STILL actively holds AS A NO-TEXT HOLD (a text card is bound to that arming): a line
  // this call already released (say from the panel) may have been re-held by another call since, and an
  // ownership-only hold of the same call is not this card's to clear.
  const bound = new Set((await Holds.boundCardsForActiveHolds(trx, callLogId)).map((pair) => pair.phone_e164));
  let lines = [...bound];
  if (lineE164 != null) {
    const key = Holds.holdPhoneKey(lineE164);
    if (!key) throw lineNotHeldError();
    if (!bound.has(key)) {
      // A line this call held and that is no longer active was released meanwhile (say by another call's release of
      // the shared line, which commits while this transition waits): the named release is already done, so the
      // card resolves normally. A line the call never held, or an ownership-only hold it still has, is a 409.
      if (await lineReleasedMeanwhile(trx, callLogId, key)) return alreadyReleasedResult(key);
      throw lineNotHeldError();
    }
    lines = [key];
  }
  // Lock order step 2: no hold row is read-for-update or written before the phone locks, so two releases
  // of one shared line serialize on the phone lock instead of crossing row locks (A->B / B->A, #6112 r15).
  await Holds.lockNoTextLines(trx, lines);
  // The LINE is checked, not only this call: another call that holds the same line with a "not my number"
  // card still open keeps its row, so the line would stay blocked. Such a line is not released at all (the
  // reply says so); the card the office clicked still resolves.
  const blocked = await Holds.linesBlockedByOwnershipCard(trx, lines);
  const releasable = lines.filter((key) => !blocked.has(key));
  const cleared = await clearCallbackNumberHold(trx, callLogId, {
    clearedBy: assignedTo, numberVerdict: VERIFIED, phoneKeys: releasable,
  });
  for (const key of releasable) {
    const otherCalls = await Holds.clearNoTextHoldsForPhone({ phoneE164: key, exceptCallLogId: callLogId, clearedBy: assignedTo, reason: VERIFIED, conn: trx });
    for (const otherCallLogId of otherCalls) {
      await clearCallbackNumberHold(trx, otherCallLogId, { clearedBy: assignedTo, numberVerdict: VERIFIED, phoneKeys: [key] });
    }
    cleared.numbers = (cleared.numbers || 0) + otherCalls.length;
  }
  return { cleared, lines: releasable, blocked: lines.filter((key) => blocked.has(key)) };
}

// Returns the reply for the route, or `prior` when nothing ran.
async function releaseNoTextHold(trx, item, nextStatus, assignedTo, prior, lineCanGetTexts, lineE164 = null) {
  if (item.reason_code !== 'text_number_differs' || !item.call_log_id || nextStatus !== 'resolved') return prior;
  const ownershipCardOpen = lineCanGetTexts === true && await disclaimedCardOpen(trx, item.call_log_id);
  const release = lineCanGetTexts === true && !ownershipCardOpen;
  let cleared;
  let lines = null;
  let blockedLines = [];
  let alreadyReleased = null;
  if (release) {
    ({ cleared, lines, blocked: blockedLines, alreadyReleased } = await releaseNoTextLines(trx, item.call_log_id, assignedTo, lineE164));
  } else {
    cleared = await clearCallbackNumberHold(trx, item.call_log_id, { clearedBy: assignedTo, numberVerdict: CALLBACK_CARD_VERDICT.REPLACEMENT_NUMBER });
  }
  const reply = callbackNumberReply(cleared.numberVerdict, cleared.numbers);
  if (lines) reply.lines_released = lines;
  if (alreadyReleased) {
    reply.release = 'ok';
    reply.already_released = alreadyReleased;
  }
  if (blockedLines.length) {
    // Another call on the same line has an open "not my number" card: that call's hold stays, so the line
    // stays blocked. Never report "texts will resume" over it.
    reply.release = 'deferred';
    reply.lines_blocked = blockedLines;
    if (!lines.length) reply.disclaimed_number_hold = 'kept';
    reply.message = 'Card closed, but the line stays blocked for texts: another call on this line has an open "not my number" card. Resolve that card first, then use Line can get texts again.';
  }
  if (ownershipCardOpen) {
    // The office asked for the release and did not get it: say exactly why, so the inbox never
    // reports "texts will resume" over a line that is still held (codex #6112 r10 P2).
    reply.release = 'deferred';
    reply.message = 'Card closed, but the line stays blocked for texts: this call also has an open "not my number" card. Resolve that card first, then use Line can get texts on this card again.';
  }
  return reply;
}

// True when `item` is not the current release surface for what it would release: for the named line, a newer
// card is bound to that line's active hold; with no line named (the inbox card), the card is bound to no active
// hold while others are, or a newer card is bound to a line this card is bound to. A line the call does not
// actively hold is not judged here (releaseNoTextLines answers NO_TEXT_LINE_NOT_HELD).
async function cardSupersededForRelease(trx, item, lineE164) {
  const Holds = require('../services/disclaimed-number-holds');
  const pairs = await Holds.boundCardsForActiveHolds(trx, item.call_log_id);
  const newest = new Map();
  for (const pair of pairs) if (!newest.has(pair.phone_e164)) newest.set(pair.phone_e164, String(pair.card_id));
  const mine = new Set(pairs.filter((pair) => String(pair.card_id) === String(item.id)).map((pair) => pair.phone_e164));
  if (lineE164 != null) {
    const key = Holds.holdPhoneKey(lineE164);
    return newest.has(key) && newest.get(key) !== String(item.id);
  }
  return pairs.length > 0 && (mine.size === 0 || [...mine].some((key) => newest.get(key) !== String(item.id)));
}

// "Line can get texts" on a card that is ALREADY closed (Resolve and Dismiss both close it and leave the
// hold in place): the same explicit, version-checked release, so staff who learn later that the line can
// get texts are not stranded. Returns null when the card is not a closed text_number_differs card.
async function releaseClosedNoTextHold({ id, expectedUpdatedAt, assignedTo, lineE164 = null }) {
  const item = await db('triage_items').where({ id }).first();
  if (!item || item.reason_code !== 'text_number_differs' || !item.call_log_id || OPEN_STATES.includes(item.status)) return null;
  return db.transaction(async (trx) => {
    await lockTriageCall(trx, item.call_log_id);
    const live = await trx('triage_items').where({ id }).first('updated_at');
    if (!live || !expectedUpdatedAt || new Date(expectedUpdatedAt).getTime() !== new Date(live.updated_at).getTime()) {
      return { outcome: 'stale_version' };
    }
    // A card releases only what it is bound to, and only while it is the newest card bound to it: a reprocess
    // that re-armed a line filed a newer card for it (or re-stamped the open one), and an older closed card must
    // not clear what that newer card still asks the office to review. The check is per line, never "newest
    // card of the whole call" (a call can hold several lines on one card, or one card each).
    if (await cardSupersededForRelease(trx, item, lineE164)) return { outcome: 'stale_version' };
    const reply = await releaseNoTextHold(trx, item, 'resolved', assignedTo, null, true, lineE164);
    return { outcome: 'ok', callbackNumber: reply, status: item.status };
  });
}

// Upsert the single current verdict for a call (re-review overwrites). Links to
// the enforce-mode route_decision when one exists so calibration can attribute
// the verdict to the flags that drove the gate.
// The decision row is resolved AND locked (FOR UPDATE) in the same transaction as
// the feedback write, through the shared withLockedRouteDecisions door: a
// reprocess refresh (upsertRouteDecision) takes the same row lock, so a verdict
// and a refresh serialize instead of the verdict attaching to a row that was
// refreshed under the reviewer (codex #5371 r9 P1). The auto-routed review sends
// the decision id it DISPLAYED (`routeDecisionId`): that row is checked under the
// lock, and a submission for a decision that is no longer the newest one (a
// reprocess since the page loaded) or is not one of the call's decisions is
// REJECTED (409, STALE_ROUTE_DECISION) instead of landing on a decision the
// reviewer never saw; so is one whose row was refreshed IN PLACE since it loaded
// (the same id, a new revision: `routeDecisionRevision`, the row's xmin). No id (an older client, the triage-card verdicts): a verdict
// that wins the lock freezes the row it names; one that loses attaches to the
// refreshed newest row it now reads, as before.
async function upsertFeedback({ callLogId, triageItemId = null, decisionKind, verdict, wrongFields, note, reviewedBy, routeDecisionId = null, routeDecisionRevision = null }) {
  await withLockedRouteDecisions(db, { callLogId, mode: 'enforce' }, async (trx, rows) => {
    // Newest first, read AFTER the locks are granted (created_at is refreshed).
    // The current decision is picked from the SAME set the auto-routed list shows
    // (isListedRouteDecision / routeDecisionsListedScope share one definition), so
    // a displayed row is never judged "stale" against a row the list excludes (codex
    // #5446 r2 P2). Only the auto-routed review is scoped that way: a triage-card verdict
    // sends no displayed id, so it keeps the true newest enforce row, as before — a
    // newer version an upgraded pod wrote mid-deploy must never be skipped (#5446 r3).
    const inScope = decisionKind === 'auto_routed' ? isListedRouteDecision : () => true;
    const newestOf = (list) => [...list].filter(inScope).sort((x, y) => new Date(y.created_at) - new Date(x.created_at))[0];
    const picked = resolveDisplayedRouteDecision(rows, routeDecisionId, newestOf, routeDecisionRevision);
    if (picked.missing || picked.stale) {
      const err = new Error('This decision changed since it loaded — review the refreshed decision before answering.');
      err.statusCode = 409;
      err.code = STALE_ROUTE_DECISION;
      throw err;
    }
    const decision = picked.decision;
    await trx('route_feedback')
      .insert({
        call_log_id: callLogId,
        route_decision_id: decision?.id || null,
        triage_item_id: triageItemId,
        decision_kind: decisionKind,
        verdict,
        wrong_fields: JSON.stringify(verdict === 'deny' ? wrongFields : []),
        note: note || null,
        reviewed_by: reviewedBy || null,
        updated_at: new Date(),
      })
      .onConflict('call_log_id')
      .merge(['route_decision_id', 'triage_item_id', 'decision_kind', 'verdict', 'wrong_fields', 'note', 'reviewed_by', 'updated_at']);
  });
}

// GET /api/admin/triage?status=open  → list items + per-status counts
router.get('/', async (req, res) => {
  try {
    // 'active' = every still-owed card (open OR in_progress — a claimed
    // card is still pending work); the inbox's own tabs read one state.
    const status = req.query.status === 'active'
      ? OPEN_STATES
      : [ALL_STATES.includes(req.query.status) ? req.query.status : 'open'];
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    // Optional narrowing to one customer's calls — the estimate tool reads
    // the linked customer's open address-review cards (an owed unit number)
    // so the property panel can say the address is still being confirmed.
    // A malformed id is a 400, never a silent fall-through to EVERY
    // customer's cards (pre-push codex P1).
    const rawCustomerId = req.query.customer_id == null ? '' : String(req.query.customer_id);
    if (rawCustomerId && !UUID_RE.test(rawCustomerId)) {
      return res.status(400).json({ error: 'customer_id must be a UUID' });
    }
    const customerId = rawCustomerId || null;
    // ?source=auto narrows terminal tabs to cards the nightly sweep closed
    // (resolution_source stamped 'auto') so its decisions can be audited.
    const source = req.query.source === 'auto' ? 'auto' : null;

    const items = await db('triage_items')
      .leftJoin('call_log', 'triage_items.call_log_id', 'call_log.id')
      .leftJoin('sms_log as triage_sms', 'triage_items.sms_log_id', 'triage_sms.id')
      .leftJoin('customers', 'customers.id', db.raw('COALESCE(call_log.customer_id, triage_sms.customer_id)'))
      .leftJoin('route_feedback', 'triage_items.call_log_id', 'route_feedback.call_log_id')
      .whereIn('triage_items.status', status)
      .modify((q) => { if (customerId) q.where('customers.id', customerId); })
      // A customer-scoped read joins through the call's CURRENT customer:
      // after a relink, a conflict card filed against another account must
      // not surface on the new customer's estimate / booking notices (nor
      // vanish from the old one's until a reprocess re-binds it) — the
      // settlement already refuses it (codex r33 P2).
      .modify((q) => {
        if (customerId) {
          q.whereRaw(
            "NOT (triage_items.reason_code = 'on_file_house_number_conflict' AND COALESCE(triage_items.payload->>'dispute_customer_id', '') <> '' AND triage_items.payload->>'dispute_customer_id' <> ?)",
            [String(customerId)],
          );
        }
      })
      .modify((q) => {
        // Before the page limit: a busy customer's newer unrelated work must not hide an older, still-active address ask.
        if (req.query.address_confirmation === 'true') {
          q.whereIn('triage_items.reason_code', ADDRESS_CONFIRMATION_REASONS);
        }
      })
      .modify((q) => { if (source) q.where('triage_items.resolution_source', source); })
      // property_role_confirm payloads embed the customer's OTHER property
      // addresses — the same data admin-customers gates behind requireAdmin —
      // and only an admin can apply them; hide the cards from tech users.
      .modify((q) => {
        if (req.techRole !== 'admin') q.whereNotIn('triage_items.reason_code', ADMIN_ONLY_REASONS);
      })
      .orderBy('triage_items.created_at', 'desc')
      .limit(limit)
      .select(
        'triage_items.id',
        'triage_items.call_log_id',
        'triage_items.sms_log_id',
        'triage_items.category',
        'triage_items.severity',
        'triage_items.reason_code',
        'triage_items.status',
        'triage_items.summary',
        'triage_items.payload',
        'triage_items.assigned_to',
        'triage_items.resolution_note',
        'triage_items.resolution_source',
        'triage_items.resolved_at',
        'triage_items.created_at',
        'triage_items.updated_at',
        'call_log.lead_synopsis',
        'call_log.call_summary',
        'call_log.from_phone',
        'call_log.to_phone',
        'call_log.direction',
        'call_log.recording_sid',
        'call_log.recording_url',
        'call_log.created_at as call_created_at',
        'customers.id as customer_id',
        'customers.first_name',
        'customers.last_name',
        'customers.phone as customer_phone',
        'customers.email as customer_email',
        'route_feedback.verdict as feedback_verdict',
        'route_feedback.wrong_fields as feedback_wrong_fields',
      );

    const countRows = await db('triage_items')
      .select('status')
      .count('* as n')
      .modify((q) => {
        if (req.techRole !== 'admin') q.whereNotIn('reason_code', ADMIN_ONLY_REASONS);
      })
      .groupBy('status');
    const counts = { open: 0, in_progress: 0, resolved: 0, dismissed: 0 };
    for (const r of countRows) {
      if (counts[r.status] !== undefined) counts[r.status] = parseInt(r.n, 10);
    }

    // A street-level address hold's read-back dialog must show the visit's LIVE service address and
    // slot (corrections and moves after booking change them), not only what the card captured. One batched
    // read for the hold cards on this page, admin-only like the card's confirm action.
    if (req.techRole === 'admin') {
      const parse = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
      const holds = items.filter((i) => i.reason_code === 'outbound_booking_review')
        .map((i) => ({ item: i, payload: parse(i.payload) }))
        .filter((h) => h.payload?.street_level_address && h.payload.scheduled_service_id);
      if (holds.length) {
        try {
          const rows = await db('scheduled_services')
            .whereIn('id', [...new Set(holds.map((h) => String(h.payload.scheduled_service_id)))])
            .select('id', 'scheduled_date', 'window_start', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_state', 'service_address_zip');
          const byId = new Map(rows.map((r) => [String(r.id), r]));
          const { visitServiceAddressLine, visitWhenLine, streetLevelVisitLink } = require('../services/street-level-hold');
          for (const { item, payload } of holds) {
            const r = byId.get(String(payload.scheduled_service_id));
            if (!r) continue;
            const line = visitServiceAddressLine(r);
            if (line) item.visit_address = line;
            // SmartRebooker / an admin can move the hold while its card stays open: the card's captured
            // visit_when is the booking-time slot, the confirm activates the CURRENT one. Refresh it in the
            // payload the card and the read-back dialog both read, and rebuild the "Open visit" link on the
            // same live date (the link carries the schedule day, so the booking-time one opens the wrong day).
            const when = visitWhenLine(r);
            if (when) {
              item.payload = {
                ...payload,
                visit_when: when,
                visit_link: streetLevelVisitLink(r.id, visitWhenLine({ scheduled_date: r.scheduled_date })),
              };
            }
          }
        } catch (addrErr) {
          logger.warn(`[admin-triage] hold visit address read failed: ${addrErr.code || addrErr.name || 'error'}`);
        }
      }
    }

    flagTypedEmailConfirm(items, req.techRole);

    // A first-name card's "Open customer" links must reach an editable record: a listed customer
    // merged away since filing opens the survivor of its merge chain (codex #5559 r18).
    const nameCards = items.filter((i) => OWED_CUSTOMER_LIST_REASONS.includes(i.reason_code));
    if (nameCards.length) {
      const { owedCustomerOpenTargets } = require('../utils/missing-first-name-card');
      for (const item of nameCards) {
        try {
          item.owed_customer_open_ids = [...new Set((await owedCustomerOpenTargets(db, item.payload)).map((t) => t.open_id))];
        } catch (linkErr) {
          logger.warn(`[admin-triage] first-name link targets read failed: ${linkErr.code || linkErr.name || 'error'}`);
        }
      }
    }

    // The second-contact "Save to notes" action: the server's own rule decides
    // which cards qualify, so the screen holds no second copy of it.
    stampSaveContactNote(items);
    stampFamilyCardActions(items, req.techRole === 'admin');
    await stampCallPrepayActions(items, req.techRole === 'admin');
    stampCallPhoneYesActions(items, req.techRole === 'admin');

    res.json({ items, counts, ...await addressNoticeAnswer(db, req.query, items) });
  } catch (err) {
    logger.error(`[admin-triage] list failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to load triage items' });
  }
});

// V1/V2 email disagreement (owner ruling 2026-09-25, codex rounds 2–3): a
// card carrying `email_disagreement` evidence has NO single confirmed
// address — the hold's held_email was deliberately cleared to '' because no
// candidate was ever chosen. Resolving that card as-is (Resolve, or an
// Accept call verdict) without first confirming an address closes the card
// terminally, leaves the customer permanently email-less, and strands the
// pending hold: the ledger sweep explicitly skips blank-target rows
// (`.whereNot('held_email', '')` in lead-first-touch-resume.js), and a
// resolved card is never re-surfaced.
//
// Confirmation provenance is narrower than "some email exists somewhere"
// (codex round-3 P1): a pre-existing customer email is NOT confirmation —
// resumeHeldFirstTouch sends the HOLD's held_email, never the customer's
// stored column, so closing the card on that basis still leaves an
// unsendable blank hold behind. Exactly two shapes count:
//   (a) a hold row exists for the call, and it was actually RETARGETED by
//       an operator correction — nonblank held_email AND corrected_at set
//       (customer-email-fanout's propagateCustomerEmailChange stamps both
//       together; this is the only writer that ever sets corrected_at).
//   (b) no hold row exists at all — a customer-less voicemail lead never
//       gets one — and the call-linked lead has a nonblank email whose
//       EMAIL-SPECIFIC correction stamp (leads.email_confirmed_at, set only
//       when the lead's email field itself changes — see admin-leads.js's
//       PUT /:id) is AFTER this card was filed. Codex round-4 P1: the
//       lead's plain `updated_at` is generic row provenance — any allowed
//       field edit (status, notes, assignment, ...) or the voicemail-lead
//       SMS bookkeeping bumps it, which would falsely confirm an unrelated
//       touch. The lead itself is resolved by the call's OWN authoritative
//       stamp (call_log.metadata.lead_id, the same stamp the processor's
//       reconciliation paths trust) when the call carries one; otherwise by
//       leads.twilio_call_sid, which is NOT unique (codex round-4 P1) — an
//       ambiguous multi-lead match fails closed to unconfirmed, mirroring
//       the processor's own unique-match rule (call-recording-processor.js,
//       the sid-only repair arm around line 18174).
// Nothing else counts, so a Resolve/Accept on an unconfirmed disagreement
// card refuses with 409 EMAIL_DISAGREEMENT_UNCONFIRMED and the card stays
// open — a live work item, not a silently-stranded hold.
async function emailDisagreementConfirmed(trx, callLogId, cardCreatedAt, holdsTable) {
  if (!callLogId) return true;
  if (holdsTable) {
    const hold = await trx('first_touch_holds').where({ call_log_id: callLogId }).first('held_email', 'corrected_at');
    if (hold) return !!(hold.corrected_at && String(hold.held_email || '').trim());
  }
  const call = await trx('call_log').where({ id: callLogId }).first('twilio_call_sid', 'metadata');
  if (!call) return false;
  const metadata = typeof call.metadata === 'string'
    ? (() => { try { return JSON.parse(call.metadata); } catch { return {}; } })()
    : (call.metadata || {});
  const stampedLeadId = metadata?.lead_id ? String(metadata.lead_id) : null;
  let lead = null;
  if (stampedLeadId) {
    lead = await trx('leads').where({ id: stampedLeadId }).whereNull('deleted_at').first('email', 'email_confirmed_at');
  } else if (call.twilio_call_sid) {
    const sidLeads = await trx('leads')
      .where({ twilio_call_sid: call.twilio_call_sid })
      .whereNull('deleted_at')
      .limit(2)
      .select('id', 'email', 'email_confirmed_at');
    if (sidLeads.length === 1) lead = sidLeads[0];
  }
  if (!lead || !String(lead.email || '').trim() || !lead.email_confirmed_at) return false;
  return new Date(lead.email_confirmed_at).getTime() > new Date(cardCreatedAt).getTime();
}

// A street-level address hold (call-recording-processor): the office-review
// card whose payload.street_level_address is set. It is settled by the linked
// visit — confirmed (runOutboundReviewConfirmHook resolves it), corrected, or
// cancelled — never by a generic call verdict / Resolve / Dismiss, which would
// hide the work while the visit stays pending. Protected until the activation
// finishes: office confirm commits status 'confirmed' BEFORE the hook stamps
// customer_confirmed (and a transient hook failure leaves it unstamped), and
// the hook is what files the owed follow-up, so the key is customer_confirmed
// = false — not status = 'pending'. A cancelled / skipped / rescheduled visit
// releases the card.
// COALESCE keeps the predicate two-valued: a card with no such key must read
// FALSE here, never NULL (NOT NULL would drop it from the bulk resolve).
const STREET_LEVEL_HOLD_OPEN_SQL = `(triage_items.reason_code = 'outbound_booking_review'
  AND COALESCE(triage_items.payload->>'street_level_address', '') = 'true'
  AND COALESCE(triage_items.payload->>'closed_out', '') = ''
  AND EXISTS (SELECT 1 FROM scheduled_services hold_ss
    WHERE hold_ss.id::text = triage_items.payload->>'scheduled_service_id'
      AND hold_ss.customer_confirmed = false
      AND hold_ss.status NOT IN ('cancelled', 'skipped', 'rescheduled')))`;
async function streetLevelHoldStillPending(conn, item) {
  if (!item || item.reason_code !== 'outbound_booking_review') return false;
  const payload = typeof item.payload === 'string' ? (() => { try { return JSON.parse(item.payload); } catch { return null; } })() : item.payload;
  if (!payload?.street_level_address || !payload.scheduled_service_id || payload.closed_out) return false;
  const svc = await conn('scheduled_services').where({ id: payload.scheduled_service_id }).first('status', 'customer_confirmed');
  return !!svc && !svc.customer_confirmed && !['cancelled', 'skipped', 'rescheduled'].includes(String(svc.status || ''));
}
const STREET_LEVEL_HOLD_MESSAGE = 'This card is an address hold on a pending visit: confirm the address with the customer, then confirm (or correct or cancel) the visit itself. It resolves when the visit does.';

// What a card still needs before this action may close it, as the outcome the route answers, or null. Judged on the
// LIVE payload under the per-call lock the card's writer also takes.
async function owedBeforeClose(trx, reasonCode, nextStatus, payload) {
  // Resolve on an owed-first-name card means the names were ENTERED: every listed customer must be live with a
  // nonblank first name (Dismiss is the explicit waiver).
  if (reasonCode === 'missing_first_name' && nextStatus === 'resolved') {
    const { everyOwedCustomerNamed } = require('../utils/missing-first-name-card');
    return (await everyOwedCustomerNamed(trx, payload)) ? null : 'first_name_missing';
  }
  // A visit booked from an unconfirmed number: closing the card would let it be charged, so the number is settled first.
  if (reasonCode === 'new_number_booking' && ['resolved', 'dismissed'].includes(nextStatus)) {
    return (await require('../services/call-new-number-booking').cardNumberStillPending(trx, payload)) ? 'number_unconfirmed' : null;
  }
  return null;
}

// Status transition WITHOUT touching res, so callers can gate side effects (like
// the feedback write) on actually winning the compare-and-swap. Returns an
// outcome the caller maps to HTTP: 'ok' | 'not_found' | 'already' | 'conflict'.
async function transitionCore({ id, nextStatus, note, assignedTo, expectedUpdatedAt, conn = db, requireVersion = false, beforeTransition, afterTransition, lineCanGetTexts = false, lineE164 = null }) {
  const item = await conn('triage_items').where({ id }).first();
  if (!item) return { outcome: 'not_found' };
  if (!OPEN_STATES.includes(item.status)) return { outcome: 'already', current: item.status };

  // Per-call advisory lock + transaction: the shared lockTriageCall contract
  // with the nightly auto-resolve sweep. Serializing per call removes both
  // the row-lock ordering deadlock against the sweep's bulk pre-lock and the
  // interleaved-count race that could strand call_log.review_status 'open'
  // on a fully-terminal call.
  //
  // Atomic compare-and-swap: only transition if the row is STILL open. Two staff
  // actioning the same item concurrently can both pass the read above; the
  // conditional update + affected-row count makes the loser a no-op so only the
  // winner mutates the row (and, for verdicts, only the winner writes feedback).
  // Resolving an email card AS-IS is an approval, and an approval must clear a
  // stale deny stamp ATOMICALLY with the resolve (Codex #3084 r18): a
  // post-resolve clear can fail with the card already terminal — the retried
  // transition 409s, and the sweep excludes the still-stamped hold forever. One
  // transaction: the clear failing rolls the resolve back, the route 500s with
  // the card still open, and a retry works.
  const { resumeHeldFirstTouch, EMAIL_REVIEW_REASON_CODES } = require('../services/lead-first-touch-resume');
  const emailReviewCard = !!item.call_log_id && EMAIL_REVIEW_REASON_CODES.includes(item.reason_code);
  // null = not checked (not resolving an email card); the release below runs
  // only when the check ran inside the transaction and found none live.
  let siblingLive = null;
  // Set when this transition closed a callback_number_needed card — the
  // reply says what happened to the disclaimed number (round 7 P1).
  let callbackNumber = null;
  const holdsTable = emailReviewCard && await conn.schema.hasTable('first_touch_holds');
  const result = await conn.transaction(async (trx) => {
    // GLOBAL LOCK ORDER (owner ruling 2026-08-02, reconciling #3119's
    // advisory contract with this lane's r33 row-lock discipline):
    // advisory call lock → first_touch_holds rows → triage_items.
    // Every writer that touches a call's cards or holds acquires in this
    // order; taking the hold-row locks AFTER the advisory lock keeps the
    // r33 guarantee against the email-correction fanout, which pre-locks
    // the same way.
    await lockTriageCall(trx, item.call_log_id);
    // A street-level address hold settles with its visit, never by Resolve /
    // Dismiss. Checked HERE, under the per-call lock and inside the
    // transaction, so the decision and the write cannot straddle a concurrent
    // office confirm.
    // The card is re-read UNDER the lock and the guard judges its LIVE payload: a promotion
    // (call reprocess) can turn a plain outbound_booking_review card into a street-level hold while
    // this action waited for the lock, and the route's pre-lock snapshot would miss it.
    const liveCard = ['resolved', 'dismissed'].includes(nextStatus)
      ? await trx('triage_items').where({ id }).first('reason_code', 'payload')
      : null;
    if (['resolved', 'dismissed'].includes(nextStatus) && await streetLevelHoldStillPending(trx, liveCard ? { ...item, ...liveCard } : item)) {
      throw Object.assign(new Error(STREET_LEVEL_HOLD_MESSAGE), { statusCode: 409, code: 'STREET_LEVEL_HOLD_PENDING' });
    }
    if (holdsTable) {
      await trx('first_touch_holds')
        .where({ call_log_id: item.call_log_id })
        .forUpdate()
        .select('id');
    }
    // Version-bind property-role transitions (codex #3418 r22): a
    // force-reprocess merges refreshed proposals into this same open row,
    // so a dismissal/resolve judged on the OLD payload must not close the
    // newer one. Same rule as Apply — required (the lane is dark, no
    // legacy clients); checked under the lock.
    if (beforeTransition) await beforeTransition(trx);
    // Row-locked (after the advisory lock and the hold rows: the GLOBAL LOCK
    // ORDER above): the processor's reprocess refresh updates this open row
    // WITHOUT the advisory lock, so an unlocked read let a refresh commit
    // between the version check and the update below and be closed unseen.
    // Locked, a refresh either committed first (the version check refuses) or
    // waits for this transaction and then finds no open row to merge into.
    const live = await trx('triage_items').where({ id }).forUpdate().first('updated_at', 'payload');
    // Promise cards can gain another commitment while this action waits for
    // the call lock. The operator must review that newer payload before a
    // Resolve/Dismiss settles every commitment now attached to the card.
    // …and house-number conflict cards, whose Resolve / Dismiss settle the
    // held appointment from the payload (codex r22 P1): the single-card
    // actions carry expected_updated_at like the verdict route.
    // …and the attached-booking follow-up card, whose promised date/window a
    // force-reprocess refreshes in place: "Follow-up booked" on the old
    // screen must not settle the newer obligation (pre-push audit P1 after
    // r27).
    // VERSION_BOUND_REASONS: property-role, reschedule-promise, house-number-conflict, attached-follow-up,
    // recovery-task, owed-first-name and family-account cards, each of which a reprocess refreshes in
    // place — a stale Resolve / Dismiss must not settle evidence the operator never saw.
    if (VERSION_BOUND_REASONS.includes(item.reason_code)
      || emailReviewCard
      || requireVersion || stagedVisitChange(live?.payload)) {
      if (!live || !expectedUpdatedAt
        || new Date(expectedUpdatedAt).getTime() !== new Date(live.updated_at).getTime()) {
        return { outcome: 'stale_version' };
      }
    }
    const owed = await owedBeforeClose(trx, item.reason_code, nextStatus, live?.payload);
    if (owed) return { outcome: owed };
    if (nextStatus === 'resolved' && emailReviewCard) {
      // Judge the LIVE payload, not the route's pre-lock snapshot — a
      // force-reprocess can refresh a plain card into a disagreement one
      // (or the reverse) while this action waited for the lock (the version
      // check above already refuses a STALE view; this judges the current
      // one).
      const livePayloadRaw = live?.payload ?? item.payload;
      const livePayload = typeof livePayloadRaw === 'string'
        ? (() => { try { return JSON.parse(livePayloadRaw); } catch { return null; } })()
        : livePayloadRaw;
      if (livePayload?.email_disagreement
          && !(await emailDisagreementConfirmed(trx, item.call_log_id, item.created_at, holdsTable))) {
        return { outcome: 'email_disagreement_unconfirmed' };
      }
    }
    const updated = await trx('triage_items')
      .where({ id })
      .whereIn('status', OPEN_STATES)
      .update({
        status: nextStatus,
        resolution_note: note,
        resolution_source: 'human',
        assigned_to: assignedTo,
        resolved_at: new Date(),
        updated_at: new Date(),
      });
    if (updated === 0) return { outcome: 'conflict' };
    if (item.reason_code === 'on_file_house_number_conflict' && ['resolved', 'dismissed'].includes(nextStatus) && item.call_log_id) {
      // The single-card transitions settle the held appointment exactly as
      // the call verdict does (codex r11 P1): Resolve reads as "the address
      // on file is right", Dismiss as a denial of the card.
      // Settled from the payload read UNDER the call lock (`live`), never
      // the route's initial snapshot: a force-reprocess that refreshed the
      // card meanwhile (a newly confirmed ask, newly held booking ids)
      // must not vanish with a stale settlement (codex r13 P1).
      const lockedPayload = live?.payload ?? item.payload;
      const payload = typeof lockedPayload === 'string' ? (() => { try { return JSON.parse(lockedPayload); } catch { return null; } })() : lockedPayload;
      if (payload) {
        await settleHeldConflictCard(trx, {
          item: { ...item, payload }, verdict: nextStatus === 'resolved' ? 'accept' : 'deny', wrongFields: [], heldConflictPayload: payload,
        });
      }
    }
    if (item.reason_code === 'missing_unit_number' && nextStatus === 'dismissed' && item.call_log_id) {
      // The human verdict outranks the SMS answer: dismissing the unit card
      // (the whole building IS the service address, or the texted reply was
      // wrong) retires the call-level unit-answer fence the clarify
      // write-back stamped, so creators stop adopting the rejected unit and
      // the operator's building-level correction can lift a hold (codex r3
      // P1 on #3804). Atomic with the dismissal, under the call lock.
      const { clearCallUnitAnswer } = require('../utils/estimate-claim-sql');
      await clearCallUnitAnswer(trx, item.call_log_id);
    }
    if (item.reason_code === 'callback_number_needed' && nextStatus === 'resolved' && item.call_log_id) {
      // Resolving this card is the office's word that a usable callback
      // number is now confirmed — lift the SMS hold on every LIVE visit
      // this call created, in the SAME transaction as the resolve (codex
      // round-2 finding #2, PR #4807). Dismiss does NOT clear: it means
      // "leave the note, no verified number" — the hold (and its email
      // fallback, callbackNumberHoldActiveForVisit) must stand. This
      // single-card action IS the office's deliberate confirmation (unlike
      // the bulk call-verdict route below, which gates its own clearing
      // attempt on an actual phone-on-file check — codex round-4 P2), so it
      // clears unconditionally on Resolve, unchanged from round 2/3.
      // Round 7 P1: this is the VERIFIED_SAME_NUMBER meaning — the one
      // action that lifts the number-keyed row too (see the helper).
      const cleared = await clearCallbackNumberHold(trx, item.call_log_id, {
        clearedBy: assignedTo, numberVerdict: CALLBACK_CARD_VERDICT.VERIFIED_SAME_NUMBER, noTextHold: cardCarriesNoTextHold({ ...item, ...liveCard }),
      });
      callbackNumber = callbackNumberReply(cleared.numberVerdict, cleared.numbers);
    }
    callbackNumber = await releaseNoTextHold(trx, item, nextStatus, assignedTo, callbackNumber, lineCanGetTexts, lineE164);
    if (item.reason_code === 'reschedule_link_promise' && ['resolved', 'dismissed'].includes(nextStatus)) {
      // A promise exception is not closed by generic bookkeeping alone: the
      // underlying call_commitments row and its outbox_messages row must
      // move to a terminal state IN THE SAME transition, or the promise
      // stays open and the outbox stays parked in 'review' with nothing
      // left to ever surface it again — parkReview only (re)creates a card
      // when the outbox row's own status or last_error actually changes
      // (codex #4293 P1; see reschedule-link-promises.settleParkedPromiseCard).
      // Reload the payload UNDER THE LOCK: another promise can park
      // (parkReview, itself lockTriageCall-serialized) in the gap between
      // this route's initial pre-lock read of `item` and this point,
      // appending its commitment id to payload.reschedule_link_promise
      // .commitment_ids. Settling against the stale pre-lock snapshot would
      // only settle the OLDER ids — the newly appended commitment stays
      // open with its outbox parked in 'review' and no card left to ever
      // surface it again, since parkReview only (re)creates a card when the
      // outbox row's own status or last_error actually changes (codex
      // #4293 P1).
      const liveCard = await trx('triage_items').where({ id }).first('payload');
      await require('../services/reschedule-link-promises').settleParkedPromiseCard(
        trx, { ...item, payload: liveCard ? liveCard.payload : item.payload },
        { action: nextStatus, reviewedBy: assignedTo, note },
      );
    }
    if (nextStatus === 'resolved' && emailReviewCard) {
      // A force-reprocess can leave BOTH an email_invalid and an
      // email_unverified card on the call (the partial unique index is
      // per reason_code) — resolving one while the sibling is still live
      // means the replacement extraction is still awaiting read-back, so
      // the hold must not release yet (Codex #3084 r11). The sibling's
      // own resolve (or the correction fanout) releases it.
      siblingLive = !!(await trx('triage_items')
        .where({ call_log_id: item.call_log_id })
        .whereIn('reason_code', EMAIL_REVIEW_REASON_CODES)
        .whereIn('status', OPEN_STATES)
        .first('id'));
      if (!siblingLive && holdsTable) {
        // A resolve-as-is is an explicit approval — it supersedes a deny
        // stamp left by an EARLIER review cycle (force-reprocess), which
        // would otherwise gate every automated release forever (Codex
        // #3084 r17; atomic with the resolve since r18).
        await trx('first_touch_holds')
          .where({ call_log_id: item.call_log_id, last_error: 'email_denied_await_correction' })
          .update({
            last_error: null,
            // A deny-stamped releasing row is OWNERLESS — the deny's own
            // updated_at bump already fenced its worker out (r27) — so
            // clearing the stamp must also hand the row back to 'pending',
            // or the resume this resolve triggers cannot claim it and
            // first-touch delivery waits out the stale window + sweep
            // (Codex #3084 r33). The bump is safe: the only lease that can
            // exist here belongs to a worker that claimed an
            // already-denied row, whose own deny check was about to
            // abandon it anyway.
            status: trx.raw("CASE WHEN status = 'releasing' THEN 'pending' ELSE status END"),
            updated_at: new Date(),
          });
      }
    }

    // Keep call_log.review_status in sync with the call's remaining open
    // items — inside the same locked transaction (the interleaved-count
    // race is what the advisory lock exists to remove).
    if (item.call_log_id) {
      // Lock the call_log row FIRST, in its own statement: the count below then takes a fresh snapshot, so it sees a
      // sibling resolution (a cross-call release closes cards without this call lock) that committed while we waited.
      await trx.raw('SELECT id FROM call_log WHERE id = ? FOR UPDATE', [item.call_log_id]);
      const stillOpen = await trx('triage_items')
        .where({ call_log_id: item.call_log_id })
        .whereIn('status', OPEN_STATES)
        .count('* as n')
        .first();
      const remaining = parseInt(stillOpen?.n || 0, 10);
      await trx('call_log')
        .where({ id: item.call_log_id })
        .update({ review_status: remaining > 0 ? 'open' : nextStatus, updated_at: new Date() });
    }

    if (afterTransition) await afterTransition(trx);
    return { outcome: 'ok', item };
  });
  if (result.outcome === 'ok' && callbackNumber) result.callbackNumber = callbackNumber;
  if (result.outcome !== 'ok') return result;

  // Resolving an email read-back card AS-IS ("the spelling was right") is a
  // release point for the held first-touch sends — the email-correction
  // fanout only runs when the address actually changes, so without this the
  // held drip/newsletter would never start (2026-07-30 lane). Resolve only:
  // a DISMISSED card is "not actionable", not a confirmation. Best-effort —
  // never affects the transition result. Runs AFTER the commit: with the
  // review-status bookkeeping now INSIDE the same transaction as the resolve
  // (#3119 model), a bookkeeping failure rolls the resolve back and a retry
  // works — the r9 "closed card with no release trigger" window is gone; the
  // only residue is a crash between commit and this call, which the
  // reconciliation sweep covers. (The engine runs its own transactions, so
  // it must not run under the advisory lock above.)
  if (nextStatus === 'resolved' && emailReviewCard && siblingLive === false) {
    try {
      const call = await conn('call_log').where({ id: item.call_log_id }).first('customer_id');
      if (call?.customer_id) {
        await resumeHeldFirstTouch({ customerId: call.customer_id, callLogId: item.call_log_id, source: 'triage_resolve' });
      }
    } catch (resumeErr) {
      logger.warn(`[admin-triage] first-touch resume failed for item ${id}: ${resumeErr.message}`);
    }
  }

  return result;
}

function sendTransitionResult(res, result, id, nextStatus) {
  switch (result.outcome) {
    case 'not_found': return res.status(404).json({ error: 'Triage item not found' });
    case 'already': return res.status(409).json({ error: `Item already ${result.current}` });
    case 'conflict': return res.status(409).json({ error: 'Item was just actioned by someone else' });
    case 'stale_version': return res.status(409).json({ error: 'Card changed since it was displayed — reload and review the latest', code: 'STALE_CARD_VERSION' });
    case 'number_unconfirmed': return res.status(409).json({ error: 'Use Confirm number or Remove number first', code: 'NUMBER_UNCONFIRMED' });
    case 'first_name_missing': return res.status(409).json({ error: 'Enter the first name on the customer record first', code: 'FIRST_NAME_STILL_MISSING' });
    case 'email_disagreement_unconfirmed': return res.status(409).json({
      error: 'V1 and V2 disagreed on the spelled email — correct the customer\'s email on the customer record with the confirmed spelling before resolving this card.',
      code: 'EMAIL_DISAGREEMENT_UNCONFIRMED',
    });
    default: return res.json({
      ok: true, id, status: nextStatus,
      ...(result.callbackNumber ? { callback_number: result.callbackNumber } : {}),
    });
  }
}

async function transition(req, res, nextStatus) {
  const { id } = req.params;
  const body = req.body || {};
  const note = typeof body.note === 'string' ? body.note.slice(0, 500) : null;
  // property_role_confirm cards are admin-territory end to end (codex #3418 r5): hiding them from the tech
  // list is not enforcement, so a tech holding the UUID must not resolve/dismiss one through these shared
  // transitions either. A missing first name is settled on the customer record, which only an admin edits:
  // its Resolve is admin-only (Dismiss stays open to the office).
  if (req.techRole !== 'admin') {
    const guarded = await db('triage_items').where({ id }).first('reason_code');
    if (guarded && ADMIN_ONLY_REASONS.includes(guarded.reason_code)) {
      return res.status(403).json({ error: 'Admin access required' });
    }
    if (guarded && guarded.reason_code === 'missing_first_name' && nextStatus === 'resolved') {
      return res.status(403).json({ error: 'Admin access required' });
    }
  }
  // "Line can get texts": on a card that is already closed it is its own version-checked release (null =
  // not that case, fall through to the ordinary transition). The held-lines panel names the line it
  // releases (line_e164); the inbox card names none (see releaseNoTextHold).
  const lineCanGetTexts = body.line_can_get_texts === true;
  const lineE164 = (typeof body.line_e164 === 'string' && body.line_e164.trim().slice(0, 40)) || null;
  // Releasing a held no-text line is an admin-only action (whether a line is named or inferred from the card).
  if ((lineE164 || lineCanGetTexts) && req.techRole !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  const expectedUpdatedAt = body.expected_updated_at || null;
  const closed = lineCanGetTexts && nextStatus === 'resolved'
    ? await releaseClosedNoTextHold({ id, expectedUpdatedAt, assignedTo: req.technicianId, lineE164 })
    : null;
  const result = closed || await transitionCore({ id, nextStatus, note, assignedTo: req.technicianId, expectedUpdatedAt, lineCanGetTexts, lineE164 });
  return sendTransitionResult(res, result, id, closed ? closed.status : nextStatus);
}

// POST /api/admin/triage/confirm-address   { customer_id, property_id | service_address, address, cards }: address and cards as the box showed them
// Confirm on the address box of New Appointment and the estimate screen. 409 = it changed; the reply carries the new box.
router.post('/confirm-address', async (req, res) => {
  try {
    if (!UUID_RE.test(String(req.body?.customer_id || ''))) return res.status(400).json({ error: 'customer_id must be a UUID' });
    const { ok, notice } = await confirmSelectedAddress({
      conn: db, body: req.body, reasons: ADDRESS_CONFIRMATION_REASONS, actorId: req.technicianId, closeCard: transitionCore,
    });
    return res.status(ok ? 200 : 409).json({ ...(ok ? { ok } : { error: 'This changed since you opened it. Check the address again.' }), address_notice: notice });
  } catch (err) {
    // Code/name only: a knex message embeds the address in the note.
    logger.error(`[admin-triage] confirm address failed: ${err.code || err.name || 'error'}`);
    return res.status(500).json({ error: 'Could not confirm the address' });
  }
});

// PUT /api/admin/triage/:id/resolve   { note? }
router.put('/:id/resolve', async (req, res) => {
  try {
    await transition(req, res, 'resolved');
  } catch (err) {
    // Code/name only: a knex message embeds the bound payload, which the
    // settlement's task inserts fill with addresses (pre-push audit P1).
    logger.error(`[admin-triage] resolve failed: ${err.code || err.name || 'error'}`);
    if (err?.statusCode === 409 && !res.headersSent) return res.status(409).json({ error: err.message, code: err.code || null });
    if (!res.headersSent) res.status(500).json({ error: 'Failed to resolve item' });
  }
});

// PUT /api/admin/triage/:id/dismiss   { note? }
router.put('/:id/dismiss', async (req, res) => {
  try {
    await transition(req, res, 'dismissed');
  } catch (err) {
    // Code/name only: a knex message embeds the bound payload, which the
    // settlement's task inserts fill with addresses (pre-push audit P1).
    logger.error(`[admin-triage] dismiss failed: ${err.code || err.name || 'error'}`);
    if (err?.statusCode === 409 && !res.headersSent) return res.status(409).json({ error: err.message, code: err.code || null });
    if (!res.headersSent) res.status(500).json({ error: 'Failed to dismiss item' });
  }
});

// POST /api/admin/triage/:id/confirm-email   { email, expected_updated_at }
// Codex round-5 P1s on the V1/V2 email-disagreement hold (PR #4802): the
// plain Resolve/Accept paths refuse an unconfirmed disagreement card
// (emailDisagreementConfirmed), but until now there was no in-band way to
// actually SATISFY that guard — a customer-less voicemail lead has no
// existing-lead email editor in the portal, and even a known customer whose
// on-file address already matches the confirmed spelling could never
// produce a corrected_at stamp (propagateCustomerEmailChange no-ops when
// oldEmail === newEmail). This is the one action that closes both gaps: it
// stamps the hold directly (so confirmation never depends on a diff),
// writes the customer's email through the CANONICAL operator writer
// (services/customer-email-write.js applyOperatorCustomerEmail — the
// Customer 360 edit's own sequence: row lock, address key, cross-account
// refusal, diff-gated write, fanout; Codex round-8 made this handler
// delegate rather than hand-roll it), stamps the authoritative lead where
// there is one, and resolves the card in the same request. `email` must be
// one of the card's candidates or a syntactically valid typed address
// (recorded as `confirmed_source: 'operator_typed'` when it differs from a
// listed candidate) — never blindly picked by the server.
// emailDisagreementConfirmed itself is untouched: it still guards the plain
// Resolve/Accept paths exactly as before.
//
// LOCK ORDER (Codex rounds 6 and 8). The writers this handler races take:
//   - Customer 360 edit (admin-customers.js PUT /:id): customers row FOR
//     UPDATE → address key → (fanout) sorted call advisory locks → call_log
//     rows (review_status) and hold rows;
//   - the relink endpoint (admin-call-recordings.js PUT /calls/:id/customer):
//     the TARGET customers row FOR UPDATE → the call_log row (UPDATE). It
//     takes no call advisory lock and never locks the previous customer.
// Both put the customer row before anything call-scoped, so this handler
// does too — locking the call row first (the literal round-8 suggestion)
// would invert against both and deadlock. What round 8 actually needs is
// that the customer this transaction writes is the one the call (or its
// authoritative lead) points at WHILE we hold a lock the relink honors.
// So: resolve the target without locks → customers row FOR UPDATE → address
// key → sorted call advisory locks (the customer's calls ∪ this call) →
// call_log row FOR UPDATE and the lead row FOR UPDATE → RE-RESOLVE. A relink
// that committed in between shows up as a different target under the call
// row lock; the attempt then rolls back (nothing written) and restarts from
// the top, so the second pass locks the NEW customer first. Once the call
// row is held, no relink of this call can commit until we do.
const CONFIRM_EMAIL_ATTEMPTS = 3;

class ConfirmEmailRetry extends Error {}
class ConfirmEmailRefusal extends Error {
  constructor(outcome, detail = null) {
    super(outcome);
    this.outcome = outcome;
    this.detail = detail;
  }
}

function parseCallMetadata(call) {
  if (typeof call?.metadata === 'string') {
    try { return JSON.parse(call.metadata); } catch { return {}; }
  }
  return call?.metadata || {};
}

// The authoritative lead for a call: the processor's own stamp
// (call_log.metadata.lead_id) first, else a SID match that must be
// unambiguous — leads.twilio_call_sid is not unique.
async function resolveAuthoritativeLead(conn, call, { lock }) {
  const metadata = parseCallMetadata(call);
  const stampedLeadId = metadata?.lead_id ? String(metadata.lead_id) : null;
  let leadId = null;
  if (stampedLeadId) {
    const found = await conn('leads').where({ id: stampedLeadId }).whereNull('deleted_at').first('id');
    if (found) leadId = found.id;
  } else if (call?.twilio_call_sid) {
    const sidLeads = await conn('leads')
      .where({ twilio_call_sid: call.twilio_call_sid })
      .whereNull('deleted_at')
      .limit(2)
      .select('id');
    if (sidLeads.length === 1) leadId = sidLeads[0].id;
  }
  if (!leadId) return null;
  // The live-row predicate is repeated on the (locking) re-read (Codex
  // round-10 P2): a lead archived between the lookup above and this lock
  // must read as NO lead, so the target-change retry/refusal path runs and
  // the card stays open — never a stamp on an archived lead.
  let leadQuery = conn('leads').where({ id: leadId }).whereNull('deleted_at');
  if (lock) leadQuery = leadQuery.forUpdate();
  const lead = await leadQuery.first('id', 'customer_id');
  return lead || null;
}

// Who this confirmation writes to. `customerId` is the customer whose email
// the canonical writer changes: the call's own link, else — Codex round-8
// P1 — the authoritative lead's customer_id (conversion/booking set
// leads.customer_id without relinking call_log, so a converted voicemail
// lead used to be treated as customer-less and only leads.email moved).
// `callCustomerId` is call_log.customer_id itself, which is what the hold
// ledger row must carry (resumeHeldFirstTouch compares the hold's customer
// to the call's). With `lock`, the call row and the lead row are read FOR
// UPDATE — the relink endpoint's own UPDATE of the call row serializes here.
async function resolveConfirmTarget(conn, callLogId, { lock }) {
  let callQuery = conn('call_log').where({ id: callLogId });
  if (lock) callQuery = callQuery.forUpdate();
  const call = await callQuery.first('customer_id', 'twilio_call_sid', 'metadata');
  const callCustomerId = call?.customer_id || null;
  // Lead FOR UPDATE after call_log in both branches (the documented order).
  const lead = await resolveAuthoritativeLead(conn, call, { lock });
  if (callCustomerId) {
    // A customer-linked call can ALSO have created/reused a lead (Codex
    // round-10 P2): propagateCustomerEmailChange only syncs leads matching
    // the customer's OLD email, so when that was blank the lead stayed
    // email-less. Stamp the authoritative lead too — but only one that
    // belongs to this customer (or to no one yet): a lead owned by a
    // different customer (a relink moved the call away from it) is never
    // written with this call's confirmed address.
    const leadIsOurs = lead && (!lead.customer_id || String(lead.customer_id) === String(callCustomerId));
    return {
      call, callCustomerId, customerId: callCustomerId, customerSource: 'call', leadId: leadIsOurs ? lead.id : null,
    };
  }
  let customerId = null;
  if (lead?.customer_id) {
    const customer = await conn('customers').where({ id: lead.customer_id }).whereNull('deleted_at').first('id');
    if (customer) customerId = customer.id;
  }
  return {
    call, callCustomerId: null, customerId, customerSource: customerId ? 'lead' : null, leadId: lead?.id || null,
  };
}

function sameConfirmTarget(a, b) {
  return String(a.customerId || '') === String(b.customerId || '')
    && String(a.callCustomerId || '') === String(b.callCustomerId || '')
    && String(a.leadId || '') === String(b.leadId || '');
}

// Locks, in the documented order, then re-resolves under the call/lead row
// locks. Throws ConfirmEmailRetry when the target moved since `planned` was
// read. Returns the LOCKED target.
async function lockConfirmEmailScope(trx, callLogId, planned, typedEmail) {
  if (planned.customerId) {
    await trx('customers').where({ id: planned.customerId }).forUpdate().select('id');
  }
  // Address key after the row, before anything call-scoped — the Customer
  // 360 order (row → key → call locks). Every path takes it: leads.email is
  // an ownership source too (email-bounce-recovery correctedAddressOwnedByOther).
  await require('../utils/customer-comms-lock').lockCustomerEmail(trx, typedEmail);
  let callIds = [callLogId];
  if (planned.customerId) {
    // The customer row lock pins the relink-TO side of this set (the relink
    // endpoint locks its target row), so the snapshot covers every call the
    // fanout will lock — sorted, and a superset of the fanout's own set, so
    // its later acquisitions are same-transaction no-ops (Codex round-6 P2).
    const customerCallRows = await trx('call_log').where({ customer_id: planned.customerId }).select('id');
    callIds = callIds.concat(customerCallRows.map((r) => r.id));
  }
  const sortedCallIds = [...new Set(callIds.filter(Boolean))].sort();
  for (const callId of sortedCallIds) await lockTriageCall(trx, callId);
  const locked = await resolveConfirmTarget(trx, callLogId, { lock: true });
  if (!sameConfirmTarget(planned, locked)) throw new ConfirmEmailRetry('confirm target moved');
  return locked;
}

// (a) The hold, unconditionally: this is what emailDisagreementConfirmed
// actually reads, so confirmation never depends on there ALSO being a
// customer/lead diff to write. Pending/releasing only — a row that already
// sent under an earlier cycle's address is a historical fact this must not
// rewrite. Also repoints the row at the call's customer as read under the
// call row lock (Codex round-7 P1): a staff relink moves
// call_log.customer_id, not this ledger row, and leaving the stale
// customer_id makes resumeHeldFirstTouch's hold_customer_mismatch check
// reject the hold forever. And clears a prior denial stamp (Codex round-7
// P1): an explicit operator confirmation IS the "await correction" that
// stamp is waiting for.
// Mirrors customer-email-fanout's own retargets EXACTLY (Codex round-8 P2):
// a PENDING row's retarget bumps updated_at (the fanout's pending retarget
// does); a RELEASING row's never does — its updated_at is the claimant's
// lease stamp (resumeHeldFirstTouch settles only while the stamp equals its
// claim), so bumping it would orphan a live claim and park the row behind
// the stale-claim timeout. An OWNERLESS deny-stamped releasing row (the
// deny's own bump already invalidated every lease) flips back to 'pending'
// without a bump, same as the fanout; a live claim keeps its status and
// only has its target superseded.
// call_log_id is unique on this table, so at most one pending/releasing row
// can ever match — read it under the row lock the caller already holds
// (first_touch_holds FOR UPDATE) and write it with plain literal values.
async function retargetConfirmedHold(trx, callLogId, customerId, typedEmail) {
  const row = await trx('first_touch_holds')
    .where({ call_log_id: callLogId })
    .whereIn('status', ['pending', 'releasing'])
    .first('id', 'status', 'last_error');
  if (!row) return false;
  const wasDenied = row.last_error === 'email_denied_await_correction';
  const now = new Date();
  await trx('first_touch_holds')
    .where({ id: row.id })
    .update({
      held_email: typedEmail,
      customer_id: customerId || null,
      corrected_at: now,
      ...(row.status === 'pending' ? { updated_at: now } : {}),
      status: (wasDenied && row.status === 'releasing') ? 'pending' : row.status,
      last_error: wasDenied ? null : row.last_error,
    });
  return true;
}

async function confirmEmailHold(trx, holdsTable, callLogId, customerId, typedEmail) {
  if (!holdsTable) return;
  if (await retargetConfirmedHold(trx, callLogId, customerId, typedEmail)) return;
  // Pre-Step-6 window (Codex round-6 P1): no hold row exists for this call
  // yet — the disagreement card committed, but the processor's own
  // hold-ledger write for THIS run has not landed (mintEmailReviewCardsFenced
  // and recordFirstTouchHoldOwned are separate transactions in the same
  // run). Upsert the SAME zero-work correction marker
  // customer-email-fanout's own propagateCustomerEmailChange uses for
  // exactly this shape (a correction landing before Step 6) —
  // recordFirstTouchHold's own ON CONFLICT merge treats a corrected_at
  // at/after its run's start as an operator assertion and preserves this
  // held_email instead of overwriting it with the fresh, unconfirmed
  // extraction. Status 'released'/zero held flags: nothing was ever
  // actually queued to send from this marker row; the real hold-ledger
  // write flips it back to 'pending' on merge.
  await trx('first_touch_holds')
    .insert({
      call_log_id: callLogId,
      customer_id: customerId || null,
      held_email: typedEmail,
      held_drip: false,
      held_newsletter: false,
      status: 'released',
      released_at: new Date(),
      corrected_at: new Date(),
      created_at: new Date(),
      updated_at: new Date(),
    })
    .onConflict('call_log_id')
    .ignore();
  // A real row can race in between the read above and this insert
  // (recordFirstTouchHoldOwned committing concurrently) — retarget it the
  // same way, so a genuine pending/releasing row is never left uncorrected
  // just because the marker insert lost that race. An existing terminal row
  // (already sent) is left untouched either way — the insert above is then
  // ignored and nothing carries the confirmed address, which is correct: a
  // historical send is never rewritten.
  await retargetConfirmedHold(trx, callLogId, customerId, typedEmail);
}

// (b) The customer record — DELEGATED to the canonical operator writer
// (Codex round-8 P1s): it takes the customers row lock and the shared
// address key, refuses an address another account holds (decided under the
// key, before any write), writes customers.email diff-gated, and runs the
// fanout in this transaction. Its unrollbackable sends come back as
// emailSync for runDeferredEmailSyncCallbacks after commit.
async function applyCustomerEmailConfirm(trx, customerId, typedEmail) {
  const result = await require('../services/customer-email-write').applyOperatorCustomerEmail(trx, {
    customerId, email: typedEmail, source: 'triage_confirm',
  });
  if (result.outcome === 'customer_not_found') throw new ConfirmEmailRefusal('customer_not_found');
  if (result.outcome === 'email_in_use') throw new ConfirmEmailRefusal('email_in_use', result.conflict);
  return result.emailSync || null;
}

// (c) The authoritative lead: stamp its email and the email-specific
// confirmation stamp emailDisagreementConfirmed reads.
async function stampLeadEmail(trx, leadId, typedEmail) {
  await trx('leads').where({ id: leadId }).update({
    email: typedEmail, email_confirmed_at: new Date(), updated_at: new Date(),
  });
}

// (d) Stamp the evidence and resolve the card in the same request.
async function stampAndResolveConfirmedCard(trx, { id, item, livePayload, typedEmail, confirmedSource, technicianId }) {
  const confirmedPayload = {
    ...livePayload,
    confirmed_email: typedEmail,
    confirmed_by: technicianId || null,
    confirmed_at: new Date().toISOString(),
    confirmed_source: confirmedSource,
  };
  await trx('triage_items').where({ id }).update({ payload: JSON.stringify(confirmedPayload), updated_at: new Date() });
  // The customer-email fanout above resolves EVERY open email review card
  // for that customer as a side effect of the write it just made, which can
  // already include this exact card — that is success, not a conflict. But
  // the fanout's close carries no resolution_source, and the reprocess mint
  // (mintEmailReviewCardsFenced) honors a confirmation only on a card that
  // is resolved BY A HUMAN with payload.confirmed_email (Codex round-10 P2:
  // an `OPEN_STATES`-only update here was a no-op after the fanout, so a
  // reprocess reopened a card staff had just confirmed). So the card ends
  // human-resolved whoever closed it first: 'resolved' is included because
  // the version check above proved it was open when this transaction took
  // the call lock, so a resolved row here can only be the fanout's close in
  // this same transaction. The mint's predicate stays strict (human source
  // AND confirmed_email) so an auto-superseded card still never counts.
  await trx('triage_items')
    .where({ id })
    .whereIn('status', [...OPEN_STATES, 'resolved'])
    .update({
      status: 'resolved',
      resolution_source: 'human',
      resolution_note: `Email confirmed via triage read-back: ${typedEmail}`,
      assigned_to: technicianId,
      resolved_at: new Date(),
      updated_at: new Date(),
    });
  // Same call_log.review_status sync as every other card writer.
  const stillOpen = await trx('triage_items')
    .where({ call_log_id: item.call_log_id })
    .whereIn('status', OPEN_STATES)
    .count({ n: '*' })
    .first();
  await trx('call_log')
    .where({ id: item.call_log_id })
    .update({ review_status: Number(stillOpen?.n || 0) > 0 ? 'open' : 'resolved', updated_at: new Date() });
}

// Maps the transaction outcome to its early-exit response, or null when the
// confirmation succeeded and the handler should continue to the post-commit
// work (deferred email-sync callbacks + the first-touch release attempt).
function confirmEmailOutcomeResponse(outcome) {
  if (outcome === 'stale_version') {
    return { status: 409, body: { error: 'Card changed since it was displayed — reload and review the latest', code: 'STALE_CARD_VERSION' } };
  }
  if (outcome === 'lead_not_resolved') {
    return {
      status: 409,
      body: {
        error: 'Could not identify a single lead for this call — reprocess the call or link it to a customer, then confirm again.',
        code: 'LEAD_NOT_RESOLVED',
      },
    };
  }
  if (outcome === 'email_in_use') {
    return {
      status: 409,
      body: {
        error: 'That address is already on file for a customer on another account. Check the caller in Customer 360 before confirming it here.',
        code: 'EMAIL_IN_USE',
      },
    };
  }
  if (outcome === 'customer_not_found') {
    return { status: 409, body: { error: 'The customer linked to this call no longer exists or is archived — relink the call, then confirm again.', code: 'CUSTOMER_NOT_FOUND' } };
  }
  if (outcome === 'target_moved') {
    return {
      status: 409,
      body: {
        error: 'This call was relinked to a different customer while confirming — reload and confirm again.',
        code: 'CALL_RELINKED',
      },
    };
  }
  return null;
}

// Run the fanout's post-commit email callbacks (Codex round-6 P1): a held
// newsletter DOI resume and/or a moved pending-confirmation resend are
// unrollbackable sends, so propagateCustomerEmailChange defers them to the
// caller instead of firing them inside the transaction. Mirrors the
// Customer 360 edit path (admin-customers.js) exactly — same
// fire-and-forget-with-owner contract, sanitized log codes only.
function runDeferredEmailSyncCallbacks(id, emailSync) {
  if (emailSync?.heldNewsletterResume) {
    void require('../services/lead-first-touch-resume').resumeHeldNewsletterPostCommit(emailSync.heldNewsletterResume)
      .catch((err) => logger.error(`[admin-triage] deferred held-newsletter resume failed after email confirm for item ${id}: ${err.code || err.name || 'resume_failed'}`));
  }
  if (emailSync?.pendingConfirmation) {
    void require('../services/customer-email-fanout').resendPendingConfirmation(emailSync.pendingConfirmation)
      .catch((err) => logger.error(`[admin-triage] deferred DOI re-send failed after email confirm for item ${id}: ${err.code || err.name || 'resend_failed'}`));
  }
}

// Best-effort release, same discipline as transitionCore: only when no
// OTHER email card is still open for the call (a sibling's own address is
// still under separate review) and the call has a customer to release for
// (a customer-less lead has no first-touch hold to release).
async function resumeFirstTouchAfterConfirmEmail(id, item, resumeHeldFirstTouch, EMAIL_REVIEW_REASON_CODES) {
  try {
    const call = await db('call_log').where({ id: item.call_log_id }).first('customer_id');
    if (!call?.customer_id) return;
    const siblingLive = await db('triage_items')
      .where({ call_log_id: item.call_log_id })
      .whereIn('reason_code', EMAIL_REVIEW_REASON_CODES)
      .whereIn('status', OPEN_STATES)
      .first('id');
    if (!siblingLive) {
      await resumeHeldFirstTouch({ customerId: call.customer_id, callLogId: item.call_log_id, source: 'triage_confirm_email' });
    }
  } catch (resumeErr) {
    // Code/name only: a knex message embeds bound values (held_email).
    logger.warn(`[admin-triage] first-touch resume failed after email confirm for item ${id}: ${resumeErr.code || resumeErr.name || 'error'}`);
  }
}

// 'candidate' when the address is one the card offered (a disagreement
// spelling, or a plain card's held address), else 'operator_typed'.
function confirmedSourceFor(livePayload, typedEmail) {
  const candidates = Array.isArray(livePayload?.email_candidates) ? livePayload.email_candidates : [];
  if (candidates.some((c) => String(c?.value || '').trim().toLowerCase() === typedEmail)) return 'candidate';
  const heldTarget = String(livePayload?.email_release_target || '').trim().toLowerCase();
  return !livePayload?.email_disagreement && !!heldTarget && heldTarget === typedEmail ? 'candidate' : 'operator_typed';
}

// Owner 2026-10-29: every email read-back card gets the in-place "Confirm
// email" form, for an admin only, like its route. The office types the right
// address in place instead of resolving the held one or editing the customer
// record on another screen.
function flagTypedEmailConfirm(items, techRole) {
  if (techRole !== 'admin') return;
  const { EMAIL_REVIEW_REASON_CODES } = require('../services/lead-first-touch-resume');
  for (const item of items) {
    if (EMAIL_REVIEW_REASON_CODES.includes(item.reason_code)) item.email_typed_confirm = true;
  }
}

// One attempt: plan the target unlocked, then lock and revalidate
// (lockConfirmEmailScope), then write. Every refusal is thrown so the
// attempt rolls back — nothing an early exit leaves behind can commit.
async function runConfirmEmailAttempt({ id, item, typedEmail, expectedUpdatedAt, holdsTable, technicianId }) {
  const planned = await resolveConfirmTarget(db, item.call_log_id, { lock: false });
  let confirmedSource = null;
  let emailSync = null;
  await db.transaction(async (trx) => {
    const target = await lockConfirmEmailScope(trx, item.call_log_id, planned, typedEmail);
    if (holdsTable) {
      await trx('first_touch_holds').where({ call_log_id: item.call_log_id }).forUpdate().select('id');
    }
    // Version-bound like every other single-card action — the client
    // already sends expected_updated_at.
    const live = await trx('triage_items').where({ id }).first('updated_at', 'payload', 'status');
    // Still open under the call lock, too: stampAndResolveConfirmedCard
    // relies on it to tell the fanout's same-transaction close apart from a
    // card that was already closed before this request.
    if (!live || !OPEN_STATES.includes(live.status) || !expectedUpdatedAt
      || new Date(expectedUpdatedAt).getTime() !== new Date(live.updated_at).getTime()) {
      throw new ConfirmEmailRefusal('stale_version');
    }
    const livePayload = typeof live.payload === 'string'
      ? (() => { try { return JSON.parse(live.payload); } catch { return null; } })()
      : live.payload;
    confirmedSource = confirmedSourceFor(livePayload, typedEmail);

    // Codex round-7 P1: with no customer at all, the confirmation requires
    // an authoritative lead — the hold ledger is a first-touch send record,
    // not proof a lead exists to carry the confirmed address.
    if (!target.customerId && !target.leadId) throw new ConfirmEmailRefusal('lead_not_resolved');

    // (b) Canonical customer write first: its refusals (another account
    // holds the address) land before anything else is written.
    if (target.customerId) emailSync = await applyCustomerEmailConfirm(trx, target.customerId, typedEmail);
    // (c) The authoritative lead — the customer-less voicemail lead, and a
    // converted lead whose customer the canonical write just corrected.
    if (target.leadId) await stampLeadEmail(trx, target.leadId, typedEmail);
    // (a) The hold, carrying the call's OWN customer (null for a converted
    // lead whose call was never relinked — resumeHeldFirstTouch compares
    // the hold's customer to the call's).
    await confirmEmailHold(trx, holdsTable, item.call_log_id, target.callCustomerId, typedEmail);
    // (d)
    await stampAndResolveConfirmedCard(trx, { id, item, livePayload, typedEmail, confirmedSource, technicianId });
  });
  return { confirmedSource, emailSync };
}

// Bounded retry around runConfirmEmailAttempt: a ConfirmEmailRetry (the
// target moved under the call row lock) rolled its attempt back with nothing
// written, so the next attempt re-plans against the committed relink. A
// call that keeps moving ends as 'target_moved' (409 CALL_RELINKED).
async function runConfirmEmailWithRetries(args) {
  for (let attempt = 1; attempt <= CONFIRM_EMAIL_ATTEMPTS; attempt += 1) {
    try {
      return { result: await runConfirmEmailAttempt(args), outcome: null };
    } catch (err) {
      if (err instanceof ConfirmEmailRefusal) return { result: null, outcome: err.outcome };
      if (!(err instanceof ConfirmEmailRetry)) throw err;
    }
  }
  return { result: null, outcome: 'target_moved' };
}

const CUSTOMER_EMAIL_MAX_LENGTH = 150;

router.post('/:id/confirm-email', async (req, res) => {
  try {
    // Customer email writes are admin-territory, same rule as
    // apply-property-roles below: this overwrites a customer's email of
    // record and triggers token fanout + first-touch comms, so the shared
    // tech-or-admin router isn't enough here (Codex round-7 P1).
    if (req.techRole !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    const { id } = req.params;
    const { cleanValidEmailOrNull } = require('../utils/intake-normalize');
    const typedEmail = cleanValidEmailOrNull(req.body?.email);
    if (!typedEmail) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }
    // customers.email is varchar(150) (initial schema); an over-long address
    // would otherwise reach the canonical writer and surface as a generic
    // 500 from Postgres (Codex round-9 P2). Refuse it before any transaction.
    if (typedEmail.length > CUSTOMER_EMAIL_MAX_LENGTH) {
      return res.status(400).json({ error: `Email addresses are limited to ${CUSTOMER_EMAIL_MAX_LENGTH} characters.` });
    }
    const expectedUpdatedAt = req.body?.expected_updated_at || null;

    const item = await db('triage_items').where({ id }).first();
    if (!item) return res.status(404).json({ error: 'Triage item not found' });
    if (!OPEN_STATES.includes(item.status)) {
      return res.status(409).json({ error: `Item already ${item.status}` });
    }
    const { EMAIL_REVIEW_REASON_CODES, resumeHeldFirstTouch } = require('../services/lead-first-touch-resume');
    if (!EMAIL_REVIEW_REASON_CODES.includes(item.reason_code)) {
      return res.status(400).json({ error: 'This card is not an email read-back card.' });
    }

    const holdsTable = await db.schema.hasTable('first_touch_holds');
    const { result, outcome } = await runConfirmEmailWithRetries({
      id, item, typedEmail, expectedUpdatedAt, holdsTable, technicianId: req.technicianId,
    });
    const outcomeResponse = confirmEmailOutcomeResponse(outcome);
    if (outcomeResponse) return res.status(outcomeResponse.status).json(outcomeResponse.body);

    runDeferredEmailSyncCallbacks(id, result.emailSync);
    await resumeFirstTouchAfterConfirmEmail(id, item, resumeHeldFirstTouch, EMAIL_REVIEW_REASON_CODES);

    return res.json({ ok: true, id, status: 'resolved', confirmed_email: typedEmail, confirmed_source: result.confirmedSource });
  } catch (err) {
    // Code/name only: a knex message embeds the bound payload, which can
    // carry the confirmed address.
    logger.error(`[admin-triage] confirm-email failed: ${err.code || err.name || 'error'}`);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to confirm email' });
  }
});

// POST /api/admin/triage/:id/apply-property-roles   {}
// One-click apply for a property_role_confirm card: executes the parked
// property-role proposals (occupancy changes, a primary-residence flip with
// visit pinning + mirror re-sync) inside one transaction and resolves the
// card. Proposals are re-validated against CURRENT rows — anything stale is
// skipped and reported, never guessed at. No customer communications fire from
// these writes.
router.post('/:id/apply-property-roles', async (req, res) => {
  try {
    // Property writes are admin-territory (admin-customers property routes
    // are requireAdmin) — the shared triage router is tech-or-admin.
    if (req.techRole !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid card id' });
    const smsCard = await db('triage_items').where({ id: req.params.id }).first('sms_log_id');
    if (smsCard?.sms_log_id) {
      try {
        const result = await require('../services/sms-additional-properties').applyAdditionalProperties({
          id: req.params.id, actorId: req.technicianId, expectedUpdatedAt: req.body?.expected_updated_at,
          sameResponsibility: req.body?.same_responsibility, addresses: req.body?.addresses,
        });
        return res.json(result);
      } catch (error) { if (error.status) return res.status(error.status).json({ error: error.message }); throw error; }
    }
    const { REASON_CODE, applyPropertyRoleProposals } = require('../services/property-role-proposals');
    const item = await db('triage_items').where({ id: req.params.id }).first();
    if (!item) return res.status(404).json({ error: 'Triage item not found' });
    if (item.reason_code !== REASON_CODE) {
      return res.status(400).json({ error: 'Not a property-role card' });
    }
    if (!OPEN_STATES.includes(item.status)) {
      return res.status(409).json({ error: `Item already ${item.status}` });
    }

    let outcome;
    await db.transaction(async (trx) => {
      // Lock ORDER: customers row FIRST, then the call advisory lock (codex
      // #3418 r7). The Customer 360 PATCH holds the customer row lock while
      // its email fanout takes lockTriageCall for the customer's calls —
      // taking the call lock first here is the AB-BA half of that deadlock.
      // The card's customer never changes across refreshes (staging always
      // derives it from the same call), so the pre-lock read's customer_id
      // is safe to lock on; the post-lock re-read verifies it anyway.
      const prePayload = typeof item.payload === 'string' ? JSON.parse(item.payload) : (item.payload || {});
      const preCustomerId = prePayload.customer_id || null;
      if (preCustomerId) {
        // Property-preferences advisory lock FIRST (global order: prefs
        // advisory → comms → customers row) — the primary-property flip
        // reaches markSprinklerSettingsMoved's advisory lock, and taking
        // the row first deadlocked against executeMerge / address saves
        // (codex #3565 gh-r39).
        await trx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['property-preferences', String(preCustomerId)],
        );
        // Comms lock BEFORE the customers row (its documented order —
        // codex #3418 r11): every scheduled_services INSERT holds it, so
        // the flip's visit pin serializes with appointment creators and
        // the recurring auto-extension.
        await require('../utils/customer-comms-lock').lockCustomerComms(trx, preCustomerId);
        await trx('customers').where({ id: preCustomerId }).forUpdate().first();
      }
      await lockTriageCall(trx, item.call_log_id);
      // Re-read the card UNDER the lock (codex #3418 r2): a force-reprocess
      // merges refreshed proposals into the open card, and the pre-lock read
      // could otherwise apply a superseded payload and then resolve the
      // newer card.
      const live = await trx('triage_items').where({ id: item.id }).first();
      if (!live || !OPEN_STATES.includes(live.status)) {
        const lost = new Error('card resolved concurrently');
        lost.conflict = true;
        throw lost;
      }
      const payload = typeof live.payload === 'string' ? JSON.parse(live.payload) : (live.payload || {});
      const proposals = Array.isArray(payload.property_role_proposals) ? payload.property_role_proposals : [];
      const customerId = payload.customer_id || null;
      if (customerId !== preCustomerId) {
        // Never proceed holding the WRONG customer's lock — surface as a
        // concurrent-refresh conflict and let the reviewer re-click.
        const lost = new Error('card customer changed concurrently');
        lost.conflict = true;
        throw lost;
      }
      // A customer-dedupe merge repoints call_log.customer_id and the
      // property rows to the WINNER while this card's payload keeps the
      // loser id (codex #3418 r14) — applying under the stale id would
      // find none of the moved rows, skip every proposal, and still
      // resolve the card. Surface as a conflict (card stays open) so a
      // reprocess can re-stage against the merged profile.
      const liveCall = item.call_log_id
        ? await trx('call_log').where({ id: item.call_log_id }).first('customer_id')
        : null;
      if (liveCall && liveCall.customer_id && String(liveCall.customer_id) !== String(customerId)) {
        const lost = new Error('card customer was merged — proposals need re-staging');
        lost.conflict = true;
        throw lost;
      }
      // Version binding (codex #3418 r17): a force-reprocess merges a
      // REFRESHED payload into this same open row, so the click must be
      // bound to the proposal version the admin actually saw — the card's
      // updated_at as the list served it. Required (the lane is dark; no
      // legacy clients): mismatch or absence = 409, card stays open, the
      // reviewer reloads and re-reads the current proposals.
      const expectedUpdatedAt = req.body?.expected_updated_at || null;
      if (!expectedUpdatedAt
        || new Date(expectedUpdatedAt).getTime() !== new Date(live.updated_at).getTime()) {
        const lost = new Error('card proposals changed since they were displayed — reload and review the latest');
        lost.conflict = true;
        throw lost;
      }
      if (!customerId || !proposals.length) {
        const empty = new Error('no applicable proposals');
        empty.noProposals = true;
        throw empty;
      }
      outcome = await applyPropertyRoleProposals(trx, { customerId, proposals });
      // Applied-count zero means every proposal went stale — still resolve
      // (nothing left to confirm) but say so in the note.
      const updated = await trx('triage_items')
        .where({ id: item.id })
        .whereIn('status', OPEN_STATES)
        .update({
          status: 'resolved',
          resolution_note: `Property roles applied (${outcome.applied} applied, ${outcome.skipped} skipped)`,
          resolution_source: 'human',
          assigned_to: req.technicianId,
          resolved_at: new Date(),
          updated_at: new Date(),
        });
      if (updated === 0) {
        const lost = new Error('card resolved concurrently');
        lost.conflict = true;
        throw lost;
      }
      // The second_service_address advisory raised for this SAME call is
      // the same decision (codex #3418 r25): the property addition's roles
      // were just reviewed and applied, so retire the sibling atomically
      // instead of forcing the office to review the addition twice (it
      // would also hold call_log.review_status open forever).
      // Only when the role review covered EVERY stated address (codex
      // #3418 r30): an unmatched/incomplete additional address still
      // needs the office's eyes — retiring the call-wide address card
      // would hide it. Absent field (older payloads) = NOT proven.
      if (item.call_log_id && payload.property_role_unmatched === 0) {
        await trx('triage_items')
          .where({ call_log_id: item.call_log_id, reason_code: 'second_service_address' })
          .whereIn('status', OPEN_STATES)
          .update({
            status: 'resolved',
            resolution_note: 'Superseded — property roles reviewed and applied from the property_role_confirm card.',
            resolution_source: 'human',
            resolved_at: new Date(),
            updated_at: new Date(),
          });
      }
      // Same call_log.review_status bookkeeping as transitionCore — inside
      // the locked transaction so the remaining-open count can't race.
      if (item.call_log_id) {
        const stillOpen = await trx('triage_items')
          .where({ call_log_id: item.call_log_id })
          .whereIn('status', OPEN_STATES)
          .count('* as n')
          .first();
        const remaining = parseInt(stillOpen?.n || 0, 10);
        await trx('call_log')
          .where({ id: item.call_log_id })
          .update({ review_status: remaining > 0 ? 'open' : 'resolved', updated_at: new Date() });
      }
    });
    return res.json({ ok: true, ...outcome });
  } catch (err) {
    if (err.code === 'property_busy') return res.status(409).json({ error: err.message, code: err.code });
    if (err.conflict) return res.status(409).json({ error: err.message || 'Item changed concurrently' });
    if (err.noProposals) return res.status(400).json({ error: 'Card carries no applicable proposals' });
    logger.error(`[admin-triage] apply-property-roles failed: ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to apply property roles' });
  }
});

// What a secondary_contact_captured card lets the office file as a note: a card
// that names exactly ONE person, who is not a message recipient. The entry list
// is the one the card shows: the singleton plus secondary_contacts after its
// first entry (entry 0 is the raw V2 mirror of the singleton, never written).
// Anything more, a contact the slot writer owns (wants_notifications, an
// on-site opt-in candidate) or a missing name/phone/email is refused whole, so
// a card is never closed over a party that was not filed. The list route
// stamps the verdict on each card (can_save_contact_note) for the screen.
function stampSaveContactNote(items) {
  for (const item of items) {
    if (item.reason_code !== 'secondary_contact_captured') continue;
    const payload = typeof item.payload === 'string' ? (() => { try { return JSON.parse(item.payload); } catch { return null; } })() : item.payload;
    item.can_save_contact_note = !secondContactNote(payload).refusal;
  }
}

function secondContactNote(payload) {
  const { isImpossibleNanpPhone } = require('../utils/phone');
  const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const c = payload?.secondary_contact;
  const more = Array.isArray(payload?.secondary_contacts) ? payload.secondary_contacts.slice(1).filter(Boolean) : [];
  if (!c || typeof c !== 'object') return { refusal: 'Card names no contact' };
  if (more.length || payload.other_parties_mentioned === true) {
    return { refusal: 'Card names more than one person — add them to the customer by hand' };
  }
  if (['wants_notifications', 'wants_appointment_texts', 'on_site', 'is_billing_party'].some((flag) => c[flag] === true)) {
    return { refusal: 'This person gets messages, is on site or pays the bill — they are not a plain note' };
  }
  const name = oneLine(c.name_full || [c.first_name, c.last_name].filter(Boolean).join(' '));
  const rawPhone = oneLine(c.phone || c.phone_e164);
  // A phone no NANP line can have is dropped, like the slot writer does.
  const phone = rawPhone && !isImpossibleNanpPhone(rawPhone) ? rawPhone : '';
  const email = oneLine(c.email);
  if (!name || (!phone && !email)) return { refusal: 'Card names no contact with a name and a phone or email' };
  const role = oneLine(c.role).toLowerCase().replace(/_/g, ' ');
  const who = ['', 'unknown'].includes(role) ? name : `${name} (${role})`;
  const notes = oneLine(c.notes);
  return { line: `Contact named on call (not a message recipient): ${[who, phone, email].filter(Boolean).join(' · ')}.${notes ? ` ${notes}` : ''}`.slice(0, 500) };
}

// POST /api/admin/triage/:id/save-contact-note   { expected_updated_at }
// One tap on a secondary_contact_captured card: files the one person it names
// as a dated line in the linked customer's crm_notes (the notes Customer 360
// shows and edits) and resolves the card. A PURE internal note — it never
// touches the service-contact slots, the customer's own phone/email or any
// consent column, and sends nothing; the pipeline's slot write
// (persistCallSecondaryContact) stays the only path that makes a named person
// a message recipient. Idempotent: a line already in the notes is not added
// twice. Settled through transitionCore with requireVersion, so a card a
// reprocess refreshed since it was displayed is a 409.
//
// LOCK ORDER as apply-property-roles / the Customer 360 PATCH: customers row
// FIRST, then (inside transitionCore) the call advisory lock, then the
// call_log row. The call_log row lock is the relink fence: the relink
// (admin-call-recordings PUT /calls/:id/customer) updates call_log without the
// call advisory lock, but it must wait on this row, and a relink that
// committed before it is seen as a changed customer_id and 409s.
router.post('/:id/save-contact-note', async (req, res) => {
  try {
    // Customer notes are admin-territory, like the property-role apply.
    if (req.techRole !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid card id' });
    const item = await db('triage_items').where({ id: req.params.id }).first();
    if (!item) return res.status(404).json({ error: 'Triage item not found' });
    if (!OPEN_STATES.includes(item.status)) {
      return res.status(409).json({ error: `Item already ${item.status}` });
    }
    if (item.reason_code !== 'secondary_contact_captured') {
      return res.status(400).json({ error: 'Not a second-contact card' });
    }
    if (!item.call_log_id) return res.status(409).json({ error: 'This card has no call to take a customer from' });
    const parsed = (row) => (typeof row.payload === 'string' ? (() => { try { return JSON.parse(row.payload); } catch { return null; } })() : row.payload);
    const early = secondContactNote(parsed(item));
    if (early.refusal) return res.status(400).json({ error: early.refusal });

    let result;
    await db.transaction(async (trx) => {
      const call = await trx('call_log').where({ id: item.call_log_id }).first('customer_id', 'created_at');
      const customer = call?.customer_id
        ? await trx('customers').where({ id: call.customer_id }).whereNull('deleted_at').forUpdate().first('id', 'crm_notes')
        : null;
      if (!customer) {
        throw Object.assign(new Error('This call has no linked customer — link the call to a customer first'), { noCustomer: true });
      }
      result = await transitionCore({
        id: item.id, nextStatus: 'resolved', note: 'contact saved to customer notes', assignedTo: req.technicianId,
        expectedUpdatedAt: req.body?.expected_updated_at || null, conn: trx, requireVersion: true,
        beforeTransition: async (t) => {
          const live = await t('call_log').where({ id: item.call_log_id }).forUpdate().first('customer_id');
          if (!live || String(live.customer_id) !== String(customer.id)) {
            throw Object.assign(new Error('the call was relinked to another customer — reload and retry'), { conflict: true });
          }
        },
        afterTransition: async (t) => {
          // The LIVE payload, under the locks: transitionCore already proved it is the version displayed.
          const livePayload = parsed(await t('triage_items').where({ id: item.id }).first('payload'));
          const { line, refusal } = secondContactNote(livePayload);
          if (refusal) throw Object.assign(new Error(refusal), { refused: true });
          // The call's Eastern day: an evening call is already the next day in UTC.
          const callDay = require('../utils/datetime-et').etDateString(new Date(call.created_at));
          const notes = require('../services/call-profile-enrichment').appendWithProvenance(customer.crm_notes, line, callDay, '\n\n');
          // crm_notes only — no slot, phone/email or consent column.
          if (notes !== customer.crm_notes) await t('customers').where({ id: customer.id }).update({ crm_notes: notes, updated_at: new Date() });
          // Ids only: the contact's name, phone and email stay out of logs.
          logger.info(`[admin-triage] save-contact-note card=${item.id} customer=${customer.id}`);
        },
      });
    });
    return sendTransitionResult(res, result, item.id, 'resolved');
  } catch (err) {
    if (err.noCustomer || err.conflict) return res.status(409).json({ error: err.message });
    if (err.refused) return res.status(400).json({ error: err.message });
    // Code/name only: a knex message embeds the bound note text.
    logger.error(`[admin-triage] save-contact-note failed: ${err.code || err.name || 'error'}`);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to save contact note' });
  }
});

// The two actions on a family_account_candidates card. The server decides which
// cards offer them (open, to an admin), so the screen holds no second copy of the rule.
// Attach as contact: only the stated_address_on_account basis (it alone carries the caller's name, number and role).
// New customer: every basis that holds the pass back from creating the customer, i.e. all but the callback voicemail one.
function parseCardPayload(row) {
  return typeof row.payload === 'string' ? (() => { try { return JSON.parse(row.payload); } catch { return null; } })() : row.payload;
}
const cardOffersAttach = (p) => p?.match_basis === 'stated_address_on_account' && Boolean(p.caller_first_name && p.contact_phone);
function stampFamilyCardActions(items, isAdmin = false) {
  if (!isAdmin) return;
  for (const item of items.filter((i) => i.reason_code === 'family_account_candidates' && OPEN_STATES.includes(i.status))) {
    const payload = parseCardPayload(item);
    item.can_new_customer = payload?.match_basis !== 'callback_spoken_number';
    item.can_attach_contact = cardOffersAttach(payload);
  }
}

// GATE_CALL_PREPAY_CHOICE: what the one-tap "Accept as annual prepay" on a call_prepay_choice card can do RIGHT NOW, read live (the
// estimate may have been accepted, or the visit moved, since the card was filed): { can_accept, amount, message }. The server decides, so
// the screen holds no second copy of the eligibility rule. A failed read offers nothing.
async function stampCallPrepayActions(items, isAdmin = false) {
  if (!isAdmin || !require('../config/feature-gates').callPrepayChoiceLive()) return;
  const cards = items.filter((i) => i.reason_code === 'call_prepay_choice' && OPEN_STATES.includes(i.status));
  if (!cards.length) return;
  const { evaluateCallPrepay, previewTokenOf } = require('../services/call-prepay-choice');
  for (const item of cards) {
    try {
      const payload = parseCardPayload(item) || {};
      const ev = await evaluateCallPrepay({ callLogId: item.call_log_id, customerId: payload.customer_id || item.customer_id, estimateId: payload.estimate_id || null });
      item.call_prepay = ev.ok
        ? {
          can_accept: true, amount: ev.amount, preview_token: previewTokenOf(ev), message: null,
          // The plan the token covers, from the same read: the card shows these, not the facts it was filed with.
          plan: {
            service_type: ev.coverage.coverageServiceType, cadence: ev.coverage.coverageCadence,
            covered_visits: ev.coverage.coverageVisitCount, first_visit_date: ev.termStart,
          },
        }
        : { can_accept: false, amount: payload.invoice_total ?? null, message: ev.message };
    } catch (err) {
      logger.warn(`[admin-triage] call prepay read failed for card ${item.id}: ${err.code || err.name || 'error'}`);
      item.call_prepay = { can_accept: false, amount: null, message: 'The estimate could not be read just now. Reload and try again.' };
    }
  }
}

// GATE_CALL_PHONE_YES_ACCEPT: the list only marks the open call_phone_yes cards whose one tap ("Accept as pay per
// application") an admin can use, with no reads. Each card reads what its tap can do RIGHT NOW when it shows
// (GET /:id/call-phone-yes, below), so open phone-yes cards never slow the rest of the inbox.
function stampCallPhoneYesActions(items, isAdmin = false) {
  if (!isAdmin || require('../config/feature-gates').callPhoneYesAcceptLive?.() !== true) return;
  for (const item of items) {
    if (item.reason_code === 'call_phone_yes' && OPEN_STATES.includes(item.status)) item.call_phone_yes_tap = true;
  }
}

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const must = (ok, status, message, code) => { if (!ok) throw httpError(status, message, code); };

// What the Attach slot write can answer instead of filing the caller: [status, message].
const ATTACH_REFUSALS = {
  skipped_slots_full: [409, 'All three contact slots on this account are full. Free one on the customer, then try again. Nothing was changed.'],
  skipped_phone_belongs_to_other_customer: [409, 'That number belongs to another customer. Nothing was changed.'],
  skipped_slot_race: [409, 'The account changed while saving. Reload the card and try again.'],
  skipped_no_customer: [409, 'That customer was not found.'],
};

// Loads the open family_account_candidates card both actions act on, with its parsed payload and call, or throws the
// refusal. The same checks for both actions: admin, a UUID, an open card, the version the screen showed, a call
// no pass is working.
async function loadFamilyCardForAction(req) {
  must(req.techRole === 'admin', 403, 'Admin access required');
  must(UUID_RE.test(req.params.id), 400, 'Invalid card id');
  const item = await db('triage_items').where({ id: req.params.id }).first();
  must(item, 404, 'Triage item not found');
  must(OPEN_STATES.includes(item.status), 409, `Item already ${item.status}`);
  must(item.reason_code === 'family_account_candidates' && item.call_log_id, 400, 'Not an account-match card');
  must(req.body?.expected_updated_at && new Date(req.body.expected_updated_at).getTime() === new Date(item.updated_at).getTime(),
    409, 'Card changed since it was displayed — reload and review the latest', 'STALE_CARD_VERSION');
  const call = await db('call_log').where({ id: item.call_log_id }).first('id', 'customer_id', 'twilio_call_sid', 'direction', 'from_phone', 'to_phone', 'call_summary', 'processing_status');
  must(call, 404, 'Call not found');
  must(call.processing_status !== 'processing', 409, 'A pass is still working this call. Try again once it finishes.', 'already_processing');
  return { item, payload: parseCardPayload(item) || {}, call };
}

// One route shell for both actions: the shared card load, and one answer for every refusal the checks throw.
const familyCardRoute = (name, run) => async (req, res) => {
  try {
    const card = await loadFamilyCardForAction(req);
    return await run(req, res, card);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    logger.error(`[admin-triage] ${name} failed: ${err.code || err.name || 'error'}`);
    return res.status(500).json({ error: `Failed to ${name}` });
  }
};

// POST /api/admin/triage/:id/attach-contact   { customer_id, role?, expected_updated_at }
// Attach as contact (stated_address_on_account cards): files the caller (name, number,
// role from the card) in the FIRST FREE service-contact slot of the chosen listed account and relinks the call to that
// account by the shared call relink (services/call-customer-relink), then resolves the card. The slot is written by the
// pipeline's one slot writer (persistCallSecondaryContact, operatorAttach): never overwrites a slot (all three full = 409,
// nothing changes), keeps the account's consent stamp and holds the new number out of every text until that person's own
// YES (recipient-optin), and never sends or starts an opt-in. Admin only.
// IDENTITY vs TEXTING (owner 2026-10-24): tapping Attach is the office's confirmation that this person belongs to the
// account, so their NEXT call links to it (that is how the duplicate stops). The confirmation is recorded on the slot
// (service_preferences.office_confirmed_slot_phones: who and when) and the call-identity reader keys on it; texting
// consent stays separate and unset.
// ONE transaction: the slot write, the relink and the version-checked card transition commit together or not at all.
// LOCK ORDER as save-contact-note: customers row, then the call advisory lock, then the call_log row.
router.post('/:id/attach-contact', familyCardRoute('attach the contact', async (req, res, { item, payload, call }) => {
  const customerId = String(req.body.customer_id || '');
  const { ATTACH_ROLES } = require('../services/call-family-name-link');
  const role = String(req.body.role || payload.caller_role || 'other').trim().toLowerCase();
  must(cardOffersAttach(payload), 400, 'This card carries no caller to attach');
  must([].concat(payload.customer_ids).map(String).includes(customerId), 400, 'Pick one of the accounts listed on the card');
  must(ATTACH_ROLES.includes(role), 400, 'Unknown role');
  must(!call.customer_id || String(call.customer_id) === customerId, 409, 'This call is already linked to another customer — unlink it first');
  let slot;
  let result;
  await db.transaction(async (trx) => {
    const customer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forUpdate().first('id');
    must(customer, 409, 'That customer is no longer live — reload the card');
    result = await transitionCore({
      id: item.id, nextStatus: 'resolved', note: 'caller attached as a contact; call linked', assignedTo: req.technicianId,
      expectedUpdatedAt: req.body.expected_updated_at, conn: trx, requireVersion: true,
      beforeTransition: async (t) => {
        const liveCall = await t('call_log').where({ id: call.id }).forUpdate().first('customer_id', 'processing_status');
        must(liveCall && liveCall.processing_status !== 'processing' && [null, customerId].includes(liveCall.customer_id && String(liveCall.customer_id)),
          409, 'The call changed while saving — reload the card and try again');
      },
      // Under the locks and after the version check: a loser of a race (another admin, a refresh, New customer) files
      // nothing, and a refusal below rolls the whole attach back.
      afterTransition: async (t) => {
        slot = await require('../services/call-recording-processor').persistCallSecondaryContact(customerId, {
          first_name: payload.caller_first_name, last_name: payload.caller_last_name || null, phone: payload.contact_phone, role,
        }, { operatorAttach: true, keepConsentStamp: true, officeConfirmedBy: req.technicianId || 'admin', conn: t });
        const [status, message] = /^(written|skipped_phone_on_record)/.test(slot) ? [200] : ATTACH_REFUSALS[slot] || [400, 'The caller could not be filed as a contact'];
        must(status === 200, status, message, slot);
        const override = { customer_id: customerId, previous_customer_id: call.customer_id || null, by: req.technicianId || null, at: new Date().toISOString() };
        const moved = await require('../services/call-customer-relink').relinkCallCustomerTx(t, call, customerId, override);
        must(moved && !moved.notFound, 409, 'The call could not be linked — reload the card and try again');
      },
    });
  });
  if (result.outcome !== 'ok') return sendTransitionResult(res, result, item.id, 'resolved');
  const after = await require('../services/call-customer-relink').afterCallRelink(call, customerId);
  // Ids only: the contact's name and number stay out of logs.
  logger.info(`[admin-triage] attach-contact card=${item.id} customer=${customerId} call=${call.id} slot=${slot}`);
  return res.json({ ok: true, id: item.id, status: 'resolved', slot: slot === 'written' ? 'filed' : 'already_on_account', warnings: after.warnings });
}));

// POST /api/admin/triage/:id/new-customer   { expected_updated_at }
// New customer: the office says the caller is not the account's household. The card is
// closed by a person (resolution_source human, which a reprocess never refiles over) and the call is reprocessed the
// way the Reprocess button does, so the pass creates the customer the old way. The answer says whether the pass ran and
// whether it left the call with a customer (a skipped or failed pass, or a pass with nothing to create one from, leaves
// the card closed and the office to reprocess or add the customer). Admin only; only on a call with no customer.
router.post('/:id/new-customer', familyCardRoute('start the new customer', async (req, res, { item, payload, call }) => {
  must(payload.match_basis !== 'callback_spoken_number', 400, 'This card does not hold a new customer');
  must(!call.customer_id, 409, 'This call already has a customer');
  must(call.twilio_call_sid, 409, 'This call has no recording to reprocess');
  const result = await transitionCore({
    id: item.id, nextStatus: 'resolved', note: 'new customer chosen; call reprocessed', assignedTo: req.technicianId,
    expectedUpdatedAt: req.body.expected_updated_at, requireVersion: true,
  });
  if (result.outcome !== 'ok') return sendTransitionResult(res, result, item.id, 'resolved');
  const out = await require('../services/call-recording-processor').processRecording(call.twilio_call_sid, { force: true, operator: true })
    .catch((procErr) => {
      logger.warn(`[admin-triage] new-customer reprocess failed for card ${item.id}: ${procErr.code || procErr.name || 'error'}`);
      return { success: false, error: 'failed' };
    });
  // A pass that skipped or failed (a blocked claim, a rejected transcription, a failed extraction) created nobody.
  const started = !out.skipped && out.success !== false;
  const created = Boolean((await db('call_log').where({ id: call.id }).first('customer_id'))?.customer_id);
  logger.info(`[admin-triage] new-customer card=${item.id} call=${call.id} started=${started} customer=${created}`);
  return res.json({ ok: true, id: item.id, status: 'resolved', reprocess: { started, customer_created: created, reason: started ? null : [out.reason, out.error, 'not_completed'].find(Boolean) } });
}));

// POST /api/admin/triage/:id/accept-call-prepay   { expected_updated_at, preview_token }
// Accept as annual prepay (GATE_CALL_PREPAY_CHOICE, call_prepay_choice cards): the caller chose annual prepay on a call the pipeline booked.
// Runs the SAME accept the New appointment form runs for "Billing on acceptance: Annual prepay" (markEstimateManuallyAccepted, billingTerm
// prepay_annual, the term anchored to the booked visit, coverage from the booked series), links the booked visits to the estimate, then
// resolves the card. It creates a DRAFT annual prepay invoice and a payment-pending term: the invoice is NOT sent and the customer gets
// no message (termite estimates, whose accept can send the termite notice and agreement, get no card). Every refusal is a plain
// message and changes nothing (estimate already accepted, no longer eligible, visit gone, customer
// changed). Admin only; the version the screen showed must still be the card's (409 otherwise).
router.post('/:id/accept-call-prepay', requireAdmin, async (req, res) => {
  try {
    must(require('../config/feature-gates').callPrepayChoiceLive(), 404, 'Not found');
    must(UUID_RE.test(req.params.id), 400, 'Invalid card id');
    const item = await db('triage_items').where({ id: req.params.id }).first();
    must(item, 404, 'Triage item not found');
    must(OPEN_STATES.includes(item.status), 409, `Item already ${item.status}`);
    must(item.reason_code === 'call_prepay_choice' && item.call_log_id, 400, 'Not an annual-prepay card');
    must(req.body?.expected_updated_at && new Date(req.body.expected_updated_at).getTime() === new Date(item.updated_at).getTime(),
      409, 'Card changed since it was displayed — reload and review the latest', 'STALE_CARD_VERSION');
    const out = await require('../services/call-prepay-choice').acceptCallPrepayChoice({
      item, adminUserId: req.technicianId || null, previewToken: typeof req.body?.preview_token === 'string' ? req.body.preview_token : null,
    });
    if (!out.ok) return res.status(409).json({ error: out.message, code: out.reason });
    // The accept is done: close the card. Another admin who closed it first leaves it closed, and the answer still says the accept ran.
    const result = await transitionCore({
      id: item.id, nextStatus: 'resolved', note: 'accepted as annual prepay', assignedTo: req.technicianId, expectedUpdatedAt: req.body.expected_updated_at,
    }).catch((e) => {
      logger.warn(`[admin-triage] accept-call-prepay card ${item.id} not closed after the accept: ${e.code || e.name || 'error'}`);
      return { outcome: 'not_closed' };
    });
    logger.info(`[admin-triage] accept-call-prepay card=${item.id} call=${item.call_log_id} invoice=${out.invoiceId || 'none'} card_closed=${result.outcome === 'ok'}`);
    return res.json({ ok: true, id: item.id, status: result.outcome === 'ok' ? 'resolved' : item.status, invoice_id: out.invoiceId, amount: out.amount, warnings: out.warnings });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    // Code/name only: a knex message embeds bound values.
    logger.error(`[admin-triage] accept-call-prepay failed: ${err.code || err.name || 'error'}`);
    return res.status(500).json({ error: 'Failed to accept as annual prepay' });
  }
});

// GET /api/admin/triage/:id/call-phone-yes
// What the tap on one open call_phone_yes card can do right now (GATE_CALL_PHONE_YES_ACCEPT, admin only), read live:
// { can_accept, preview_token, estimate_id, visit_id, visit_date, message }. The card asks when it shows; the accept
// below checks everything again.
router.get('/:id/call-phone-yes', requireAdmin, async (req, res) => {
  try {
    must(require('../config/feature-gates').callPhoneYesAcceptLive?.() === true, 404, 'Not found');
    must(UUID_RE.test(req.params.id), 400, 'Invalid card id');
    const item = await db('triage_items').where({ id: req.params.id }).first();
    must(item, 404, 'Triage item not found');
    must(item.reason_code === 'call_phone_yes' && item.call_log_id, 400, 'Not a phone-yes card');
    if (!OPEN_STATES.includes(item.status)) return res.json({ can_accept: false, preview_token: null, message: null });
    try {
      return res.json(await require('../services/call-phone-yes-accept').tapStateOf(item));
    } catch (err) {
      logger.warn(`[admin-triage] phone-yes tap read failed for card ${item.id}: ${err.code || err.name || 'error'}`);
      return res.json({ can_accept: false, preview_token: null, message: 'The estimate could not be read just now. Reload and try again.' });
    }
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    logger.error(`[admin-triage] call-phone-yes read failed: ${err.code || err.name || 'error'}`);
    return res.status(500).json({ error: 'Failed to read the card' });
  }
});

// POST /api/admin/triage/:id/settle-number   { action: 'confirm' | 'unlink', expected_updated_at }
// Confirm number / Remove number on a new_number_booking card (call-new-number-booking.js settleNumberFromCard).
router.post('/:id/settle-number', requireAdmin, async (req, res, next) => {
  const { action, expected_updated_at: expectedUpdatedAt } = req.body || {};
  if (!UUID_RE.test(req.params.id) || !['confirm', 'unlink'].includes(action) || !expectedUpdatedAt) return res.status(400).json({ error: 'Card, action and card version are required' });
  try {
    const out = await require('../services/call-new-number-booking').settleNumberFromCard(db, { cardId: req.params.id, action, expectedUpdatedAt, actorId: req.technicianId || 'admin' });
    return res.status(out.status || 200).json(out);
  } catch (err) { return next(err); }
});

// POST /api/admin/triage/:id/accept-call-phone-yes   { expected_updated_at, preview_token }
// Accept as pay per application (GATE_CALL_PHONE_YES_ACCEPT, call_phone_yes cards): the call booked a pest visit while the
// customer had an open estimate. Runs the office's own accept (markEstimateManuallyAccepted, standard billing, as Mark
// accepted does), links the visit the call booked to the estimate inside it so the plan is booked from that visit, prices
// the plan's visits at the per-visit amount, and resolves the card in the same transaction. The customer gets what Mark
// accepted sends (the membership email), nothing more. Every refusal is a plain message and changes nothing. Admin only;
// the version the screen showed must still be the card's (409 otherwise), checked here and again under the card's lock.
router.post('/:id/accept-call-phone-yes', requireAdmin, async (req, res) => {
  try {
    must(require('../config/feature-gates').callPhoneYesAcceptLive?.() === true, 404, 'Not found');
    must(UUID_RE.test(req.params.id), 400, 'Invalid card id');
    const item = await db('triage_items').where({ id: req.params.id }).first();
    must(item, 404, 'Triage item not found');
    must(OPEN_STATES.includes(item.status), 409, `Item already ${item.status}`);
    must(item.reason_code === 'call_phone_yes' && item.call_log_id, 400, 'Not a phone-yes card');
    must(req.body?.expected_updated_at && new Date(req.body.expected_updated_at).getTime() === new Date(item.updated_at).getTime(),
      409, 'Card changed since it was displayed — reload and review the latest', 'STALE_CARD_VERSION');
    const out = await require('../services/call-phone-yes-accept').acceptPhoneYesCard({
      item,
      adminUserId: req.technicianId || null,
      previewToken: typeof req.body?.preview_token === 'string' ? req.body.preview_token : null,
      expectedUpdatedAt: req.body.expected_updated_at,
      // The card's own Resolve, inside the accept's transaction (a savepoint): a card another admin closed or changed since
      // this screen loaded rolls the whole accept back, so no plan starts from a card that is no longer open.
      resolveCard: async (trx) => (await transitionCore({
        id: item.id, nextStatus: 'resolved', note: 'accepted as pay per application', assignedTo: req.technicianId,
        expectedUpdatedAt: req.body.expected_updated_at, requireVersion: true, conn: trx,
      })).outcome,
    });
    if (!out.ok) return res.status(409).json({ error: out.message, code: out.reason });
    // How long the card waited for a person: the measure the later automatic step is judged on.
    const openMinutes = Math.round((Date.now() - new Date(item.created_at).getTime()) / 60000);
    logger.info(`[admin-triage] accept-call-phone-yes card=${item.id} call=${item.call_log_id} estimate=${out.estimateId} plan_visits=${out.seriesIds.length} card_open_min=${openMinutes}`);
    return res.json({
      ok: true, id: item.id, status: 'resolved', estimate_id: out.estimateId, visit_id: out.visitId,
      plan_visits: out.seriesIds.length, amount: out.amount, warnings: out.warnings,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    // Code/name only: a knex message embeds bound values.
    logger.error(`[admin-triage] accept-call-phone-yes failed: ${err.code || err.name || 'error'}`);
    return res.status(500).json({ error: 'Failed to accept as pay per application' });
  }
});

// Is the customer's LIVE address one of the two premises the reviewer
// compared (the office adopted the caller's number, or the on-file line
// was retyped)? Street line, unit (explicit or embedded) and locality all
// have to agree; a customer moved to a third property, or a call relinked
// to another customer, must not retarget the confirmed ask (codex r16-r19).
function liveAddressIsReviewedPremise(payload, liveOnFile) {
  const { sameHouseNumberStreet } = require('../services/call-triage-flags');
  const { unitKey } = require('../services/customer-properties');
  const { splitStreetLineUnit } = require('../utils/address-normalizer');
  const zip5 = (v) => (String(v || '').match(/\d{5}/) || [''])[0];
  const cityKey = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
  const liveLine = String(liveOnFile?.address_line1 || '').trim();
  if (!liveLine) return false;
  // Unit-first legacy lines ("Apt 4, 1260 Main St") peel through the same
  // parser the detector uses (codex r23 P1).
  const { splitUnitFirstLine } = require('../utils/address-normalizer');
  const unitOfPair = (line1, line2) => unitKey(line2)
    || unitKey(splitUnitFirstLine(String(line1 || ''))?.unit)
    || unitKey(splitStreetLineUnit(String(line1 || '')).unit) || '';
  const liveUnit = unitOfPair(liveLine, liveOnFile?.address_line2);
  const samePremise = (line1, unit, city, zip) => sameHouseNumberStreet(liveLine, line1)
    && liveUnit === unitOfPair(line1, unit)
    // Any locality the reviewed premise carries must be PRESENT and equal
    // on the live row: a live line whose city or ZIP was cleared by an
    // incomplete edit is not the reviewed premise, and adopting it would
    // file the task without the known locality (codex r25 P2).
    && (!zip5(zip) || zip5(zip) === zip5(liveOnFile?.zip))
    // ZIP-wins (codex r34 P1): agreeing ZIPs settle the locality over
    // aliased postal-city names (Bradenton / Lakewood Ranch), the rule the
    // detector applies at filing.
    // …a BLANK live city (an incomplete edit) still fails — ZIP-wins only
    // reconciles two PRESENT, aliased names.
    && (!cityKey(city) || (!!cityKey(liveOnFile?.city) && !!zip5(zip) && zip5(zip) === zip5(liveOnFile?.zip)) || cityKey(city) === cityKey(liveOnFile?.city));
  if (!payload?.stated_street && !payload?.on_file_address?.address_line1) return true;
  return samePremise(payload?.stated_street, payload?.stated_unit, payload?.stated_city, payload?.stated_zip)
    || samePremise(payload?.on_file_address?.address_line1, payload?.on_file_address?.address_line2, payload?.on_file_address?.city, payload?.on_file_address?.zip);
}

// Pure decision for the handoff a house-number card's settlement files:
// a CONFIRMED appointment the dispute kept unbooked becomes an
// auto_booking_skipped_after_approval task, judged at the approved on-file
// address (live when it is a reviewed premise, else the card's snapshot).
// A Deny that marks the scheduling OR the service wrong leaves no trustworthy
// appointment to hand on (codex r9 P2); so does a WHOLE-CALL deny — an
// empty-field Deny or the card's Dismiss, which denyRejectsUnitEvidence
// already reads as rejecting the whole call (codex r25 P1).
function heldConflictTaskDecision({ verdict, wrongFields = [], heldConflictPayload = null, bookingCovered = false, liveOnFile = null } = {}) {
  const payload = heldConflictPayload && typeof heldConflictPayload === 'object' ? heldConflictPayload : null;
  const confirmed = !!payload && (payload.scheduling_window?.status === 'confirmed' || payload.scheduling_status === 'confirmed');
  // A spam / wrong-number denial rejects the scheduling obligation like a
  // whole-call denial — never a task to book a call just classified as
  // spam (codex r29 P1).
  const scheduleDenied = verdict === 'deny' && (wrongFields.length === 0 || wrongFields.includes('scheduling') || wrongFields.includes('service') || wrongFields.includes('spam_status'));
  const onFile = liveAddressIsReviewedPremise(payload, liveOnFile) ? liveOnFile : (payload?.on_file_address || null);
  const approvedAddress = onFile
    ? { street_line_1: onFile.address_line1, street_line_2: onFile.address_line2 || null, city: onFile.city || null, postal_code: onFile.zip || null }
    : null;
  // Only the PRIMARY address fields are replaced: the snapshot's other
  // properties (additional_properties and any sibling fields on the
  // requested address) stay, so a multi-property ask is still judged in
  // full (pre-push audit P1). The caller's RAW spoken line goes with the
  // disputed number (pre-push audit P1).
  // A dispute the processor durably CLEARED keeps its scheduling snapshot
  // as-is: the processor already re-pointed the ask when the on-file
  // premise was validated, and deliberately left it when the stated
  // premise is a saved secondary property — retargeting it here would file
  // recovery work at the wrong property (codex r35 P1).
  const cleared = !!payload?.address_dispute_cleared_at;
  const approvedWindow = payload?.scheduling_window
    ? {
      ...payload.scheduling_window,
      ...(approvedAddress && !cleared ? { requested_address: { ...(payload.scheduling_window.requested_address || {}), ...approvedAddress, raw_text: null } } : {}),
    }
    : null;
  const approvedPayload = payload ? {
    ...payload,
    stated_street: undefined,
    address_as_heard: undefined,
    on_file_address: onFile || payload.on_file_address || null,
    heard_address: approvedAddress || payload.heard_address,
    ...(approvedWindow ? { scheduling_window: approvedWindow } : {}),
  } : null;
  return {
    confirmed,
    approvedPayload,
    approvedWindow,
    // Exposed so the promised follow-up honors the same denial: a whole-
    // call Deny, or a denial naming scheduling / service, rejects the
    // follow-up's evidence too (pre-push audit P1 after r25).
    scheduleDenied,
    file: confirmed && !scheduleDenied && !bookingCovered,
    skippedReason: verdict === 'accept' ? 'address_confirmed_on_file_after_house_number_dispute' : 'house_number_dispute_denied_appointment_unbooked',
    summary: verdict === 'accept'
      ? 'Address confirmed on file after a house-number dispute — the confirmed appointment still needs booking'
      : 'House-number dispute card denied — the confirmed appointment still needs booking',
  };
}

// Visit 2 already owned by dispatch (a follow-up child — AI or completion-
// CTA — off any of this call's visits, whatever its status: a cancelled
// child was cancelled on purpose) or already handled by staff (a resolved
// or dismissed follow-up card for this call): the settlement files no
// "follow-up still unbooked" task, the same ownership rule the processor's
// reuse path applies (codex r31 P1).
async function followUpAlreadyOwnedOrHandled(trx, callLogId) {
  const callVisits = trx('scheduled_services').where({ source_call_log_id: callLogId }).select('id');
  const owned = await trx('scheduled_services')
    .where((q) => q.whereIn('parent_service_id', callVisits).orWhereIn('followup_source_service_id', callVisits))
    .first('id');
  if (owned) return true;
  const handled = await trx('triage_items')
    .where({ call_log_id: callLogId, reason_code: 'attached_booking_followup_unbooked' })
    .whereIn('status', ['resolved', 'dismissed'])
    .first('id');
  return !!handled;
}

// Settles the appointment a house-number card was holding when that card
// leaves review — from the call verdict AND from the single-card Resolve /
// Dismiss transitions (codex r11 P1): a confirmed, unbooked appointment or
// a visit the dispute left unassigned becomes an auto_booking_skipped_after_
// approval task. `verdict` 'accept' = the on-file address is right, 'deny'
// = the card was denied / dismissed; `wrongFields` may name 'scheduling' or
// 'service' to say no trustworthy appointment exists.
async function settleHeldConflictCard(trx, { item, verdict, wrongFields = [], heldConflictPayload }) {
  // Pre-decision (address-independent parts) so the evidence item can
  // carry the approved snapshot; the coverage check reads
  // scheduling_window.requested_address.
  const callRowForAddress = await trx('call_log').where({ id: item.call_log_id }).first('customer_id');
  // The card is settled only for the customer it was FILED against: after
  // a relink the recovery task would be joined under the new account with
  // the original account's approved window (codex r24 P1). A reprocess
  // refreshes the card for the new customer; until then the verdict is
  // refused. An UNLINKED call (customer_id set to null — a supported
  // operator action in admin-call-recordings) is an identity change too:
  // its recovery task would hang off no account (codex r25 P2).
  const relinked = !!heldConflictPayload?.dispute_customer_id
    && String(heldConflictPayload.dispute_customer_id) !== String(callRowForAddress?.customer_id || '');
  if (relinked) {
    // Refused unless the verdict REJECTS the scheduling obligation (a
    // whole-call Deny / Dismiss, or a denial naming scheduling, service or
    // spam): an Accept, or a denial scoped to address / name / consent /
    // routing, keeps the confirmed appointment owed and would file (or
    // silently drop) recovery work under the wrong account — the guard
    // must neither become a dead end nor lose the appointment (codex r32
    // P1). A reprocess re-stamps dispute_customer_id when it keeps the
    // card.
    const rejectsScheduling = verdict === 'deny'
      && (wrongFields.length === 0 || wrongFields.includes('scheduling') || wrongFields.includes('service') || wrongFields.includes('spam_status'));
    if (!rejectsScheduling) {
      throw Object.assign(new Error('This call was relinked to another customer since the card was filed — reprocess the call to refresh the card, then review it.'), { statusCode: 409, code: 'CONFLICT_CUSTOMER_RELINKED' });
    }
    // …and never while the visit the dispute RETAINED is still live: a
    // relink does not cancel scheduled_services, so closing the only
    // warning would leave that appointment scheduled at the rejected
    // number under nobody's task. The card stays open until the office
    // cancels the visit (or a reprocess re-stamps the card) — pre-push
    // audit P1 after r38.
    const relinkedRetainedId = heldConflictPayload?.retained_service_id || null;
    const relinkedRetained = relinkedRetainedId
      ? await trx('scheduled_services').where({ id: relinkedRetainedId, source_call_log_id: item.call_log_id }).whereNotIn('status', ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled']).first('id')
      : null;
    if (relinkedRetained) {
      throw Object.assign(new Error(`This call was relinked to another customer, and the appointment it retained (visit ${relinkedRetained.id}) is still scheduled at the disputed number — cancel that visit or reprocess the call before closing this card.`), { statusCode: 409, code: 'CONFLICT_RETAINED_VISIT_LIVE' });
    }
    logger.info(`[admin-triage] house-number card ${item.id} settled by ${verdict} after a relink — no recovery task filed`);
    return;
  }
  const liveCustomer = callRowForAddress?.customer_id
    ? await trx('customers').where({ id: callRowForAddress.customer_id }).whereNull('deleted_at').first('address_line1', 'address_line2', 'city', 'zip')
    : null;
  const liveOnFile = liveCustomer ? { address_line1: liveCustomer.address_line1, address_line2: liveCustomer.address_line2, city: liveCustomer.city, zip: liveCustomer.zip } : null;
  const pre = heldConflictTaskDecision({ verdict, wrongFields, heldConflictPayload, liveOnFile });
  // The same service / window / address coverage the sweep's booking
  // evidence applies — an unrelated older booking sharing this call
  // (a reprocess moved the service, date or property) must not stand
  // in for the appointment the card holds (codex r7 P1). The loader
  // reads the call's customer itself; with its gate off it yields no
  // evidence, so the task card files (fail closed). Judged at the
  // approved on-file address, from the call onward (an earlier pass's
  // booking counts).
  const { loadEvidence } = require('../services/triage-auto-resolve');
  const callRow = await trx('call_log').where({ id: item.call_log_id }).first('customer_id', 'created_at');
  const heldItem = {
    id: item.id, call_log_id: item.call_log_id, reason_code: 'on_file_house_number_conflict', status: 'open',
    // The customer's live columns the adopted-address arm reads
    // (recordCarriesStatedStreet) — pre-push audit P1.
    customer_address_line1: liveCustomer?.address_line1 || null, customer_address_line2: liveCustomer?.address_line2 || null, customer_city: liveCustomer?.city || null, customer_zip: liveCustomer?.zip || null,
    // Verdict-time coverage admits a matching PRE-EXISTING live booking
    // too (a call that merely reconfirmed an appointment booked before
    // it) — the boundary is the epoch, unlike the sweep's post-card
    // rule (codex r9 P2); service, window, hour and address still bind.
    created_at: new Date(0).toISOString(), payload: pre.approvedPayload, call_customer_id: callRow?.customer_id || null,
  };
  // Read under a SAVEPOINT (a nested knex transaction on `trx`): a failed
  // statement inside a Postgres transaction aborts the whole transaction
  // (25P02), so a swallowed error here would make the task insert below
  // fail with a 500 instead of the intended fail-closed "evidence
  // unavailable, so file the task" (pre-push audit P1 after r27).
  const evidence = await trx.transaction((sp) => loadEvidence(sp, [heldItem], { ignoreGate: true })).catch(() => new Map());
  // EXACTLY the visit(s) the dispute pulled (the processor notes their
  // ids on the card), still live and unassigned — never any
  // unassigned row of the call, which a reprocess may have made
  // obsolete (codex r11 P1).
  const decision = heldConflictTaskDecision({
    verdict, wrongFields, heldConflictPayload, liveOnFile, bookingCovered: evidence.get(item.id)?.booking_after_card === true,
  });
  // A same-call booking the dispute RETAINED (stamped to the caller's
  // number, kept unassigned) is still live: the task is address-
  // correction work on that visit, never a second appointment beside
  // it (codex r29 P1). Judged on the live row so a visit the office
  // already cancelled or moved falls back to the booking task.
  const retainedId = heldConflictPayload?.retained_service_id || null;
  const retained = retainedId
    // A 'rescheduled' row is the customer-reschedule placeholder (off the
    // calendar until staff rebook it) — not a live retained visit, so the
    // task must ask for a booking, not address-correction-only (codex r34
    // P1).
    ? await trx('scheduled_services').where({ id: retainedId, source_call_log_id: item.call_log_id }).whereNotIn('status', ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled']).first('id', 'scheduled_date')
    : null;
  // …and that correction work files even when ANOTHER booking already
  // covers the ask (codex r34 P1): closing the warning must not leave the
  // old visit scheduled at the rejected number.
  // …and after a DENIAL of the scheduling evidence too: the retained visit
  // already exists (assignment, reminders), so silently closing the only
  // warning would leave it scheduled at the rejected number — explicit
  // cancel-or-review work is filed instead (codex r36 P1).
  // Judged on the LIVE retained row alone, not the card's scheduling
  // status: a claimed card can keep its unconfirmed snapshot while a
  // reprocess confirmed the appointment and retained a visit (codex r38
  // P1) — that visit still needs correction or cancellation work.
  const retainedNeedsCorrection = !!retained;
  if (decision.file || retainedNeedsCorrection) {
    const { buildTriageItem } = require('../services/call-routing-gates');
    const taskSummary = retained && decision.scheduleDenied
      ? `House-number dispute card denied — the retained appointment (visit ${retained.id}) is still scheduled at the disputed number; cancel it or review it`
      : retained
        ? `Address confirmed on file after a house-number dispute — the retained appointment (visit ${retained.id}) still carries the disputed number; correct its address, do not book a second one`
        : decision.summary;
    await trx('triage_items')
      .insert(buildTriageItem({
        callLogId: item.call_log_id,
        flag: 'auto_booking_skipped_after_approval',
        extraction: { meta: { call_summary: taskSummary }, scheduling: decision.approvedWindow || { status: 'confirmed' } },
        extraPayload: {
          skipped_reason: retained && decision.scheduleDenied ? 'retained_visit_review_after_denial' : retained ? 'address_correction_needed_on_retained_visit' : decision.skippedReason,
          // The customer this task was filed against: a later relink must
          // not hand its booking / correction work to another account
          // (codex r37 P1) — the verdict route refuses until a reprocess.
          dispute_customer_id: heldConflictPayload?.dispute_customer_id || (callRowForAddress?.customer_id ? String(callRowForAddress.customer_id) : null),
          // Explicit nulls when no visit qualifies any more: the merge onto a
          // standing task would otherwise keep an obsolete retained visit
          // (cancelled / completed since) in the instructions (codex r31 P1).
          retained_service_id: retained ? retained.id : null,
          retained_scheduled_date: retained ? (retained.scheduled_date || null) : null,
          // The promised follow-up (visit 2) the hold kept from being booked
          // rides on the task with the primary ask (codex r20 P1).
          // …only while visit 2 is neither owned by dispatch nor already
          // handled; an explicit null otherwise, so the merge onto a
          // standing task cannot keep stale booking instructions (codex
          // r33 P1).
          // …and never after a verdict that REJECTED the scheduling evidence
          // (the retained-visit cleanup task also lands here) — codex r36 P1.
          follow_up_plan: (heldConflictPayload?.follow_up_plan && !decision.scheduleDenied && !(await followUpAlreadyOwnedOrHandled(trx, item.call_log_id)))
            ? heldConflictPayload.follow_up_plan : null,
          scheduling_window: decision.approvedWindow,
          // The same live-else-snapshot choice the decision made (a
          // blank live line falls back to the snapshot).
          on_file_address: decision.approvedPayload?.on_file_address || null,
        },
      }))
      // A standing task for an older ask (a force-reprocess left one) is
      // refreshed with this settlement's window and held ids rather than
      // silently discarded — otherwise the visits this dispute pulled
      // would have no task naming them (codex r14 P1). A CLAIMED task is
      // refreshed too: the recovery data must land somewhere, and its
      // owner sees the current window (codex r15 P1). Payload is merged so
      // nothing the standing task recorded is lost.
      .onConflict(trx.raw('(call_log_id, reason_code) WHERE status IN (\'open\', \'in_progress\')'))
      .merge({
        payload: trx.raw("COALESCE(triage_items.payload, '{}'::jsonb) || EXCLUDED.payload"),
        summary: trx.raw('EXCLUDED.summary'),
        updated_at: new Date(),
      });
  } else if (heldConflictPayload?.follow_up_plan && !decision.scheduleDenied
    && !(await followUpAlreadyOwnedOrHandled(trx, item.call_log_id))) {
    // No task filed (the primary is covered) but the card recorded a
    // PROMISED follow-up the hold kept from booking: that owed visit 2
    // gets its own card, as the reuse path files it, unless one already
    // stands (local audit P1 after r20). A verdict that DENIED the call's
    // scheduling evidence files nothing — staff must not be told to book
    // a visit whose evidence they just rejected (pre-push audit P1 after
    // r25).
    const { buildTriageItem } = require('../services/call-routing-gates');
    await trx('triage_items')
      .insert(buildTriageItem({
        callLogId: item.call_log_id,
        flag: 'attached_booking_followup_unbooked',
        extraction: { meta: { call_summary: 'House-number dispute settled — the follow-up visit promised on the call is still unbooked' }, scheduling: pre.approvedWindow || { status: 'confirmed' } },
        extraPayload: { follow_up_plan: heldConflictPayload.follow_up_plan, skipped_reason: 'house_number_dispute_settled_follow_up_unbooked' },
      }))
      // A standing (open or claimed) follow-up card takes the CURRENT
      // promised plan — payload merged, status and assignee kept — as the
      // processor's follow-up path does (pre-push audit P1 after r28).
      .onConflict(trx.raw('(call_log_id, reason_code) WHERE status IN (\'open\', \'in_progress\')'))
      .merge({
        payload: trx.raw("COALESCE(triage_items.payload, '{}'::jsonb) || EXCLUDED.payload"),
        summary: trx.raw('EXCLUDED.summary'),
        updated_at: new Date(),
      });
  }
}

// A verdict on something else never closes a real address mismatch on the same call (owner 2026-12-24).
async function leaveAddressMismatch(trx, item) {
  const keep = !ADDRESS_CONFIRMATION_REASONS.includes(item.reason_code)
    && (await mismatchedCallIds(trx, [item.call_log_id])).has(item.call_log_id);
  return (q) => { if (keep) q.whereNotIn('reason_code', ADDRESS_CONFIRMATION_REASONS); };
}

// The address box's buttons (services/address-pick.js). Codes only in the log: a message can carry an address.
function addressPickRoute(label, work) {
  return async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Triage item not found' });
    try {
      return res.json(await work(req));
    } catch (err) {
      if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ error: err.message, code: err.code || null });
      logger.error(`[admin-triage] address ${label} failed: ${err.code || err.name || 'error'}`);
      return res.status(500).json({ error: 'The address was not saved. Try again.' });
    }
  };
}

// GET /api/admin/triage/:id/address-change: the address on file and the upcoming visits a change would move.
router.get('/:id/address-change', addressPickRoute('preview', (req) => previewAddressChange(req.params.id)));

// POST /api/admin/triage/:id/address-pick
//   { choice: keep | no_unit | change | unit, seen: the box's message, property_id | service_address | service_id,
//     address?, from? } (change and unit: the confirmed address and the one the card showed on file)
router.post('/:id/address-pick', addressPickRoute('pick', (req) => {
  const { choice, seen, address, from, property_id: propertyId, service_address: serviceAddress, service_id: visitId } = req.body || {};
  return pickAddress({
    cardId: req.params.id, choice, seen, address, from, where: { propertyId, serviceAddress, visitId },
    actorId: req.technicianId, transition: transitionCore,
  });
}));

router.post('/:id/verdict', async (req, res) => {
  try {
    const { id } = req.params;
    const verdict = String(req.body?.verdict || '');
    if (!VERDICTS.includes(verdict)) {
      return res.status(400).json({ error: 'verdict must be accept or deny' });
    }
    const wrongFields = sanitizeWrongFields(req.body?.wrong_fields);
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 500) : null;

    const item = await db('triage_items').where({ id }).first();
    if (!item) return res.status(404).json({ error: 'Triage item not found' });
    if (!OPEN_STATES.includes(item.status)) {
      return res.status(409).json({ error: `Item already ${item.status}` });
    }
    const { EMAIL_REVIEW_REASON_CODES } = require('../services/lead-first-touch-resume');
    const emailReviewCard = EMAIL_REVIEW_REASON_CODES.includes(item.reason_code);
    // Bounce re-verification cards are NOT call-routing judgments — they can
    // arrive DAYS after the call and say nothing about whether the AI routed
    // it correctly. They resolve individually via /resolve; recording an
    // accept/deny on one would pollute route_feedback calibration.
    // Cards that are not a call verdict (bounced-email follow-up, property roles, a parked reschedule-link
    // promise, an owed follow-up visit, an owed first name, a family-account suggestion): see
    // NOT_A_VERDICT_MESSAGES. Their bulk-resolve exclusions are listed below.
    if (NOT_A_VERDICT_MESSAGES[item.reason_code]) {
      return res.status(400).json({ error: NOT_A_VERDICT_MESSAGES[item.reason_code] });
    }
    // A street-level address hold is settled by its visit, not by a verdict.
    if (await streetLevelHoldStillPending(db, item)) {
      return res.status(409).json({ error: STREET_LEVEL_HOLD_MESSAGE, code: 'STREET_LEVEL_HOLD_PENDING' });
    }

    // Call-level compare-and-swap: resolve ALL open triage rows for this call in
    // one update. The affected-row count is the win check — the first verdict
    // closes the whole call and writes one call-level verdict; a concurrent
    // reviewer sees 0 open rows, gets a 409, and writes no feedback.
    // email_bounce_reverify rows are excluded: the reviewer is judging the
    // CALL, and a pending bounce follow-up must survive that judgment.
    //
    // The ledger stamp decisions key on what the transaction ACTUALLY
    // resolves (Codex #3084 r18): a force-reprocess can insert a fresh email
    // card between any pre-read and the bulk update, so the update RETURNS
    // the reason_codes it closed — a pre-read snapshot would let a deny
    // commit unstamped (sweep reads the resolved card as approval) or an
    // accept skip the stamp-clear. Stamp (non-releasing deny) and
    // stamp-clear (approval) both ride in the SAME transaction as the
    // resolve (r16/r18): a committed resolve with a failed stamp write is
    // unretryable — the terminal cards 409 the retry — so the write failing
    // rolls the resolve back, the route 500s with the cards still open, and
    // a retry works.
    // spam_status is non-releasing too (Codex #3084 r21): the operator just
    // identified a lead-classified call as spam — the first-touch sends
    // must never fire at an address a spammer supplied.
    const denyClearsEmailEarly = verdict === 'deny'
      && wrongFields.length > 0
      && !wrongFields.includes('name')
      && !wrongFields.includes('consent')
      && !wrongFields.includes('spam_status');
    const holdsTable = await db.schema.hasTable('first_touch_holds');
    const stampCall = verdict === 'deny' && !denyClearsEmailEarly && holdsTable
      ? await db('call_log').where({ id: item.call_log_id }).first('customer_id')
      : null;
    let resolved = 0;
    let emailCardResolved = false;
    // Did this verdict settle an open house-number conflict card? (Read
    // inside the transaction; drives the calibration verdict below.)
    let conflictCardSettled = false;
    let staleConflictVersion = false;
    let relinkedRecoveryTask = false;
    let callbackNumberUnverified = false;
    // What this verdict did to the disclaimed number (round 7 P1) — echoed
    // in the reply so the operator knows the old number stays blocked.
    let callbackNumber = null;
    // Codex round-4 P2 (PR #4807): TriageInboxTabV2 renders callback_number_
    // needed as a generic call-verdict card (Accept / Deny), not through the
    // dedicated single-card actions on_file_house_number_conflict etc. use —
    // so unlike /resolve (a deliberate, one-card confirmation), Accept here
    // is a whole-call routing judgment that says nothing on its own about
    // whether anyone actually got a working number. A Deny that names no
    // field is the same blanket rejection denyRejectsUnitEvidence treats as
    // "nothing here is confirmed" for a different card, so it doesn't
    // attempt to clear either — only Dismiss-equivalent, the hold stands.
    const attemptsCallbackNumberClear = verdict === 'accept' || (verdict === 'deny' && wrongFields.length > 0);
    let emailDisagreementUnconfirmed = false;
    await db.transaction(async (trx) => {
      // GLOBAL LOCK ORDER (owner ruling 2026-08-02): advisory call lock →
      // first_touch_holds rows → triage_items. The advisory lock is the
      // shared lockTriageCall contract with the nightly auto-resolve sweep
      // (the bulk update's planner-order row locks could otherwise deadlock
      // against the sweep's ordered pre-lock); the hold-row locks keep the
      // r33 discipline against the email-correction fanout, which settles
      // holds and cards in one transaction using the same order.
      await lockTriageCall(trx, item.call_log_id);
      // Codex round-4 P2 (PR #4807): refuse the WHOLE verdict — nothing
      // resolves, same "refuse-until-corrected" shape as ADDRESS_UNVERIFIED
      // (booking.js / admin-estimates.js) — when this verdict would clear an
      // open callback_number_needed card with no actual evidence a working
      // number exists. The card carries no verified-replacement field of its
      // own (nothing in this pipeline stamps one), so the only evidence that
      // counts is a customer phone that has since moved OFF the disclaimed
      // ANI the call recorded — a human correction, not the AI's own guess.
      // Checked under the call lock, before the bulk resolve below touches
      // anything, so a refusal leaves every card on the call exactly as it
      // was for a retry once the number is actually fixed.
      if (attemptsCallbackNumberClear) {
        const openCallbackCard = await trx('triage_items')
          .where({ call_log_id: item.call_log_id, reason_code: 'callback_number_needed' })
          .whereIn('status', OPEN_STATES)
          .first('id');
        if (openCallbackCard) {
          const callRow = await trx('call_log').where({ id: item.call_log_id })
            .first('from_phone', 'to_phone', 'direction', 'metadata', 'source', 'customer_id');
          const customerRow = callRow?.customer_id
            ? await trx('customers').where({ id: callRow.customer_id }).first('phone')
            : null;
          const { phoneKey } = require('../services/customer-contact-fanout');
          // Finding #3 (round 4 P1): from_phone is the Waves Twilio number
          // on an OUTBOUND auto-booking call — the disclaimed destination
          // there is to_phone (the number Waves dialed, per the processor's
          // own resolveCallContactPhone). Comparing against a bare
          // from_phone made an unchanged customer phone look like a
          // verified replacement for every outbound-call card. Reuse the
          // processor's direction-aware resolver (no dictated number here —
          // the card exists BECAUSE none resolved) so this can never drift
          // from the number the hold was actually placed on.
          const { resolveCallContactPhone } = require('../services/call-recording-processor');
          const disclaimedNumber = resolveCallContactPhone(callRow || {}, null);
          const aniDigits = phoneKey(disclaimedNumber);
          const customerDigits = phoneKey(customerRow?.phone);
          const verifiedReplacementNumber = !!aniDigits && !!customerDigits && customerDigits !== aniDigits;
          if (!verifiedReplacementNumber) {
            callbackNumberUnverified = true;
            return;
          }
        }
      }
      // A house-number conflict card is version-bound like the property-
      // role and promise cards: a force-reprocess merges refreshed evidence
      // into the same open row, so a verdict judged on what the inbox
      // rendered must not settle evidence it never displayed (codex r22
      // P1). Checked under the call lock.
      // …and recovery tasks, whose window / retained visit a settlement
      // refreshes in place (codex r31 P1): Accept / Deny on them is
      // version-bound the same way.
      // …and email review cards (codex round-3 P1): the client already
      // sends expected_updated_at on every verdict, so a stale view of a
      // card whose evidence has since changed refuses instead of settling
      // evidence the operator never saw. Its own block (same refusal), so
      // the conflict/recovery block below stays exactly as it was — the
      // email reason codes never overlap the conflict/recovery codes.
      if (emailReviewCard) {
        const liveEmailCard = await trx('triage_items').where({ id }).first('updated_at');
        const expectedEmailUpdatedAt = req.body?.expected_updated_at || null;
        if (!liveEmailCard || !expectedEmailUpdatedAt
          || new Date(expectedEmailUpdatedAt).getTime() !== new Date(liveEmailCard.updated_at).getTime()) {
          staleConflictVersion = true;
          return;
        }
      }
      if (item.reason_code === 'on_file_house_number_conflict' || item.reason_code === 'auto_booking_skipped_after_approval') {
        const liveCard = await trx('triage_items').where({ id }).first('updated_at', 'payload');
        const expectedUpdatedAt = req.body?.expected_updated_at || null;
        if (!liveCard || !expectedUpdatedAt
          || new Date(expectedUpdatedAt).getTime() !== new Date(liveCard.updated_at).getTime()) {
          staleConflictVersion = true;
          return;
        }
        // A recovery task filed against another customer (the call was
        // relinked since) is refused until a reprocess — the same guard the
        // conflict card's settlement applies (codex r37 P1).
        if (item.reason_code === 'auto_booking_skipped_after_approval') {
          const livePayload = typeof liveCard.payload === 'string' ? (() => { try { return JSON.parse(liveCard.payload); } catch { return null; } })() : liveCard.payload;
          if (livePayload?.dispute_customer_id) {
            const liveCall = await trx('call_log').where({ id: item.call_log_id }).first('customer_id');
            if (String(livePayload.dispute_customer_id) !== String(liveCall?.customer_id || '')) {
              relinkedRecoveryTask = true;
              return;
            }
          }
        }
      }
      if (holdsTable) {
        await trx('first_touch_holds')
          .where({ call_log_id: item.call_log_id })
          .forUpdate()
          .select('id');
      }
      const live = await trx('triage_items').where({ id }).first('payload');
      const staged = stagedVisitChange(live?.payload);
      if (staged) throw Object.assign(new Error(`Review or dismiss the ${staged} instead of recording a call verdict.`), { proposalConflict: true });
      // Codex round-4 P1 (finding #2): only check (and only sweep, below)
      // email review cards when THIS verdict's own clicked item IS one —
      // an Accept on some OTHER card (address, name, ...) must never
      // silently bulk-resolve a SEPARATE, possibly-superseded email card
      // and release its hold unseen. The client sends expected_updated_at
      // for the clicked item only, never for siblings, so there is no
      // version to bind an unrelated email card to — it is excluded from
      // the bulk resolve entirely (below) and survives for its own click.
      // Codex round-6 P1 (finding on the Deny path): denyClearsEmailEarly
      // ALSO treats the email as approved (it lifts a stale deny stamp and
      // later triggers the same resumeHeldFirstTouch release as Accept —
      // see denyClearsEmail below) whenever the operator denies on an
      // unrelated field (address, service, scheduling, routing) — 'email'
      // is not even a selectable wrong-field. The confirmation guard must
      // run for that release path too, not only Accept.
      if ((verdict === 'accept' || denyClearsEmailEarly) && emailReviewCard) {
        // Same guard as transitionCore's plain Resolve (codex round-2/3
        // P1): an Accept (or an email-approving Deny) call verdict
        // bulk-resolves every open card on the call, including an
        // email_unverified/invalid card carrying an unresolved V1/V2
        // disagreement — releasing that without confirmed provenance
        // strands the hold forever (the sweep skips blank held_email rows)
        // and the closed card leaves no work item to fix it.
        const openEmailCards = await trx('triage_items')
          .where({ call_log_id: item.call_log_id })
          .whereIn('reason_code', EMAIL_REVIEW_REASON_CODES)
          .whereIn('status', OPEN_STATES)
          .select('payload', 'created_at');
        for (const card of openEmailCards) {
          const payload = typeof card.payload === 'string'
            ? (() => { try { return JSON.parse(card.payload); } catch { return null; } })()
            : card.payload;
          if (payload?.email_disagreement
              && !(await emailDisagreementConfirmed(trx, item.call_log_id, card.created_at, holdsTable))) {
            emailDisagreementUnconfirmed = true;
            return;
          }
        }
      }
      // A house-number conflict card on a CONFIRMED call is that call's
      // only scheduling ask (the processor's booking hold suppressed the
      // fallback card). Read its snapshot under the lock BEFORE the bulk
      // resolve so an Accept ("the address on file is right") can hand the
      // still-unbooked appointment on as a task instead of erasing it
      // (codex #4666 r6 P1).
      const heldConflict = await trx('triage_items')
        .where({ call_log_id: item.call_log_id, reason_code: 'on_file_house_number_conflict' })
        .whereIn('status', OPEN_STATES)
        .first('id', 'payload');
      // Only the conflict card's OWN (version-bound) verdict settles it: a
      // verdict clicked on a sibling card leaves the conflict card open
      // for its own review instead of bulk-resolving evidence the operator
      // never saw (codex r23 P1).
      const conflictLeftForOwnVerdict = !!heldConflict && String(heldConflict.id) !== String(id);
      const heldConflictPayload = (!heldConflict || conflictLeftForOwnVerdict) ? null : (typeof heldConflict.payload === 'string'
        ? (() => { try { return JSON.parse(heldConflict.payload); } catch { return null; } })()
        : heldConflict.payload);
      conflictCardSettled = !!heldConflictPayload;
      const resolvedRows = await trx('triage_items')
        .where({ call_log_id: item.call_log_id })
        // Bounce follow-ups, pending property-role confirmations, and parked
        // reschedule-link promises all survive a call verdict, as do
        // reschedule proposals — each has its own review action.
        // …and an owed follow-up visit the dispute hold kept from being
        // created: settling the address dispute answers nothing about
        // visit 2, so its card survives the call verdict (codex r10 P1).
        // …and a recovery task (its window / retained visit refreshed in
        // place by a settlement) is settled only by ITS OWN version-bound
        // verdict, never swept by a sibling card's verdict (codex r31 P1).
        // …and an email review card, UNLESS it is itself the clicked item
        // (codex round-4 P1, finding #2): the client's expected_updated_at
        // only ever covers the clicked card, so a verdict on some OTHER
        // card has no version to bind a separate email card to — sweeping
        // it in would resolve (and release the hold of) evidence the
        // operator never saw. It survives for its own click instead.
        .whereNotIn('reason_code', [
          'email_bounce_reverify', 'property_role_confirm', 'reschedule_link_promise', 'attached_booking_followup_unbooked', 'missing_first_name', 'unresolved_billing_party', 'new_number_booking',
          // …and the phone-yes card, settled by the office's accept on the estimate (or Resolve / Dismiss).
          'call_phone_yes',
          // …and a family-account suggestion, which only a link (or its own Resolve / Dismiss) settles.
          'family_account_candidates',
          // …and a no-text line card (text_number_differs): settled by its own Resolve/Dismiss only.
          'text_number_differs',
          // …and a name-spelling check, settled by its own Resolve / Dismiss.
          'name_spelling_differs',
          // …and the annual-prepay offer, settled by its own accept (or Resolve / Dismiss): a call verdict must never accept an estimate.
          'call_prepay_choice',
          ...(item.reason_code !== 'auto_booking_skipped_after_approval' ? ['auto_booking_skipped_after_approval'] : []),
          ...(emailReviewCard ? [] : EMAIL_REVIEW_REASON_CODES),
        ])
        .modify((q) => { if (conflictLeftForOwnVerdict) q.whereNot({ id: heldConflict.id }); }).modify(await leaveAddressMismatch(trx, item))
        // A verdict ON a recovery task settles that row alone: a reprocess
        // can add fresh address / identity / email cards while the task is
        // open, and they must be reviewed on their own (codex r33 P1).
        .modify((q) => { if (item.reason_code === 'auto_booking_skipped_after_approval') q.where({ id: item.id }); })
        .whereRaw("payload->'reschedule_proposal' IS NULL")
        .whereRaw("payload->'cancel_proposal' IS NULL")
        // …and a street-level address hold whose visit is still pending: the
        // verdict is a call judgment, the hold is settled by its visit.
        .whereRaw(`NOT ${STREET_LEVEL_HOLD_OPEN_SQL}`)
        .whereIn('status', OPEN_STATES)
        .update({
          status: 'resolved',
          resolution_note: note,
          resolution_source: 'human',
          assigned_to: req.technicianId,
          resolved_at: new Date(),
          updated_at: new Date(),
        }, ['reason_code']);
      resolved = resolvedRows.length;
      emailCardResolved = resolvedRows
        .some((r) => ['email_unverified', 'email_invalid'].includes(r?.reason_code));
      if (resolved === 0) return;
      // Codex round-4 P2 (PR #4807): only reached when the pre-check above
      // already confirmed a verified replacement number (or there was no
      // open callback_number_needed card to clear in the first place) — a
      // blanket, no-fields-named Deny never reached this far attempting to
      // clear (attemptsCallbackNumberClear false), matching Dismiss's
      // "leave the note, no verified number" semantics on the single-card
      // path. Same shared helper transitionCore's /resolve uses (number
      // hold included — see the helper).
      // Round 7 P1: the pre-check only proved customers.phone MOVED OFF the
      // disclaimed number — the REPLACEMENT_NUMBER meaning. The card closes
      // and the visits' call-level clearance lands, but the number-keyed
      // row for the OLD number stays active (only /resolve's explicit
      // same-number verification lifts that).
      if (attemptsCallbackNumberClear && resolvedRows.some((r) => r?.reason_code === 'callback_number_needed')) {
        const cleared = await clearCallbackNumberHold(trx, item.call_log_id, {
          clearedBy: req.technicianId, numberVerdict: CALLBACK_CARD_VERDICT.REPLACEMENT_NUMBER,
        });
        callbackNumber = callbackNumberReply(cleared.numberVerdict, cleared.numbers);
      }
      if (verdict === 'deny' && denyRejectsUnitEvidence(wrongFields) && resolvedRows.some((r) => r?.reason_code === 'missing_unit_number')) {
        // The call-level Deny is the same human verdict the card's Dismiss
        // is (transitionCore above): the texted unit is rejected, so the
        // call-level fence the clarify write-back stamped retires with the
        // card — otherwise a later reprocess adopts the rejected unit and a
        // building-level correction can never lift the hold (codex r7 P1
        // on #3804). Keyed on what this transaction ACTUALLY resolved,
        // under the same call lock, and only when the deny rejects the
        // address evidence (denyRejectsUnitEvidence).
        const { clearCallUnitAnswer } = require('../utils/estimate-claim-sql');
        await clearCallUnitAnswer(trx, item.call_log_id);
      }
      if (emailCardResolved && holdsTable) {
        const now = new Date();
        if (verdict === 'deny' && !denyClearsEmailEarly) {
          // UPSERT, not update (r14): a deny can land BEFORE the processor's
          // Step 6/8 ledger write, and an update-only stamp would leave the
          // later-inserted hold unstamped. The insert's empty held_email is
          // inert (the invalid-address guard blocks sends); the processor's
          // merge fills flags/address but never touches last_error. Only the
          // correction fanout releases a stamped hold; success clears it.
          await trx('first_touch_holds')
            .insert({
              call_log_id: item.call_log_id,
              customer_id: stampCall?.customer_id || null,
              held_email: '',
              held_drip: false,
              held_newsletter: false,
              status: 'pending',
              last_error: 'email_denied_await_correction',
              created_at: now,
              updated_at: now,
            })
            .onConflict('call_log_id')
            .merge({ last_error: 'email_denied_await_correction', updated_at: now });
        } else {
          // This verdict explicitly approves the extraction — clear a deny
          // stamp left by an EARLIER review cycle (force-reprocess), which
          // would otherwise gate every automated release forever (Codex
          // #3084 r17; atomic with the resolve since r18).
          await trx('first_touch_holds')
            .where({ call_log_id: item.call_log_id, last_error: 'email_denied_await_correction' })
            .update({
              last_error: null,
              // A deny-stamped releasing row is OWNERLESS: the deny's own
              // updated_at bump already fenced any in-flight worker out
              // (r27), so r27's preserve-the-stamp guard here just
              // stranded the row — still 'releasing', unclaimable by the
              // resume this verdict fires, waiting out the stale window +
              // sweep (Codex #3084 r33). Hand it back to 'pending'. The
              // bump is safe: the only lease that can exist on a
              // deny-stamped row belongs to a worker that claimed it
              // already denied, whose own deny check was about to abandon
              // it anyway.
              status: trx.raw("CASE WHEN status = 'releasing' THEN 'pending' ELSE status END"),
              updated_at: now,
            });
        }
      }

      // Whenever a conflict card resolves — confirmed or not: the processor
      // unassigns existing AI bookings even when a reprocess heard no
      // confirmed appointment, and the decision helper decides what work
      // remains (a held booking files a task on an unconfirmed card too;
      // pre-push audit P1).
      if (heldConflictPayload && resolvedRows.some((r) => r?.reason_code === 'on_file_house_number_conflict')) {
        await settleHeldConflictCard(trx, { item, verdict, wrongFields, heldConflictPayload });
      }

      // A surviving bounce card keeps the call visible in review — synced
      // inside the same locked transaction (the interleaved-count race is
      // what the advisory lock exists to remove).
      const stillOpen = await trx('triage_items')
        .where({ call_log_id: item.call_log_id })
        .whereIn('status', OPEN_STATES)
        .count('* as n')
        .first();
      await trx('call_log')
        .where({ id: item.call_log_id })
        .update({ review_status: parseInt(stillOpen?.n || 0, 10) > 0 ? 'open' : 'resolved', updated_at: new Date() });
    });
    // The stale-version answer FIRST: a stale card exits the transaction
    // with nothing resolved, and the generic 409 below would otherwise
    // hide the STALE_CARD_VERSION code the client reloads on (pre-push
    // audit P1 after r27).
    if (staleConflictVersion) {
      return res.status(409).json({ error: 'Card changed since it was displayed — reload and review the latest', code: 'STALE_CARD_VERSION' });
    }
    if (relinkedRecoveryTask) {
      return res.status(409).json({ error: 'This call was relinked to another customer since the task was filed — reprocess the call to refresh it, then review it.', code: 'CONFLICT_CUSTOMER_RELINKED' });
    }
    if (callbackNumberUnverified) {
      return res.status(409).json({ error: 'The customer phone on file still matches the number the caller disclaimed — enter a verified callback number before accepting this card.', code: 'CALLBACK_NUMBER_UNVERIFIED' });
    }
    if (emailDisagreementUnconfirmed) {
      return res.status(409).json({
        error: 'V1 and V2 disagreed on the spelled email — correct the customer\'s email on the customer record with the confirmed spelling before recording this verdict.',
        code: 'EMAIL_DISAGREEMENT_UNCONFIRMED',
      });
    }
    if (resolved === 0) {
      return res.status(409).json({ error: 'Call was just actioned by someone else' });
    }

    // An ACCEPT verdict confirms the extraction — including any email that
    // was under read-back — so it is a release point for the held
    // first-touch sends (2026-07-30 lane). A DENY releases too UNLESS the
    // denial implicates identity ('name' — the category that owns email
    // cards) or consent: those denials lead to a correction, and the
    // email-correction fanout resumes then. Without this, a deny about an
    // unrelated field (service/scheduling/routing) would resolve the email
    // card with no release path left (Codex #3084 r3). Best-effort. Runs
    // AFTER the commit and BEFORE the feedback write (Codex #3084 r9): the
    // review-status sync now rides inside the resolve transaction (#3119
    // model), so the remaining bookkeeping that can fail after the cards
    // close is upsertFeedback — a failure there 500s the handler and a
    // retried verdict 409s, so this block must already have run by then or
    // the hold loses its trigger. (The engine runs its own transactions, so
    // it must not run under the advisory lock above.)
    // A deny with NO fields selected says "something is wrong" without
    // saying what — it must not read as confirming the email (Codex #3084
    // r10). The hold stays pending; the correction fanout (ungated on card
    // state since r8) releases it once the operator fixes the record.
    // (The non-releasing deny's stamp AND the approval's stamp-clear both
    // already happened atomically with the resolve above.)
    const denyClearsEmail = denyClearsEmailEarly;
    if ((verdict === 'accept' || denyClearsEmail) && emailCardResolved) {
      try {
        const { resumeHeldFirstTouch } = require('../services/lead-first-touch-resume');
        const call = await db('call_log').where({ id: item.call_log_id }).first('customer_id');
        if (call?.customer_id) {
          await resumeHeldFirstTouch({ customerId: call.customer_id, callLogId: item.call_log_id, source: 'triage_verdict_accept' });
        }
      } catch (resumeErr) {
        logger.warn(`[admin-triage] first-touch resume failed for call ${item.call_log_id}: ${resumeErr.message}`);
      }
    }

    // Calibration: an Accept on a house-number conflict card means the
    // CALLER'S extracted number was rejected in favour of the record — for
    // route_feedback that is an address denial, not "the AI got this call
    // right" (codex r20 P2). The card resolution above is unchanged.
    const feedbackVerdict = (verdict === 'accept' && conflictCardSettled) ? 'deny' : verdict;
    const feedbackWrongFields = (verdict === 'accept' && conflictCardSettled) ? ['address'] : wrongFields;
    // A recovery task is an operational obligation, not a routing verdict:
    // its Accept must not overwrite the call's calibration row (the
    // conflict card's `deny · address`) — route_feedback is unique per
    // call (codex r36 P1).
    // …gated on the CONFLICT-recovery subtype (its payload marker), never on
    // the reason code alone: the generic skipped-booking cards (a missing
    // customer, an invalid time, an insert failure) keep recording the
    // call's routing feedback (codex r37 P2).
    const recoveryPayload = typeof item.payload === 'string' ? (() => { try { return JSON.parse(item.payload); } catch { return null; } })() : item.payload;
    // The conflict SUBTYPE marker only — the generic writer stamps
    // dispute_customer_id for every linked customer too (codex r38 P1).
    const conflictRecoveryTask = item.reason_code === 'auto_booking_skipped_after_approval'
      && CONFLICT_RECOVERY_REASONS.has(String(recoveryPayload?.skipped_reason || ''));
    if (!conflictRecoveryTask) await upsertFeedback({
      callLogId: item.call_log_id,
      triageItemId: id,
      decisionKind: 'triaged',
      verdict: feedbackVerdict,
      wrongFields: feedbackWrongFields,
      note,
      reviewedBy: req.technicianId,
    });

    return res.json({
      ok: true, id, status: 'resolved', verdict, resolved_count: resolved,
      ...(callbackNumber ? { callback_number: callbackNumber } : {}),
    });
  } catch (err) {
    if (err.proposalConflict) return res.status(409).json({ error: err.message });
    if (err.statusCode === 409) return res.status(409).json({ error: err.message, code: err.code || null });
    // Code/name only: a knex message embeds the bound payload, which the
    // settlement's task inserts fill with addresses (pre-push audit P1).
    logger.error(`[admin-triage] verdict failed: ${err.code || err.name || 'error'}`);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to record verdict' });
  }
});

// GET /api/admin/triage/held-lines → every line whose texts are held because the caller said it cannot
// get texts (#6112 follow-up). The inbox tabs show only the newest 100 closed cards, but the number-wide
// hold outlives its card, so this list reads the hold rows themselves. A no-text hold is a hold row with a
// text_number_differs card bound to it for that line and that arming (NO_TEXT_CARD_FOR_HOLD_SQL, also used by
// clearNoTextHoldsForPhone); the newest bound card is the one the "Line can get texts" button resolves.
// ONE row per line (the newest hold on it), with calls_on_line and line_since, and the 500 cap applies to
// lines, so one busy line cannot hide the others. blocked_by_ownership_card is the LINE's flag: any active
// hold on the line whose call has an unresolved "not my number" card (the same predicate as the release check).
const HELD_LINES_SQL = `
  SELECT * FROM (
    SELECT DISTINCT ON (h.phone_e164)
           h.id AS hold_id, h.phone_e164, h.held_at, h.source_call_log_id,
           c.created_at AS call_created_at, c.customer_id, cu.first_name, cu.last_name,
           card.id AS card_id, card.status AS card_status, card.updated_at AS card_updated_at,
           __BLOCK__ AS blocked_by_ownership_card,
           (COUNT(*) OVER (PARTITION BY h.phone_e164))::int AS calls_on_line,
           MIN(h.held_at) OVER (PARTITION BY h.phone_e164) AS line_since
      FROM disclaimed_number_holds h
      JOIN LATERAL (SELECT t.id, t.status, t.updated_at FROM triage_items t
                     WHERE __CARD__
                     ORDER BY t.created_at DESC LIMIT 1) card ON true
      LEFT JOIN call_log c ON c.id = h.source_call_log_id
      LEFT JOIN customers cu ON cu.id = c.customer_id
     WHERE h.cleared_at IS NULL
     ORDER BY h.phone_e164, h.held_at DESC) lines
   ORDER BY held_at DESC
   LIMIT 500`;

// Admin only: it lists up to 500 held numbers with names and has no assignment scope (the triage UI is admin-only).
router.get('/held-lines', requireAdmin, async (_req, res) => {
  try {
    const { NO_TEXT_CARD_FOR_HOLD_SQL, lineOwnershipBlockSql } = require('../services/disclaimed-number-holds');
    const result = await db.raw(HELD_LINES_SQL
      .replace('__CARD__', () => NO_TEXT_CARD_FOR_HOLD_SQL)
      .replace('__BLOCK__', () => lineOwnershipBlockSql('h.phone_e164')));
    res.json({ lines: result?.rows || [] });
  } catch (err) {
    logger.error(`[admin-triage] held-lines list failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to load held lines' });
  }
});

// GET /api/admin/triage/auto-routed?limit=  → calls the gate AUTO-routed (these
// never create triage_items), with any existing verdict, so a bad auto-book can
// be caught and denied.
router.get('/auto-routed', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const rows = await leftJoinRouteFeedback(db('route_decisions')
      .leftJoin('call_log', 'route_decisions.call_log_id', 'call_log.id')
      .leftJoin('customers', 'call_log.customer_id', 'customers.id'))
      // A verdict shows against the decision it judged (leftJoinRouteFeedback,
      // the ONE join every reader uses): only the row it points at, or a legacy
      // verdict with no link. A newer pass's row is a new decision nobody has
      // judged, so it reads unreviewed.
      // One row per call: a reprocessed call carries BOTH decision versions;
      // only its NEWEST supported enforce decision represents current state.
      // Calls that only have a pre-bump v2-1.0.0 row keep appearing (the
      // DISTINCT ON subquery spans both versions), but a superseded stale
      // decision never duplicates or shadows the fresh one.
      .whereIn('route_decisions.id', routeDecisionsListedScope(db('route_decisions')
        .select(db.raw('DISTINCT ON (call_log_id) id')))
        .orderByRaw('call_log_id, created_at DESC'))
      .where('route_decisions.final_action_taken', 'auto_route')
      .orderBy('route_decisions.created_at', 'desc')
      .limit(limit)
      .select(
        'route_decisions.id as route_decision_id',
        'route_decisions.call_log_id',
        'route_decisions.created_scheduled_service_id',
        'route_decisions.sms_enqueued',
        'route_decisions.created_at',
        // the revision the review displays and sends back (xmin; changes on EVERY
        // update of the row, e.g. a reprocess refresh or the outcome update)
        db.raw(`${ROUTE_DECISION_XMIN_TEXT} AS route_decision_revision`),
        'call_log.lead_synopsis',
        'call_log.call_summary',
        'call_log.from_phone',
        'call_log.to_phone',
        'call_log.recording_sid',
        'call_log.recording_url',
        'call_log.created_at as call_created_at',
        'call_log.customer_id',
        'customers.first_name',
        'customers.last_name',
        'customers.phone as customer_phone',
        'customers.email as customer_email',
        'route_feedback.verdict as feedback_verdict',
        'route_feedback.wrong_fields as feedback_wrong_fields',
      );
    res.json({ items: rows });
  } catch (err) {
    logger.error(`[admin-triage] auto-routed list failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to load auto-routed calls' });
  }
});

// POST /api/admin/triage/auto-routed/:callLogId/verdict  { verdict, wrong_fields?, note? }
router.post('/auto-routed/:callLogId/verdict', async (req, res) => {
  try {
    const { callLogId } = req.params;
    const verdict = String(req.body?.verdict || '');
    if (!VERDICTS.includes(verdict)) {
      return res.status(400).json({ error: 'verdict must be accept or deny' });
    }
    const call = await db('call_log').where({ id: callLogId }).first('id');
    if (!call) return res.status(404).json({ error: 'Call not found' });

    // The decision the reviewer was LOOKING at (the list's route_decision_id). A
    // malformed id is a 400, never silently ignored; absent = an older client.
    const rawDecisionId = req.body?.route_decision_id == null ? '' : String(req.body.route_decision_id).trim();
    if (rawDecisionId && !UUID_RE.test(rawDecisionId)) {
      return res.status(400).json({ error: 'route_decision_id must be a UUID' });
    }

    // ...and the revision it displayed (the row's xmin as text): a decision row is
    // updated IN PLACE after it is shown (a reprocess refresh, the outcome update),
    // so the id alone is not a revision. Absent = an older client.
    const rawRevision = req.body?.route_decision_revision == null ? '' : String(req.body.route_decision_revision).trim();
    if (rawRevision && !/^\d{1,12}$/.test(rawRevision)) {
      return res.status(400).json({ error: 'route_decision_revision must be a revision token' });
    }

    await upsertFeedback({
      callLogId,
      decisionKind: 'auto_routed',
      verdict,
      wrongFields: sanitizeWrongFields(req.body?.wrong_fields),
      note: typeof req.body?.note === 'string' ? req.body.note.slice(0, 500) : null,
      reviewedBy: req.technicianId,
      routeDecisionId: rawDecisionId || null,
      routeDecisionRevision: rawRevision || null,
    });
    res.json({ ok: true, call_log_id: callLogId, verdict });
  } catch (err) {
    // A stale view: the decision was refreshed or superseded since it loaded.
    if (err?.code === STALE_ROUTE_DECISION) return res.status(409).json({ error: err.message, code: STALE_ROUTE_DECISION });
    logger.error(`[admin-triage] auto-routed verdict failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to record verdict' });
  }
});

module.exports = router;
module.exports.transitionCore = transitionCore;
module.exports.__private = {
  heldConflictTaskDecision, sanitizeWrongFields, denyRejectsUnitEvidence, WRONG_FIELDS, VERDICTS,
  clearCallbackNumberHold, emailDisagreementConfirmed, streetLevelHoldStillPending, STREET_LEVEL_HOLD_OPEN_SQL,
  stampSaveContactNote, stampFamilyCardActions };
