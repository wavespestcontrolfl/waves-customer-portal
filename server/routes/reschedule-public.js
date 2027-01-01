/**
 * Public self-serve reschedule routes — /api/public/reschedule/:token.
 *
 * No auth. The scheduled_services.reschedule_token (64-char hex, minted by
 * migration 20260702000010) is the only gate, mirroring the /track/:token
 * model: rate limit mitigates brute force, 404 is reserved for bad/unknown
 * tokens, and every other edge case returns a well-shaped payload the
 * ReschedulePage renders.
 *
 * GET  /:token  — appointment summary + live open slots. Slots come from the
 *   same route-aware availability builder the public /book funnel uses
 *   (buildBookingAvailability), over the reschedule advance-days window
 *   (at least 21 days from today, widening with booking_config.advance_days_max),
 *   with the appointment's own row excluded from the occupied-route set so it
 *   doesn't block the slot it is moving out of.
 *
 * POST /:token/find-slots — Waves AI date/time search. Same natural-language
 *   parser the public /book funnel and the estimate page use (parseWhen),
 *   but clamped to the reschedule window [advance_days_min, max(advance_days_max, 21)]
 *   — the AI must never surface a date the page's own slot list wouldn't
 *   offer, so there is no 90-day specific-date reach here.
 *
 * POST /:token  — commit. The requested slot is re-validated against a fresh
 *   single-day availability run (a customer can only commit a slot the engine
 *   still offers — lunch/cap/route rules included), then committed through
 *   SmartRebooker.reschedule, which owns the advisory-lock + tech-route
 *   overlap conflict check, reschedule_log audit, and escalation flagging.
 *   A recurring visit moves just this one date — EXCEPT a big pull-forward
 *   (≥ REANCHOR_PULLFORWARD_DAYS earlier than the current date), which
 *   commits through SmartRebooker.rescheduleSeries so every later occurrence
 *   re-anchors to the new date (owner ruling 2026-07-13). Never allowLive:
 *   live/terminal visits 409. A pending visit whose time already passed is a
 *   MISSED visit and may be rebooked (eligibility returns missed:true).
 *
 * Post-commit (best-effort): AppointmentReminders.handleReschedule re-arms
 * the 72h/24h reminder row for the new time and sends the standard
 * appointment_rescheduled confirmation text (series re-anchors instead
 * re-arm every shifted occurrence silently and send ONE
 * appointment_series_rescheduled text); the dispatch board gets a live
 * job_update broadcast per moved row; the office gets the same internal
 * alert text a self-booked appointment fires. A shifted sibling landing on
 * an occupied window ABORTS the commit when it's near-term (rebooker clash
 * horizon) or when the occupant is a real booking; a beyond-horizon overlap
 * with a seeded placeholder commits WINDOWLESS at its cadence date (tech
 * kept), comes back flagged (occ.conflicted), and is parked as a
 * schedule_conflict admin notification here for retiming.
 */

const express = require('express');
const { isCustomerRecurringDispatchEnabled } = require('../services/auto-dispatch/config');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const logger = require('../services/logger');
const SmartRebooker = require('../services/rebooker');
const { noStore } = require('../middleware/no-store');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const { recordPageView } = require('../services/customer-page-views');
const failedConfirm = require('../services/reschedule-failed-confirm');
const { alertStuck } = require('../services/booking-page-alert');
const followUp = require('../services/reschedule-follow-up');
const { rescheduleRequestBoxLive } = require('../config/feature-gates');

// Token-keyed appointment data (address, visit window) — never cacheable.
router.use(noStore);
const { etDateString, addETDays, etParts, formatETDayDate } = require('../utils/datetime-et');
const { stampedDivergesSql } = require('../services/stamped-address');

// The customer-facing appointment verdict (status, dispatch-owned guard,
// missed-appointment rule) lives in a service so the promised-link worker
// reaches the SAME answer this page gives (codex #4293 r3 P2).
const { eligibility, apptDateStr, hhmm } = require('../services/reschedule-eligibility');
const { visitInsideMoveNoticeWindow, violatesSelfServeNotice, awaitingCustomerPick } = require('../services/scheduling/self-serve-notice');
const moveLimits = require('../services/scheduling/customer-move-limits');
const driveLimit = require('../services/scheduling/customer-drive-limit');
const { roundsOneOffWindow, roundsRegularDate } = require('../services/lawn-rounds');
const { isAssignable } = require('../services/technician-eligibility');
const { isAssessmentBooking } = require('../services/assessment-booking');
const { publicMoveReasonCode } = require('../services/rain-out');

// Token format: 64-char lowercase hex (matches encode(gen_random_bytes(32), 'hex')).
const TOKEN_RE = /^[a-f0-9]{64}$/;

// Owner ruling 2026-07-13: a BIG pull-forward on a recurring visit re-anchors
// the whole series (SmartRebooker.rescheduleSeries) so the plan's cadence
// follows the new date instead of leaving a long protection gap. "Big" =
// the new date is at least this many days EARLIER than the visit's current
// date. Push-backs and small nudges never re-anchor — only this visit moves,
// exactly as the page has always promised.
const REANCHOR_PULLFORWARD_DAYS = Math.max(
  1,
  Number(process.env.RESCHEDULE_REANCHOR_PULLFORWARD_DAYS) || 14
);

// The rebooker numbers a moved visit's day (placeMovedVisit) when its caller
// passes placeInRoute, whenever arrival-window routing is on. Stop numbers
// only: a customer call has no road spender, so nothing buys road times, and
// overlapAdvisory stays off, so the placement is not a staff save. Routing off
// or any reader failure: false.
function bookingPlacesInRoute() {
  try {
    const { arrivalWindowRoutingEnabled } = require('../services/scheduling/arrival-route');
    return typeof arrivalWindowRoutingEnabled === 'function' && arrivalWindowRoutingEnabled() === true;
  } catch (_err) {
    return false;
  }
}

// Days the target date sits EARLIER than the visit's current date (negative
// for push-backs). Both args are YYYY-MM-DD strings; UTC-noon parse avoids
// DST edges.
function pullForwardDays(currentDateStr, targetDateStr) {
  const cur = new Date(`${String(currentDateStr).split('T')[0]}T12:00:00Z`).getTime();
  const tgt = new Date(`${String(targetDateStr).split('T')[0]}T12:00:00Z`).getTime();
  if (!Number.isFinite(cur) || !Number.isFinite(tgt)) return 0;
  return Math.round((cur - tgt) / 86400000);
}

// True cadence membership ONLY. Booster-month extras share
// recurring_parent_id but carry is_recurring=false (admin-schedule booster
// creation — "the auto-extend path leaves them alone"), and moving a booster
// must never shift the underlying base plan. Genuine child occurrences carry
// is_recurring=true themselves, so the flag alone is the right gate.
function isSeriesVisit(svc) {
  return !!svc?.is_recurring;
}

// Quick Move "let the customer pick a day" (owner 2026-11-01): a visit handed to
// the customer and still WAITING for its time (awaitingCustomerPick:
// customer_pick_by set, no start) is a SINGLE-visit move. Its date is a
// placeholder (the hand-off parks it a week out), so a pick measured from it must
// never shift the plan's later visits. Once any writer gives it a time (the pick,
// Auto-Dispatch, a staff edit or move) it is an ordinary visit again, whatever
// that writer did with the marker. Not behind the gate: a link already sent keeps
// working after a kill.

// Collective anchoring (owner ruling 2026-07-30, supersedes the 07-13
// pull-forward-only rule when the gate is on): a recurring series anchors
// to the LAST TREATMENT — any date move of a series visit shifts every
// later occurrence by the same delta, both directions, any size. Residual
// protects ~90 days from actual application and billing is per
// application, so the interval follows the visit that actually happened:
// no coverage gaps for the customer, no compressed intervals for Waves.
// Same-date (time-only) moves have no delta and never touch the series.
// Dark until Adam flips GATE_COLLECTIVE_SERIES_ANCHOR; kill = unset.
function collectiveAnchorActive() {
  return process.env.GATE_COLLECTIVE_SERIES_ANCHOR === 'true';
}

// Next-visit date beside Confirm (owner 2026-10-09: show every plan shift
// before the customer confirms). Dark until GATE_RESCHEDULE_NEXT_VISIT_DATE
// is set; kill = unset. Read at call time.
function nextVisitDateActive() {
  return process.env.GATE_RESCHEDULE_NEXT_VISIT_DATE === 'true';
}

// Size rule for lawn rounds (owner 2026-10-31): under collective anchoring a
// lawn_rounds_9 visit moves ALONE for a date within `maxDays` of its regular
// date inside its round; a bigger move re-anchors as before. This is the rule
// the page DISCLOSES (payload.roundsOneOff) and the POST pins. Null for every
// other visit, and while collective anchoring is off (the legacy pull-forward
// rule then decides, unchanged).
function roundsOneOffTerms(svc) {
  if (!isSeriesVisit(svc) || awaitingCustomerPick(svc) || !collectiveAnchorActive()) return null;
  const w = roundsOneOffWindow(svc.recurring_pattern, roundsRegularDate(svc));
  return w ? { maxDays: w.maxDays, fromDate: w.fromDate, roundStart: w.roundStart, roundEnd: w.roundEnd, start: w.start, end: w.end } : null;
}

// What the page and the pin compare: the terms without the derived window.
function disclosedRoundsOneOff(svc) {
  const t = roundsOneOffTerms(svc);
  return t ? { maxDays: t.maxDays, fromDate: t.fromDate, roundStart: t.roundStart, roundEnd: t.roundEnd } : null;
}

// True when the offered date is one the size rule moves alone.
function roundsOneOffDate(svc, dateStr) {
  const t = roundsOneOffTerms(svc);
  const day = String(dateStr || '').slice(0, 10);
  return !!t && day >= t.start && day <= t.end;
}

// { currentDate, byDate: { <offered date>: <next visit's new date> } } for a
// series visit under collective anchoring, else null. Decoration only: any
// failure returns null and the page keeps its general plan note.
async function loadNextVisitShift(svc, availability) {
  if (!nextVisitDateActive() || !isSeriesVisit(svc) || awaitingCustomerPick(svc) || !collectiveAnchorActive()) return null;
  // A one-off date of a rounds visit moves nothing else: no next-visit line for it.
  const dates = (availability?.days || []).map((day) => day.date).filter((d) => d && !roundsOneOffDate(svc, d));
  if (!dates.length) return null;
  try {
    const shift = await SmartRebooker.projectNextVisitDates(svc.id, dates);
    return shift && Object.keys(shift.byDate).length ? shift : null;
  } catch (err) {
    logger.warn(`[reschedule-public] next-visit projection failed for ${svc.id}: ${err.message}`);
    return null;
  }
}

// The next-visit line the page showed must match what the series move does
// (GATE_RESCHEDULE_NEXT_VISIT_DATE). `nextVisit` is the mover's own verdict
// from inside its locked transaction ({ currentDate, newDate } of the first
// later movable visit; newDate null = kept in place), so this compares the
// page to the write itself and reads nothing. True = mismatch.
// Same conditions as loadNextVisitShift: outside them the page named nothing.
function nextVisitDisclosureMismatch(svc, body, nextVisit) {
  if (!nextVisitDateActive() || !isSeriesVisit(svc) || awaitingCustomerPick(svc) || !collectiveAnchorActive()) return false;
  const day = (value) => String(value || '').slice(0, 10) || null;
  const moves = !!(nextVisit?.newDate && nextVisit.currentDate && nextVisit.newDate !== nextVisit.currentDate);
  const expectedTo = moves ? nextVisit.newDate : null;
  const expectedFrom = moves ? nextVisit.currentDate : null;
  return day(body?.disclosed_next_visit_date) !== expectedTo
    || day(body?.disclosed_next_visit_current_date) !== expectedFrom;
}

// Customer move limits (GATE_RESCHEDULE_MOVE_LIMITS, owner 2026-10-09; rules
// in services/scheduling/customer-move-limits.js). Null = no limit.
const MOVE_LIMIT_MESSAGE = "Let's find a time that works. Text or call us at (941) 297-5749 and our team will set it up.";
// { limit, blocked }: `blocked` = a first visit past its online moves, or a
// visit that took its day's moves (GATE_RESCHEDULE_CAP_ALL, every customer):
// the office sets the time.
async function loadMoveLimit(svc, elig) {
  const limit = await moveLimits.loadMoveLimit(svc, { database: db, missed: !!elig?.missed });
  const capped = await moveLimits.dayCapReached(svc, { database: db });
  return { limit, blocked: !!limit?.firstVisitBlocked || capped };
}

// A search whose times were all too far off route shows the closer days instead.
const DRIVE_LIMIT_SEARCH_SUMMARY = "We don't have a route near you then. Here are the open times that work.";

function searchSummary(when, availability) {
  const { summarizeWindow } = require('../services/scheduling/parse-when');
  const count = (availability.days || []).reduce((n, d) => n + (Array.isArray(d.slots) ? d.slots.length : 0), 0);
  return summarizeWindow(when, { count, nearby: availability.nearby });
}

function moveLimitError() {
  return Object.assign(new Error(MOVE_LIMIT_MESSAGE), { statusCode: 409, isOperational: true, code: 'MOVE_LIMIT' });
}

// GET and the search: the page verdict with the move limit folded in. A
// blocked first visit reads as not reschedulable with reason `move_limit`
// (and code MOVE_LIMIT, which the search path reloads on); every other
// visit keeps its verdict and carries its limit.
async function pageEligibilityWithLimit(svc) {
  const elig = await pageEligibility(svc);
  if (!elig.ok) return { elig, limit: null };
  const { limit, blocked } = await loadMoveLimit(svc, elig);
  return { elig: blocked ? { ok: false, reason: 'move_limit', code: 'MOVE_LIMIT' } : elig, limit };
}

// The whole booking range, built with the arguments GET uses (the range also
// decides mid-route offers, so a narrower build could count other times).
// The search and Confirm use it to reach GET's answer on whether the
// late-move limit applies. Null when there is no limit to decide. A failed
// build is not "no limit": when the limit's date is inside the range the
// answer is unknown, so the request fails with a retry (503) and neither
// shows nor commits a date the limit may hold back. A limit at or past the
// end of the range drops nothing, so a failed build there applies none.
async function fullRangeForLimit(svc, limit, range, config) {
  // Only a limit date inside the range needs the list. One before the range
  // leaves no time inside it, one at or past its end drops nothing, and a
  // visit with no allowance has none: the answer is "not applied" unbuilt.
  const inRange = limit?.lastDate
    && limit.lastDate >= String(range.rangeFrom).slice(0, 10)
    && limit.lastDate < String(range.rangeTo).slice(0, 10);
  if (!inRange) return null;
  let full = null;
  try {
    full = await buildAvailabilityForService(svc, { ...range, config, routeOffers: 'list' });
  } catch (err) {
    logger.warn(`[reschedule-public] move-limit availability failed for ${svc.id}: ${err.message}`);
  }
  // No list (the build threw, or the address did not resolve this time).
  if (!full) {
    throw Object.assign(new Error('Scheduling is unavailable right now. Please try again in a moment.'), {
      statusCode: 503, isOperational: true, code: 'LIMIT_UNAVAILABLE',
    });
  }
  return full;
}

// { availability, payload } for a list this page returns: the days the limit
// drops are removed and `payload` carries `moveLimit` (or nothing).
function applyMoveLimit(limit, full, shown, range) {
  return moveLimits.applyLimit(limit, full, shown, { rangeTo: range.rangeTo });
}

// The 30-minute drive limit (owner 2026-12-26, services/scheduling/customer-drive-limit.js) covers a recurring
// customer's plan visit, boosters included. Free callbacks, included follow-ups, missed visits, visits waiting for
// the customer's pick and one-time visits keep every time.
function driveLimitCovers(svc, elig) {
  if (svc.is_callback || svc.followup_included) return false;
  return !!(svc.is_recurring || svc.recurring_parent_id) && !elig.missed && !awaitingCustomerPick(svc);
}

// The whole booking range that decides the drive limit for a search, as GET lists it. The late-move limit's own
// full build is reused; otherwise one is built, only when the search found a far time. Null = nothing to decide, or
// the build failed: the limit saves drive time and is no promise, so the search then keeps its times. The second
// build takes the map pin the search's own build found, so a visit with no stored pin is looked up once.
async function driveLimitRange(svc, elig, { limit, fullRange, shown, range, config }) {
  if (!driveLimitCovers(svc, elig)) return null;
  if (fullRange) return applyMoveLimit(limit, fullRange, fullRange, range).availability;
  if (!driveLimit.hasFarTime(shown)) return null;
  try {
    return await buildAvailabilityForService({ ...svc, ...shown[BUILT_AT] }, { ...range, config, offer: !limit?.lastDate, routeOffers: 'list' });
  } catch (err) {
    logger.warn(`[reschedule-public] drive-limit availability failed for ${svc.id}: ${err.message}`);
    return null;
  }
}

// The drive limit on a list the late-move limit already cut (`limited`), so its 3 closer days are days the customer
// still sees and the two limits together cannot empty the page. `noTimeSoon` is read again off what is left.
function applyDriveLimit(svc, elig, limited, whole = limited.availability) {
  if (!whole || !driveLimitCovers(svc, elig)) return limited;
  const { availability, replaced } = driveLimit.applyDriveLimit(whole, limited.availability);
  const moveLimit = limited.payload.moveLimit;
  if (!moveLimit) return { ...limited, availability, replaced };
  const noTimeSoon = moveLimits.noTimeSoon(driveLimit.applyDriveLimit(whole, whole).availability);
  return { availability, replaced, payload: { ...limited.payload, moveLimit: { ...moveLimit, noTimeSoon } } };
}

// True when the visit is not on the date, start, status and plan cadence this
// request loaded it with (another tab moved, rebooked or closed it), or cannot be
// read again.
async function visitChangedSince(svc, database = db) {
  let current = null;
  try { current = await loadById(svc.id, database); } catch { /* unreadable = changed */ }
  const visitHold = require('../services/visit-hold');
  return !current
    || apptDateStr(current.scheduled_date) !== apptDateStr(svc.scheduled_date)
    || hhmm(current.window_start) !== hhmm(svc.window_start)
    || current.status !== svc.status
    || visitHold.rowIsHeld(current) !== visitHold.rowIsHeld(svc)
    || cadenceChangedSince(svc, current);
}

// True, with the move-limit gate set, when the visit as read again gives
// another late-move allowance than the one this request loaded: a changed
// stored cadence, or (a legacy plan row) a changed service or catalog cadence.
// `other` carries `catalog_frequency` as selectSvc loads it.
function cadenceChangedSince(svc, other) {
  if (!moveLimits.moveLimitsEnabled() || !other) return false;
  return moveLimits.allowanceDays(svc) !== moveLimits.allowanceDays(other);
}

// The locked row for the move guard, with its service's catalog cadence read
// on the same transaction (the allowance of a legacy plan row comes from it).
async function withCatalogCadence(locked, trx) {
  if (!moveLimits.moveLimitsEnabled() || !locked?.service_id) return locked;
  const service = await trx('services').where({ id: locked.service_id }).first('frequency');
  return { ...locked, catalog_frequency: service?.frequency || null };
}

// Confirm: refuses (409 MOVE_LIMIT, through the error handler) a move a limit
// does not allow: a blocked first visit, or a date past a late-move limit
// that applies. The page reloads on MOVE_LIMIT and shows what GET now offers.
async function assertMoveLimitAllows(svc, elig, range, config, date) {
  const { limit, blocked } = await loadMoveLimit(svc, elig);
  const late = !blocked && limit?.lastDate && date > limit.lastDate
    && moveLimits.lateLimitApplies(limit, await fullRangeForLimit(svc, limit, range, config), range.rangeTo);
  if (blocked || late) {
    throw Object.assign(new Error(MOVE_LIMIT_MESSAGE), { statusCode: 409, isOperational: true, code: 'MOVE_LIMIT' });
  }
}

// GATE_RESCHEDULE_CAP_ALL: a repeat move inside the correction window sends no
// notice of its own; once the visit has been quiet that long the confirmation
// sweep sends one with the latest time. handleReschedule's options argument, as
// a spread: none when the move sends its notice as before (gate off, a first
// move, an unreadable history).
async function rescheduleNoticeOptions(svc) {
  return await moveLimits.repeatMoveInWindow(svc, { database: db })
    ? [{ deferNoticeMinutes: moveLimits.CORRECTION_MINUTES }]
    : [];
}

// GATE_DAY_ONLY_PROMISE part B2: what the customer chose for the new slot, as handleReschedule options. The picker's slots are
// hour picks, so they pass 'set_time' (a later part adds an "any time that day" choice that passes 'day'); previousDate is the
// date the visit moved from.
function dayPromiseMoveOptions(svc, timePromise) {
  return { timePromise, previousDate: apptDateStr(svc.scheduled_date) };
}

// GATE_DAY_ONLY_PROMISE part B3: the rebooker option that records the customer's own hour for a single move. Since owner
// 2026-11-26 ("lock waves assessments, but clear the rest") only a Waves Assessment's pick records "the customer asked for
// this time": any other visit the customer moves here stays free for the night run until its reminders. `svc` is the visit
// being moved (none: not an assessment).
async function dayPromiseMoveIntent(svc) {
  return svc && await isAssessmentBooking(svc) ? { customerAskedTime: true } : {};
}

// handleReschedule's options for a customer move: the repeat-move deferral and the day-promise choice, as a spread (none
// when both are absent).
async function moveNoticeArgs(svc, timePromise) {
  const deferral = await rescheduleNoticeOptions(svc);
  const dayOptions = dayPromiseMoveOptions(svc, timePromise);
  return Object.keys(dayOptions).length ? [{ ...dayOptions, ...(deferral[0] || {}) }] : deferral;
}

// True when committing `targetDateStr` for this visit re-anchors the series.
function shouldReanchor(svc, targetDateStr) {
  if (!isSeriesVisit(svc) || awaitingCustomerPick(svc)) return false;
  if (collectiveAnchorActive()) {
    const target = String(targetDateStr || '').slice(0, 10);
    return !!target && apptDateStr(svc.scheduled_date) !== target && !roundsOneOffDate(svc, target);
  }
  return pullForwardDays(apptDateStr(svc.scheduled_date), targetDateStr) >= REANCHOR_PULLFORWARD_DAYS;
}

// True when ANY date in [rangeFrom, rangeTo] would re-anchor this visit's
// series if picked (Codex round 1 P1 on PR #5267, PRRT_kwDOR3YQi86mzgqT): a
// re-anchor commits through rescheduleSeries, which always nulls route_order
// and never reads capacityPlacement — so a mid-route insertion offer built
// for a date the commit would actually re-anchor is a promise the commit
// can't keep. For a SINGLE-day range (rangeFrom === rangeTo — the commit
// route's own anti-forgery rebuild, buildAvailabilityForService below,
// always calls it that way) this is the EXACT same predicate shouldReanchor
// evaluates for that date, so the offer and the commit's re-check can never
// disagree. For a multi-day range (the GET picker, the find-slots search)
// it is deliberately conservative: `rangeFrom` is the range's EARLIEST
// candidate — the one with the largest pull-forward, so the one most likely
// to re-anchor — and finding it inside the re-anchor zone disables
// capacityPlacement for the WHOLE call rather than trying to split a single
// buildBookingAvailability build's insertion policy per day. That only
// under-offers insertion for a non-recurring-adjacent date sharing the
// build with a re-anchoring one; it never over-offers one the commit would
// refuse.
// `singleMove`: the caller commits ONE visit and never a series re-anchor, so nothing here can re-anchor.
function pickerMayReanchor(svc, rangeFrom, rangeTo, singleMove) {
  if (singleMove || !isSeriesVisit(svc) || awaitingCustomerPick(svc)) return false;
  const currentDateStr = apptDateStr(svc.scheduled_date);
  if (collectiveAnchorActive()) {
    if (rangeFrom === currentDateStr && rangeTo === currentDateStr) return false;
    // A rounds visit: the range stays a single move only when it sits wholly inside the one-off window.
    const t = roundsOneOffTerms(svc);
    return !t || rangeFrom < t.start || rangeTo > t.end;
  }
  return pullForwardDays(currentDateStr, rangeFrom) >= REANCHOR_PULLFORWARD_DAYS;
}

// GET→POST scope pin (codex P1, hardened r2): the page disclosed whether a
// date move shifts the whole series (payload.collectiveAnchor) AND against
// which current date that promise was framed. A series commit is rejected
// (409 SCOPE_CHANGED → the page reloads and re-discloses) when:
//   - the disclosure is ABSENT — fail closed: a pre-deploy page left open
//     across the gate flip omits the field, and honoring its commit could
//     shift a series the page promised was a single move;
//   - the disclosed mode no longer matches the gate (flip in either
//     direction between render and commit);
//   - the anchor DATE moved since the render (dispatch race) — the
//     date-vs-time-only scope decision was framed against the rendered
//     date, so a moved anchor invalidates it both ways.
// Non-series visits never pin: scope disclosure only exists for series.
function seriesScopeMismatch(svc, body) {
  if (!isSeriesVisit(svc)) return false;
  const disclosed = body?.disclosed_collective;
  if (typeof disclosed !== 'boolean') return true;
  if (disclosed !== (collectiveAnchorActive() && !awaitingCustomerPick(svc))) return true;
  // Older pages omit this field: they can retain legacy behavior while dark,
  // but must refresh before consenting to newly enabled future placement.
  const placementDays = isCustomerRecurringDispatchEnabled() ? 3 : null;
  if ((body?.disclosed_future_placement_days ?? null) !== placementDays) return true;
  const disclosedDate = String(body?.disclosed_current_date || '').slice(0, 10);
  if (!disclosedDate || disclosedDate !== apptDateStr(svc.scheduled_date)) return true;
  return roundsOneOffMismatch(svc, body);
}

// The size rule the page disclosed (payload.roundsOneOff) must be the one the
// server holds now. A lawn rounds visit with the field ABSENT fails closed (a
// page left open across the deploy would promise the old all-moves-shift
// copy); any other visit expects none. The comparison covers the maxDays, the
// regular date and the round bounds, so every date the page called "only this
// visit" is one the commit moves alone.
function roundsOneOffMismatch(svc, body) {
  const want = disclosedRoundsOneOff(svc);
  const sent = body?.disclosed_rounds_one_off ?? null;
  if (!want || !sent) return !!want !== !!sent;
  return ['maxDays', 'fromDate', 'roundStart', 'roundEnd'].some((key) => sent[key] !== want[key]);
}

// Gate off: the request route does not exist, so it answers 404 before any limiter counts the call. index.js mounts this
// ahead of the global /api/ limiter.
// Raw-path match, case-insensitive like Express routing.
function requestBoxPreGuard(req, res, next) {
  const boxRequest = req.method === 'POST' && /^\/[^/]+\/request\/?$/i.test(req.path || '');
  if (!boxRequest || rescheduleRequestBoxLive()) return next();
  return res.status(404).json({ error: 'Not found' });
}

router.use(rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many requests. Please try again in a minute.' },
}));

// Tighter limiter on the commit — actual writes.
const writeLimiter = () => rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many attempts. Please try again in a minute.' },
});
const commitLimiter = writeLimiter();
// Its own count, so messages to the office never use up a customer's tries at moving the visit.
const requestLimiter = writeLimiter();

// AI search spends a model call per request — same budget as the estimate
// page's find-slots limiter.
const findSlotsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many searches. Please try again in a minute.' },
});

// '14:00' → '2:00 PM' — for responses that echo a window the availability
// engine didn't label (e.g. the idempotent-replay short-circuit).
function label12(t) {
  const parts = hhmm(t);
  if (!parts) return null;
  const [h, m] = parts.split(':').map(Number);
  if (Number.isNaN(h)) return parts;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 || 12;
  return `${hour12}:${String(m || 0).padStart(2, '0')} ${suffix}`;
}

// Grouped-stop creation was retired 2026-10-22; keep the async signature and
// export for callers (billing-v2, pageEligibility) while delegating straight
// to the single-row eligibility verdict.
async function eligibilityAsync(svc, now = new Date()) {
  return eligibility(svc, now);
}

// Self-serve MOVE notice window (owner ruling 2026-09-23; split from the
// book window 2026-09-28, SELF_SERVE_MOVE_NOTICE_HOURS) layered ON TOP of
// eligibilityAsync's verdict: refuse even an otherwise-eligible visit that
// itself starts within the move notice window. A MISSED visit is being
// REBOOKED — its own past start is irrelevant — so the notice rule doesn't
// apply to it. Kept OUT of services/reschedule-eligibility.js: that module
// is shared with the call-driven promised-link worker, which the notice
// rule must not reach (self-serve only).
function isUnheldMoveNoticeBlocked(svc, now = new Date()) {
  return !require('../services/visit-hold').rowIsHeld(svc) && visitInsideMoveNoticeWindow(svc, now);
}

function withSelfServeNotice(elig, svc, now = new Date()) {
  if (elig.ok && !elig.missed && isUnheldMoveNoticeBlocked(svc, now)) {
    return { ok: false, reason: 'self_serve_notice' };
  }
  return elig;
}

// One column list for every loader of this page's visit row: the token route
// (loadByToken) and the id loader the texting AI's offers use (loadById), so
// both read the visit through exactly the same booked-property COALESCEs.
// A list of values reads them all (loadByIds).
function selectSvc(column, value, database = db) {
  const many = Array.isArray(value);
  return database('scheduled_services as s')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('services as sv', 's.service_id', 'sv.id')
    [many ? 'whereIn' : 'where'](column, value)
    [many ? 'select' : 'first'](
      's.id',
      's.customer_id',
      's.technician_id',
      's.scheduled_date',
      's.window_start',
      's.window_end',
      's.status',
      's.source_action',
      's.customer_confirmed',
      // The catalog row decides the visit's service line (offerTechnicianScope).
      's.service_id',
      's.service_type',
      's.service_key_snapshot',
      's.estimated_duration_minutes',
      's.is_recurring',
      's.visit_id',
      's.recurring_pattern',
      's.recurring_interval_days',
      // The lawn rounds size rule measures a move from the visit's regular (cadence) date.
      's.date_exception',
      's.date_exception_cadence_date',
      // Callbacks and included follow-ups are not plan visits (move limits).
      's.is_callback',
      's.followup_included',
      // A legacy plan row's cadence (move limits: catalogCadence).
      'sv.frequency as catalog_frequency',
      's.recurring_parent_id',
      's.self_booking_id',
      // Office approval to move inside the notice window (owner 2026-10-06);
      // visitInsideMoveNoticeWindow reads it.
      's.office_move_approved_for',
      // Quick Move customer-pick hand-off: a windowless visit with this set is
      // not "too soon to move" (visitInsideMoveNoticeWindow) and never re-anchors.
      's.customer_pick_by',
      // An Auto-Dispatch placement after the pick-by instant (autoPlacedAfterPick).
      's.last_auto_dispatch_at',
      'c.first_name as cust_first_name',
      'c.last_name as cust_last_name',
      'c.phone as customer_phone',
      // Availability must be computed around the BOOKED property, not the
      // customer's primary mirror (codex round-7 P1): stamped fields win
      // under the same output names, and coords follow the divergence rule —
      // a divergent stamp with no visit coords leaves lat/lng null so
      // buildAvailabilityForService geocodes the (stamped) address text.
      database.raw('COALESCE(s.service_address_line1, c.address_line1) as address_line1'),
      database.raw('COALESCE(s.service_address_city, c.city) as city'),
      database.raw('COALESCE(s.service_address_state, c.state) as state'),
      database.raw('COALESCE(s.service_address_zip, c.zip) as zip'),
      database.raw(`COALESCE(s.lat, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.latitude END) as latitude`),
      database.raw(`COALESCE(s.lng, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.longitude END) as longitude`),
      'c.deleted_at as customer_deleted_at',
      // C4 (codex GH r4 P1): the account's activity gates every mutation on
      // this tokenized page — a cancelled customer's portal is read-only,
      // and a surviving visit's reschedule link must not stay a side door.
      'c.active as customer_active',
      ...require('../services/visit-hold').heldColumn('s.'),
    );
}

async function loadByToken(token) {
  return selectSvc('s.reschedule_token', token);
}

async function loadById(id, database = db) {
  return selectSvc('s.id', id, database);
}

const loadByIds = (ids) => selectSvc('s.id', ids);

// The page's own GET verdict (account state, eligibility incl. grouped
// visits, then the self-serve move notice window) as one call — the texting
// AI's offers must refuse exactly the visits this page refuses.
async function pageEligibility(svc, now = new Date(), database = db) {
  return withSelfServeNotice(accountInactive(svc)
    ? { ok: false, reason: 'account_inactive' }
    : await eligibilityAsync(svc, now, database), svc, now);
}

// FAIL CLOSED on the account, not just the appointment (C4, codex GH r4
// P1): reschedule tokens never expire, so a visit that survived a
// cancellation keeps a live mutation link after the portal itself went
// read-only. Only an EXPLICITLY active customer may confirm or move a
// visit through this route — false, NULL, or an unreadable join all
// refuse (same explicit-stamp rule as the cancelled-portal middleware).
function accountInactive(svc) {
  return svc.customer_active !== true;
}

// ── "Moved for weather" banner context (GATE_RAINOUT_MOVE_BANNER) ────────
// The rain-out flow (services/rain-out.js) moves the visit first and texts a
// short link to this page; the banner tells the rest of the story — the
// was/now slots and the forecast on both days. Present ONLY when the visit's
// newest reschedule_log row is a recent weather move it is still sitting on:
// any later move (customer, dispatch) supersedes the rain-out narrative, so
// the banner disappears rather than describing a stale transition.
// The non-weather Quick Move reasons (GATE_QUICKMOVE_EXTRA_REASONS) ride the
// same flow: the banner narrates the was/now move with a schedule heading
// and no rain chips. Reason-code allow-listing and privacy projection
// (mapping internal `tech_sick` / `tech_injury` and `_series` variants to
// `tech_emergency`) live in services/rain-out.js `publicMoveReasonCode`.
// Waves-initiated actors only: a customer answering an earlier reply-based
// rain-out SMS logs initiated_by='customer_sms' with the original weather_*
// reason kept (reschedule-sms.js) — that move is the customer's own pick,
// not a move Waves made for weather, and must supersede the banner rather
// than be narrated by it (codex r3 P2).
const WEATHER_MOVE_INITIATORS = new Set(['tech', 'admin', 'weather_auto']);
const WEATHER_MOVE_MAX_AGE_DAYS = 14;

async function loadWeatherMove(svc, now = new Date()) {
  if (process.env.GATE_RAINOUT_MOVE_BANNER !== 'true') return null;
  const log = await db('reschedule_log')
    .where({ scheduled_service_id: svc.id })
    .orderBy('created_at', 'desc')
    .first('reason_code', 'initiated_by', 'original_date', 'original_window', 'new_date', 'new_window', 'created_at', 'notes');
  // A Quick Move hand-off ("let the customer pick a day") logs its reason like a
  // move but chose no slot: the page tells that story itself (customerPick /
  // autoPlacedFromPick), never as a weather move.
  if (log && log.notes === 'customer_pick') return null;
  // Series rain-outs log '<reason>_series' (rescheduleSeries) and internal
  // employee-health moves log `tech_sick` / `tech_injury`. `publicMoveReasonCode`
  // strips `_series`, projects private internal codes to `tech_emergency`, and
  // fails closed to null for any unknown code.
  const reasonCode = publicMoveReasonCode(log?.reason_code);
  if (!log || !reasonCode) return null;
  if (!WEATHER_MOVE_INITIATORS.has(log.initiated_by)) return null;
  const ageMs = now - new Date(log.created_at);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > WEATHER_MOVE_MAX_AGE_DAYS * 86400000) return null;
  // Still on the moved-to slot? Compare the log's landing date/start against
  // the row's live values (windows log as 'HH:MM:SS-HH:MM:SS').
  if (apptDateStr(log.new_date) !== apptDateStr(svc.scheduled_date)) return null;
  const loggedStart = hhmm(String(log.new_window || '').split('-')[0] || null);
  if (loggedStart && hhmm(svc.window_start) && loggedStart !== hhmm(svc.window_start)) return null;

  // Rain percentage chips were removed from the customer reschedule banner
  // (owner 2026-12-15: "remove page %"); keep null keys for payload shape
  // compatibility and skip the NWS forecast lookup.
  return {
    reasonCode,
    from: {
      date: apptDateStr(log.original_date),
      windowStart: hhmm(String(log.original_window || '').split('-')[0] || null),
    },
    to: {
      date: apptDateStr(svc.scheduled_date),
      windowStart: hhmm(svc.window_start),
    },
    fromChance: null,
    toChance: null,
  };
}

// ── Quick Move "let the customer pick a day" (owner 2026-11-01) ──────────
// The page's story for a visit the office or technician handed to the customer
// (customer_pick_by set). Waiting: the hand-off cleared the window, so the visit
// has no time until the customer picks one. Auto-placed: nobody picked, and
// Auto-Dispatch booked it after the pick-by instant (its placement keeps the
// marker and stamps last_auto_dispatch_at). Not behind the gate: a link already
// sent keeps working after a kill. Waiting = awaitingCustomerPick.
function autoPlacedAfterPick(svc) {
  if (!svc?.customer_pick_by || !svc.window_start || !svc.last_auto_dispatch_at) return false;
  return new Date(svc.last_auto_dispatch_at).getTime() > new Date(svc.customer_pick_by).getTime();
}

// A waiting visit's page lists up to 6 route-fit times, one per date (booking.js
// curateSlots' opt-in count); every other visit keeps the default 4. {} adds no
// key, so every other build's arguments are unchanged. The texting AI's callers
// of buildAvailabilityForService read only `days`, which the count never touches.
const PICK_BEST_SLOT_COUNT = 6;
function pickSlotCount(svc) {
  return awaitingCustomerPick(svc) ? { bestSlotCount: PICK_BEST_SLOT_COUNT } : {};
}

// "Wed, Nov 4 at 8 PM" (ET). The clock comes from etParts, so the AM/PM spacing
// is the same on every ICU build.
function pickByLabel(at) {
  const { hour, minute } = etParts(at);
  const clock = `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''} ${hour >= 12 ? 'PM' : 'AM'}`;
  return `${formatETDayDate(at)} at ${clock}`;
}

// The newest reschedule_log row the hand-off wrote: the visit's ORIGINAL date
// and window, and the Quick Move reason (one of the reason codes above; anything
// else reads as no reason). The row is marked `notes = 'customer_pick'` with the
// reason in reason_code, as a Quick Move logs it; rows from before that carry
// reason_code 'customer_pick' with the reason in notes. Null when there is no
// row or the read fails: the page then names no original date.
async function loadPickHandoff(svc) {
  try {
    const row = await db('reschedule_log')
      .where({ scheduled_service_id: svc.id })
      .where(function handOffRow() { this.where('notes', 'customer_pick').orWhere('reason_code', 'customer_pick'); })
      .orderBy('created_at', 'desc')
      .first('original_date', 'original_window', 'reason_code', 'notes');
    if (!row) return null;
    const reason = row.reason_code === 'customer_pick' ? row.notes : row.reason_code;
    return {
      date: apptDateStr(row.original_date),
      windowStart: hhmm(String(row.original_window || '').split('-')[0] || null),
      reasonCode: publicMoveReasonCode(reason),
    };
  } catch (err) {
    logger.warn(`[reschedule-public] customer-pick log read failed for ${svc.id}: ${err.message}`);
    return null;
  }
}

// GET payload fields for a handed-off visit: `customerPick` while the customer
// may still pick, `autoPlacedFromPick` once Auto-Dispatch booked it for them.
// {} for every other visit (no query), so their payload is unchanged.
async function customerPickFields(svc, now = new Date()) {
  const waiting = awaitingCustomerPick(svc);
  if (!waiting && !autoPlacedAfterPick(svc)) return {};
  const handoff = await loadPickHandoff(svc);
  if (!waiting) {
    return {
      autoPlacedFromPick: {
        from: handoff ? { date: handoff.date, windowStart: handoff.windowStart } : null,
        to: { date: apptDateStr(svc.scheduled_date), windowStart: hhmm(svc.window_start) },
      },
    };
  }
  const pickBy = new Date(svc.customer_pick_by);
  return {
    customerPick: {
      pickBy: pickBy.toISOString(),
      pickByLabel: pickByLabel(pickBy),
      deadlinePassed: now.getTime() >= pickBy.getTime(),
      originalDate: handoff ? handoff.date : null,
      originalWindowStart: handoff ? handoff.windowStart : null,
      reasonCode: handoff ? handoff.reasonCode : null,
    },
  };
}

// Self-serve reschedule offers at least 21 days out (owner ruling 2026-12-03),
// widening further if booking_config.advance_days_max is raised above 21.
const RESCHEDULE_ADVANCE_DAYS_MAX = 21;

function rescheduleMaxDays(config) {
  const configured = Number(config?.advance_days_max);
  const base = Number.isFinite(configured) && configured >= 0 ? configured : RESCHEDULE_ADVANCE_DAYS_MAX;
  return Math.max(base, RESCHEDULE_ADVANCE_DAYS_MAX);
}

// The reschedule window starts at booking_config.advance_days_min and reaches
// at least RESCHEDULE_ADVANCE_DAYS_MAX days out: [today + advance_days_min, today + max(advance_days_max, 21)].
function bookingRange(config, now = new Date()) {
  return {
    rangeFrom: etDateString(addETDays(now, config.advance_days_min ?? 0)),
    rangeTo: etDateString(addETDays(now, rescheduleMaxDays(config))),
  };
}

// parseWhen options for the AI search: clamped to the reschedule window on
// BOTH ends — unlike /book's find-slots (which opens the horizon to
// MAX_BOOKING_HORIZON_DAYS for a named date), the search here never surfaces
// a date the page's own slot list wouldn't offer, because POST /:token
// rejects anything outside bookingRange().
function searchParseOpts(config, now = new Date()) {
  const maxDaysOut = rescheduleMaxDays(config);
  return {
    now,
    minDaysOut: config.advance_days_min ?? 0,
    maxDaysOut,
    defaultWindowDays: maxDaysOut,
  };
}

// Each visit stays with its own technician (owner 2026-10-25; the night run's
// GATE_AUTO_DISPATCH_KEEP_TECH rule, the rain pass, the office and phone moves
// and the Intelligence Bar all keep it). So a visit whose technician can still
// take work (technician-eligibility isAssignable) is offered that technician's
// times only, and the commit saves the technician of its own anti-forgery
// rebuild (this same builder), so it keeps that one. A visit with no technician, or one whose
// technician can no longer take work, gets /book's line and territory ranking
// while GATE_SERVICE_LINE_MAP=live (serviceLines; a Waves Assessment takes the
// line its lead asked for; not live = no line read, as funnelServiceLines). With one assignable
// technician the offers are the same as before.
async function offerTechnicianScope(svc) {
  if (svc.technician_id) {
    const tech = await db('technicians').where({ id: svc.technician_id }).first('employment_status', 'field_dispatchable');
    if (isAssignable(tech)) return { technicianId: svc.technician_id };
  }
  const { lineMapLive, liveServiceLine } = require('../services/scheduling/line-technician');
  if (!lineMapLive()) return {};
  const line = await liveServiceLine(db, {
    serviceId: svc.service_id || null, serviceKey: svc.service_key_snapshot || null, serviceType: svc.service_type || null,
    customerId: svc.customer_id || null,
  });
  return line ? { serviceLines: [line] } : {};
}

// The pin for a visit with none of its own. Before GATE_RESCHEDULE_CAP_ALL every
// call (each page view, search and commit check) made its own billed Google
// request that nothing kept. With the gate on, the address goes through the
// memoized strict services/geocoder.js, which asks Google once per address and
// keeps the answer (a refusal too: no street-level match, outside the service
// area, no result), then the pin is saved on the visit. A refusal leaves the
// visit unplaced (no offers; the page hands it to the office) rather than
// paying again. A transient failure (nothing memoized) keeps the old lookup.
async function resolveVisitPin(svc, address, resolveBookingCoords) {
  if (!moveLimits.moveCapAllEnabled()) {
    return resolveBookingCoords({ address: address || null, city: svc.city || null });
  }
  if (address) {
    // Existing-visit rescheduling preserves street-level pins outside the
    // new-customer admission boundary (owner 2026-12-17: exclusion is new leads only).
    const { location, permanent } = await require('../services/geocoder').geocodeAddressWithStatus(address, { requireInServiceArea: false });
    if (location) {
      await saveVisitPin(svc, location, address);
      return location;
    }
    if (permanent) return { lat: null, lng: null };
  }
  return resolveBookingCoords({ address: address || null, city: svc.city || null });
}

function visitHasPin(row) {
  return [row.lat, row.lng].every((value) => value != null && Number.isFinite(Number(value)) && Number(value) !== 0);
}

// Save the pin a view geocoded through persistServicePin, the service-location
// backstop's own write (the technician-day lock, the staff-review recheck and a
// write only to the visit exactly as read; it needs GATE_ROUTE_REORDER and
// GATE_ROUTE_REORDER_REPAIR like that backstop). Only the address stamped on the
// visit is saved: a visit on the customer's primary address takes the customer
// pin the geocoder sweep owns. Best effort: a miss costs nothing, the memo
// serves the next view.
async function saveVisitPin(svc, location, address) {
  try {
    const locations = require('../services/geocoder-service-locations');
    if (!locations.serviceRepairEnabled()) return;
    const snapshot = await db('scheduled_services').where({ id: svc.id }).first(locations.SNAPSHOT_COLUMNS);
    // A pin saved while the geocode was in flight (staff correction, the backstop) stands: only an unpinned row is written.
    if (!snapshot || visitHasPin(snapshot)) return;
    const stamp = [snapshot.service_address_line1, snapshot.service_address_city, snapshot.service_address_state, snapshot.service_address_zip]
      .map((part) => String(part || '').trim());
    if (stamp.some((part) => !part) || stamp.join(', ') !== address) return;
    if (await locations.persistServicePin(db, snapshot, location)) {
      await require('../services/dispatch-assignment').emitDispatchJobUpdate({ jobId: svc.id });
    }
  } catch (err) {
    logger.warn(`[reschedule-public] visit pin save skipped for ${svc.id}: ${err.code || err.name || 'error'}`);
  }
}

function rescheduleAvailabilityPayload(availability, range) {
  const stripMakeRoomFlag = require('./booking')._internals?.stripMakeRoomFlag;
  const clean = typeof stripMakeRoomFlag === 'function' ? stripMakeRoomFlag(availability) : availability;
  return {
    slots: clean.slots,
    days: clean.days,
    nearby: availability.nearby,
    rangeFrom: range.rangeFrom,
    rangeTo: range.rangeTo,
  };
}

function rescheduleMakeRoomAllowed(svc, rangeFrom, rangeTo, singleMove, allowMakeRoom) {
  if (allowMakeRoom !== undefined) return allowMakeRoom;
  return !svc.visit_id && !pickerMayReanchor(svc, rangeFrom, rangeTo, singleMove);
}

function rescheduleEligibleDateFor(svc) {
  if (svc.recurring_pattern === 'seasonal_feb_oct') {
    return (d) => { const m = Number(String(d || '').slice(5, 7)); return m >= 2 && m <= 10; };
  }
  if (svc.recurring_pattern === 'lawn_rounds_9') {
    const scheduled = apptDateStr(svc.scheduled_date);
    return (d) => !SmartRebooker.leavesOwnRound('lawn_rounds_9', scheduled, apptDateStr(d));
  }
  return null;
}

// GATE_PICKER_ROUTE_OFFERS (scheduling/picker-route-offers.js): the route test of this page's lists ('list') and of its
// check of the picked hour ('commit'). Its two saves prove the hour again. Services that share a stop move together: none.
function routeOffersFor(svc, mode) {
  return mode && !svc.visit_id ? { mode, visit: require('../services/scheduling/picker-route-offers').visitFacts(svc) } : undefined;
}

// The map pin a list was built at, on the list itself. A symbol key: no payload carries it.
const BUILT_AT = Symbol('builtAt');

async function buildAvailabilityForService(svc, { rangeFrom, rangeTo, config, timeOfDay, offer = false, singleMove, allowMakeRoom, makeRoomTargetStart, routeOffers, review }) {
  const booking = require('./booking');
  const { resolveBookingCoords, buildBookingAvailability, normalizeBookingServiceKey, bookInsertionOffersLive } = booking._internals;

  let lat = svc.latitude != null ? parseFloat(svc.latitude) : null;
  let lng = svc.longitude != null ? parseFloat(svc.longitude) : null;
  if (!lat || !lng) {
    const address = [svc.address_line1, svc.city, svc.state, svc.zip].filter(Boolean).join(', ');
    const resolved = await resolveVisitPin(svc, address, resolveBookingCoords);
    lat = resolved.lat;
    lng = resolved.lng;
  }
  if (!lat || !lng) return null;

  const duration = svc.estimated_duration_minutes || config.slot_duration_minutes || 60;
  // Codex r5 P2 #5 — thread the visit's own catalog identity (service_key_
  // snapshot / service_type, both already selected in loadByToken's query)
  // so the expected-minutes credit and travel-gap predicate match what the
  // field service actually is. A cadence-specific catalog name like
  // "Quarterly Pest Control Service" never matches the 7-key funnel
  // vocabulary normalizeBookingServiceKey checks (that's a /book WIZARD
  // selection, not a scheduled row's identity), so serviceKey stays '' and
  // serviceIdentity carries the real lookup — bookingExpectedMinutes falls
  // back to it exactly when serviceKey resolves to no funnel key. No
  // slot_sig is verified on this public surface (grep-confirmed: no
  // verifySlotOfferField call in this file), so this can't affect signature
  // checks — only the offered geometry.
  const serviceKey = normalizeBookingServiceKey(svc.service_type);
  const serviceIdentity = { catalogServiceKey: svc.service_key_snapshot || null, serviceType: svc.service_type || null };
  const allowMakeRoomOffer = rescheduleMakeRoomAllowed(svc, rangeFrom, rangeTo, singleMove, allowMakeRoom);
  const eligibleDate = rescheduleEligibleDateFor(svc);
  const availability = await buildBookingAvailability({
    lat,
    lng,
    duration,
    rangeFrom,
    rangeTo,
    config,
    today: new Date(),
    excludeServiceIds: [svc.id],
    routeCheckServiceId: svc.id,
    // Offer lists only (GATE_CUSTOMER_ROUTE_CHECK): the GET list and find-slots pass
    // `offer: true`. Every confirmation rebuild omits it, so it serves the unfiltered list.
    // The two list routes also omit it while a late-move limit holds the page back: the limit
    // drops later days AFTER this build, so the route check could not judge its floor on the final list.
    ...(offer ? { surface: 'reschedule' } : {}),
    allowMakeRoom: allowMakeRoomOffer,
    makeRoomTargetStart,
    routeOffers: routeOffersFor(svc, routeOffers),
    serviceKey,
    serviceIdentity,
    // Self-serve surface — a new target starting within the notice window
    // (owner ruling 2026-09-23) can't be offered or committed.
    selfServeNotice: true,
    // Mid-route insertion (owner 2026-09-28; docs/public-route-contracts.md):
    // this is the ONLY picker on the page — GET, the AI find-slots search,
    // and the commit route's own anti-forgery re-check all funnel through
    // here — so it reads the same canonical policy /book's self-booking
    // offers do (routes/booking.js's bookInsertionOffersLive). Offering a
    // slot BETWEEN two existing stops is safe here only because the
    // single-visit commit (SmartRebooker.reschedule, below) now certifies
    // and persists that exact position under the tech-day lock the same
    // way createSelfBooking does — a big-pull-forward commit re-anchors the
    // whole series through rescheduleSeries instead, which stays
    // append-only, so it must never be OFFERED in the first place
    // (Codex round 1 P1 on PR #5267: an offer that turned out to need
    // reanchoring couldn't just "re-validate and refuse" — rescheduleSeries
    // has no capacityPlacement to refuse against, it silently commits
    // append-only). pickerMayReanchor is the same predicate shouldReanchor
    // itself evaluates for a single-day range (the commit re-check below),
    // so the two can never disagree. A row that still carries a visit_id
    // (even a singleton group) is excluded too: rescheduleOnce skips
    // certification for any visit_id row, so it would commit append-only
    // (Codex round 2 P1 on PR #5267).
    // singleMove: the caller commits ONE visit (never a series re-anchor), so the re-anchor exclusion does not apply
    // (the re-service fold, services/reservice-fold.js moveFoldTargetForCustomer: a single move with capacityPlacement).
    capacityPlacement: bookInsertionOffersLive() && !svc.visit_id && !pickerMayReanchor(svc, rangeFrom, rangeTo, singleMove),
    ...(timeOfDay ? { timeOfDay } : {}),
    // Up to 6 curated times while the customer picks (Quick Move customer pick).
    ...pickSlotCount(svc),
    // The visit's own technician, else the line and territory ranking.
    ...(await offerTechnicianScope(svc)),
    mintSignedOffers: false,
    // Only the nightly audit passes it (auto-dispatch/picker-audit.js): its own time, nothing bought, more visits left out.
    ...review,
  });
  if (!availability) return availability;
  availability[BUILT_AT] = { latitude: lat, longitude: lng };
  // Seasonal (Feb–Oct) and lawn_rounds_9 visits only offer dates the commit path accepts (codex r10 P1).
  if (eligibleDate) {
    availability.days = (availability.days || []).filter((day) => eligibleDate(day.date));
    availability.slots = (availability.slots || []).filter((slot) => eligibleDate(slot.date || slot.day));
  }
  return availability;
}

// No list at all (the build threw, or the visit has no map location) rings the office. An empty list does not: the page
// tells the customer how to reach us.
function alertNoTimesBuilt(req, svc, availability) {
  if (availability) return;
  alertStuck({
    req, page: 'reschedule', reason: 'times_failed', subject: { type: 'visit', id: svc.id }, customerId: svc.customer_id,
    person: { first_name: svc.cust_first_name, last_name: svc.cust_last_name },
  });
}

router.get('/:token', async (req, res, next) => {
  if (!TOKEN_RE.test(req.params.token || '')) {
    return res.status(404).json({ error: 'Not found' });
  }

  try {
    const svc = await loadByToken(req.params.token);
    if (!svc || svc.customer_deleted_at) return res.status(404).json({ error: 'Not found' });
    // Customer-page-view log (bots/staff skipped, deduped, never blocks).
    void recordPageView({ req, page: 'reschedule', customerId: svc.customer_id, subjectType: 'scheduled_service', subjectId: svc.id });

    // A first visit past its online moves reads here as not reschedulable
    // (reason move_limit, owner 2026-10-09): the office sets the time.
    const { elig, limit } = await pageEligibilityWithLimit(svc);
    const base = {
      state: elig.ok ? 'reschedulable' : 'not_reschedulable',
      reason: elig.ok ? null : elig.reason,
      canAsk: followUp.canAsk(elig),
      customerFirstName: svc.cust_first_name || null,
      service: { type: svc.service_type || 'service' },
      // isRecurring drives the "only this visit moves" note and includes
      // boosters (they belong to a plan even though they never re-anchor it).
      // reanchorPullForwardDays is the re-anchor threshold and is series-only:
      // pulls ≥ this many days forward shift the whole series (owner ruling
      // 2026-07-13). The client uses it to warn before Confirm; the POST
      // enforces the same rule regardless.
      isRecurring: !!(svc.is_recurring || svc.recurring_parent_id),
      reanchorPullForwardDays: isSeriesVisit(svc) && !awaitingCustomerPick(svc) ? REANCHOR_PULLFORWARD_DAYS : null,
      // Collective anchoring active for this visit: the page swaps the
      // recurring note to "your later visits shift to match" and drops the
      // legacy pull-forward warning (every date move re-anchors).
      collectiveAnchor: isSeriesVisit(svc) && !awaitingCustomerPick(svc) && collectiveAnchorActive(),
      // Lawn rounds size rule: dates within maxDays of fromDate and inside
      // [roundStart, roundEnd] move only this visit. Null for every other visit.
      roundsOneOff: disclosedRoundsOneOff(svc),
      futurePlacementDays: isSeriesVisit(svc) && isCustomerRecurringDispatchEnabled() ? 3 : null,
      // The visit's time already passed without service — the page renders
      // the "we missed each other" rebook framing instead of the standard
      // reschedule copy.
      missed: !!elig.missed,
      current: {
        date: apptDateStr(svc.scheduled_date),
        // The page prints it as the arrival window the customer has.
        windowStart: hhmm((await require('../services/scheduling/told-window').atToldStart(db, [svc]))[0].window_start),
        windowEnd: hhmm(svc.window_end),
      },
    };

    if (!elig.ok) return res.json({ ...base, availability: null });

    const booking = require('./booking');
    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);

    let availability = null;
    let weatherMove = null;
    // Banner context loads alongside availability (both are decoration for
    // the same render); a missed visit renders the rebook framing where a
    // "we moved you for weather" banner would be stale noise.
    const weatherMovePromise = elig.missed
      ? Promise.resolve(null)
      : loadWeatherMove(svc).catch((err) => {
        logger.warn(`[reschedule-public] weatherMove failed for ${svc.id}: ${err.message}`);
        return null;
      });
    // Quick Move customer-pick story (customerPick / autoPlacedFromPick), read
    // alongside availability. {} for every other visit and on any failure.
    const pickFieldsPromise = customerPickFields(svc).catch((err) => {
      logger.warn(`[reschedule-public] customer-pick fields failed for ${svc.id}: ${err.message}`);
      return {};
    });
    try {
      availability = await buildAvailabilityForService(svc, { ...range, config, offer: !limit?.lastDate, routeOffers: 'list' });
    } catch (err) {
      logger.error(`[reschedule-public] availability failed for ${svc.id}: ${err.message}`);
    }
    alertNoTimesBuilt(req, svc, availability);
    weatherMove = await weatherMovePromise;
    const pickFields = await pickFieldsPromise;
    const limited = applyDriveLimit(svc, elig, applyMoveLimit(limit, availability, availability, range));
    availability = limited.availability;
    const nextVisit = await loadNextVisitShift(svc, availability);
    const linked = await require('../services/linked-visits-customer').pageOffer(svc, req.query.day);

    return res.json({
      ...base,
      // The jobs that are one visit with this one. None, or the gate off: key omitted.
      ...linked,
      weatherMove,
      // Not a handed-off visit: keys omitted.
      ...pickFields,
      // Gate off / not a series / nothing to name: key omitted.
      ...(nextVisit ? { nextVisit } : {}),
      // moveLimit. Gate off / missed visit / unreadable history: key omitted.
      ...limited.payload,
      availability: availability
        ? rescheduleAvailabilityPayload(availability, range)
        : null,
    });
  } catch (err) {
    next(err);
  }
});

// "None of these work": the customer's own words to the office, as one in-app alert. It never changes the visit.
router.post('/:token/request', requestLimiter, async (req, res, next) => {
  if (!TOKEN_RE.test(req.params.token || '')) return res.status(404).json({ error: 'Not found' });
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message || message.length > followUp.MAX_MESSAGE) {
    return res.status(400).json({ error: `Tell us what you need in ${followUp.MAX_MESSAGE} characters or less.` });
  }
  try {
    const svc = await loadByToken(req.params.token);
    if (!svc || svc.customer_deleted_at) return res.status(404).json({ error: 'Not found' });
    const { elig } = await pageEligibilityWithLimit(svc);
    if (!followUp.canAsk(elig)) return res.status(409).json({ error: 'This visit can no longer be changed here. Please text or call us and we\'ll help.' });
    const sent = await followUp.recordRequest(svc, message);
    return sent.ok ? res.json({ success: true }) : res.status(sent.status).json({ error: sent.error });
  } catch (err) {
    return next(err);
  }
});

// Waves AI date/time search — parses the customer's natural-language "when"
// and returns matching open slots in the same shape GET's `availability`
// uses, so the page can splice the results straight into its day list.
router.post('/:token/find-slots', findSlotsLimiter, async (req, res, next) => {
  if (!TOKEN_RE.test(req.params.token || '')) {
    return res.status(404).json({ error: 'Not found' });
  }

  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (!query) return res.status(400).json({ error: 'query required' });
  if (query.length > 500) return res.status(400).json({ error: 'query too long' });

  try {
    const svc = await loadByToken(req.params.token);
    if (!svc || svc.customer_deleted_at) return res.status(404).json({ error: 'Not found' });

    const { elig, limit } = await pageEligibilityWithLimit(svc);
    if (!elig.ok) {
      // `code` is set for a move limit only (MOVE_LIMIT: the page reloads).
      return res.status(409).json({ error: 'This appointment can no longer be rescheduled online.', reason: elig.reason, code: elig.code });
    }

    const booking = require('./booking');
    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);

    const { parseWhen } = require('../services/scheduling/parse-when');
    const when = await parseWhen(query, searchParseOpts(config));

    let availability = null;
    try {
      // No expandOpenDays here (unlike /book's find-slots): the search must be
      // a pure filter over what this page's GET list and the POST commit
      // revalidation offer — synthetic open-day windows would 409 SLOT_TAKEN
      // at commit because the single-day revalidation doesn't expand either.
      availability = await buildAvailabilityForService(svc, {
        rangeFrom: when.dateFrom,
        rangeTo: when.dateTo,
        config,
        timeOfDay: when.timeOfDay,
        offer: !limit?.lastDate,
        routeOffers: 'list',
      });
    } catch (err) {
      logger.error(`[reschedule-public] find-slots availability failed for ${svc.id}: ${err.message}`);
    }
    if (!availability) {
      return res.status(503).json({ error: 'Slot search is unavailable right now. Please pick from the times below.' });
    }
    // The parse and the availability build take time. A visit that changed
    // meanwhile (date, start, status or plan cadence) reloads the page; its
    // limit and list would be stale. Only with the move-limit gate set.
    const fullRange = await fullRangeForLimit(svc, limit, range, config);
    const driveRange = await driveLimitRange(svc, elig, { limit, fullRange, shown: availability, range, config });
    if (moveLimits.moveLimitsEnabled() && await visitChangedSince(svc)) {
      return res.status(409).json({ error: 'The scheduling details for your plan just updated — please review the latest options.', code: 'SCOPE_CHANGED' });
    }
    // Late-move limit: the search is a filter over what GET offers, so it
    // drops the same days, decided over the whole booking range as GET does.
    // It also returns the limit as it stands now: the search replaces the
    // day list on the page, so the line beside it must match these days.
    // The drive limit is decided over the whole range too.
    const limited = applyDriveLimit(svc, elig, applyMoveLimit(limit, fullRange, availability, range), driveRange);
    availability = limited.availability;

    // A search can offer a day the first load did not: name its date too.
    const nextVisit = await loadNextVisitShift(svc, availability);
    return res.json({
      ...(nextVisit ? { nextVisit } : {}),
      ...limited.payload,
      summary: limited.replaced ? DRIVE_LIMIT_SEARCH_SUMMARY : searchSummary(when, availability),
      understood: when.understood,
      window: { date_from: when.dateFrom, date_to: when.dateTo },
      time_of_day: when.timeOfDay,
      availability: rescheduleAvailabilityPayload(availability, range),
    });
  } catch (err) {
    next(err);
  }
});

function holdTimestampMs(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? String(value) : ms;
}

async function findConcurrentHoldReplay(conn, { svc, locked, date, startTime }) {
  const visitHold = require('../services/visit-hold');
  const activeStatus = ['pending', 'confirmed'].includes(String(locked?.status || '').toLowerCase());
  if (!visitHold.rowIsHeld(svc) || visitHold.rowIsHeld(locked) || !activeStatus) return null;
  if (apptDateStr(locked?.scheduled_date) !== date || hhmm(locked?.window_start) !== startTime) return null;
  const recentLog = await conn('reschedule_log')
    .where({ scheduled_service_id: svc.id, initiated_by: 'customer_self_serve' })
    .where('created_at', '>=', svc.held_at)
    .orderBy('created_at', 'desc')
    .first('new_date', 'new_window');
  const loggedStart = String(recentLog?.new_window || '').slice(0, 5);
  return recentLog && apptDateStr(recentLog.new_date) === date && loggedStart === startTime ? locked : null;
}

// Concurrent hold-state guard inside officeApprovalRecheck (GATE_VISIT_HOLD):
// any hold change between the unlocked read and row lock (new hold placed by
// staff, replaced hold, or cleared hold) stops the move — except when the row
// started held, is now unheld and still active on the exact requested slot,
// AND has a committed self-serve move log row for that slot (clean replay).
async function assertLockedHoldState({ trx, svc, locked, date, startTime }) {
  const visitHold = require('../services/visit-hold');
  if (!visitHold.visitHoldLive()) return;
  if (holdTimestampMs(locked?.held_at) === holdTimestampMs(svc.held_at)) return;
  if (await findConcurrentHoldReplay(trx, { svc, locked, date, startTime })) {
    throw Object.assign(new Error('Already rescheduled'), { code: 'HOLD_RELEASE_REPLAY', locked });
  }
  throw Object.assign(new Error('Cannot reschedule — appointment changed concurrently'), {
    statusCode: 409, isOperational: true, code: 'SLOT_TAKEN',
  });
}

// Shared idempotent-replay builder for POST /:token (both pre-check replay and
// a concurrent same-slot hold release whose winner already cleared held_at).
async function buildReplayResponse(svc, date, startTime) {
  let replaySeriesShifted = false;
  let replayPlacementDays = null;
  if (isSeriesVisit(svc)) {
    try {
      const lastLog = await db('reschedule_log')
        .where({ scheduled_service_id: svc.id })
        .orderBy('created_at', 'desc')
        .first('reason_code', 'new_date');
      replaySeriesShifted = !!lastLog
        && String(lastLog.reason_code || '').endsWith('_series')
        && apptDateStr(lastLog.new_date) === date;
      if (replaySeriesShifted) {
        const move = await db('series_moves')
          .where({ anchor_service_id: svc.id, new_date: date, status: 'committed' })
          .orderBy('created_at', 'desc').first('result');
        replayPlacementDays = move?.result?.futurePlacementDays || null;
      }
    } catch (err) {
      logger.warn(`[reschedule-public] replay series-log lookup failed for ${svc.id}: ${err.message}`);
    }
  }
  try {
    await require('../services/reschedule-link-promises').resolveUsedLink(db, svc.id);
  } catch (err) {
    logger.warn(`[reschedule-public] promise resolve failed on replay for ${svc.id}: ${err.code || err.name || 'error'}`);
  }
  return {
    success: true,
    replayed: true,
    originalDate: svc.scheduled_date,
    newDate: date,
    window: { start: startTime, end: hhmm(svc.window_end) },
    startLabel: label12(startTime),
    endLabel: label12(svc.window_end),
    seriesShifted: replaySeriesShifted,
    futurePlacementDays: replayPlacementDays,
  };
}

// "Move both" and "only this one" for a visit that is one visit with others that day: 'both' ends there, 'one' comes on here.
const linkedChoice = (req, res, next) => require('../services/linked-visits-customer').commitChoice(req, res, next);
router.post('/:token', commitLimiter, linkedChoice, async (req, res, next) => {
  if (!TOKEN_RE.test(req.params.token || '')) {
    return res.status(404).json({ error: 'Not found' });
  }

  const date = typeof req.body?.date === 'string' ? req.body.date.trim() : '';
  const startTime = typeof req.body?.start_time === 'string' ? req.body.start_time.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startTime)) {
    return res.status(400).json({ error: 'date (YYYY-MM-DD) and start_time (HH:MM) required' });
  }

  let svc = null;
  try {
    svc = await loadByToken(req.params.token);
    if (!svc || svc.customer_deleted_at) return res.status(404).json({ error: 'Not found' });

    const elig = accountInactive(svc)
      ? { ok: false, reason: 'account_inactive' }
      : await eligibilityAsync(svc);
    if (!elig.ok) {
      return res.status(409).json({ error: 'This appointment can no longer be rescheduled online.', reason: elig.reason });
    }
    // Idempotent replay: a retried POST (network retry, double-tap) whose
    // target matches the visit's current date + start already succeeded —
    // committing again would duplicate the reschedule_log row, re-send the
    // reschedule notice, and count toward the escalation threshold.
    // A held visit (GATE_VISIT_HOLD) is off the route: picking its old slot
    // must still check availability and commit through the rebooker to release
    // the hold rather than replaying as a no-op.
    const visitHold = require('../services/visit-hold');
    if (!visitHold.rowIsHeld(svc) && apptDateStr(svc.scheduled_date) === date && hhmm(svc.window_start) === startTime) {
      return res.json(await buildReplayResponse(svc, date, startTime));
    }

    // Self-serve MOVE notice window (owner ruling 2026-09-23; split from the
    // book window 2026-09-28, SELF_SERVE_MOVE_NOTICE_HOURS): refuse moving a
    // visit that itself starts within the move notice window. A MISSED
    // visit is being rebooked, not moved off its own too-soon start. Runs
    // AFTER the idempotent replay above: a move that succeeded just outside
    // the boundary but lost its response must replay as success when
    // retried past it, not flip to an ineligible page. Its own code/message
    // (not the generic reason above) so the client renders the specific
    // call-us guidance (ScheduleFlowPage.jsx falls back to body.error
    // verbatim for an unrecognized code).
    if (!withSelfServeNotice(elig, svc).ok) {
      return res.status(409).json({
        error: 'This visit starts too soon to move online — call (941) 297-5749 and our team can help.',
        code: 'SELF_SERVE_NOTICE',
      });
    }

    const booking = require('./booking');
    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);
    if (date < range.rangeFrom || date > range.rangeTo) {
      return res.status(400).json({ error: 'That date is outside the online scheduling window.' });
    }

    // Customer move limits (GATE_RESCHEDULE_MOVE_LIMITS). After the replay
    // above: a retry of a move that already committed still replays. For a
    // held visit racing a concurrent winner that just used the final daily
    // move, replay the winner instead of returning MOVE_LIMIT.
    try {
      await assertMoveLimitAllows(svc, elig, range, config, date);
    } catch (limitErr) {
      if (limitErr?.code === 'MOVE_LIMIT' && visitHold.rowIsHeld(svc)) {
        const fresh = await loadById(svc.id);
        const replayedRow = fresh ? await findConcurrentHoldReplay(db, { svc, locked: fresh, date, startTime }) : null;
        if (replayedRow) return res.json(await buildReplayResponse({ ...svc, ...replayedRow }, date, startTime));
      }
      throw limitErr;
    }

    // Shared SLOT_TAKEN recovery response (Codex round 1 P2 on PR #5267,
    // PRRT_kwDOR3YQi86mzgqa): the anti-forgery miss below AND a capacity
    // verify failure inside the commit itself (rescheduleOnce's
    // verifyArrivalCapacity, surfaced as capacityError's SLOT_UNAVAILABLE —
    // caught below) are the SAME customer-facing event — "the slot you
    // picked isn't there any more" — and must render through the ONE
    // recovery path ScheduleFlowPage actually has (it only clears the
    // selected slot and refreshes the calendar on `code === 'SLOT_TAKEN'`;
    // any other code falls through to a bare error line with the stale
    // slot still selected).
    const slotTakenResponse = async () => {
      // The slot can be gone because another tab just moved, rebooked or
      // closed this visit. Then nothing this request holds (the visit row,
      // its verdict, its move limit) is current, and patching the page from
      // it would mix old and new state. Read the visit again; when its date,
      // start or status changed, answer SCOPE_CHANGED: the page reloads and
      // GET gives the one current answer. An unchanged visit keeps `svc` and
      // `elig`, which are then still true.
      // The check runs AFTER the list is rebuilt (the build takes time), so
      // the list, the limit and the visit are read against one state.
      // Only with the move-limit gate set: unset, this path is unchanged.
      let refreshed = null;
      try {
        refreshed = await buildAvailabilityForService(svc, { ...range, config, routeOffers: 'list' });
      } catch (err) {
        logger.warn(`[reschedule-public] refresh availability failed for ${svc.id}: ${err.message}`);
      }
      if (moveLimits.moveLimitsEnabled() && await visitChangedSince(svc)) {
        return res.status(409).json({
          error: 'The scheduling details for your plan just updated — please review the latest options.',
          code: 'SCOPE_CHANGED',
        });
      }
      const { limit, blocked } = await loadMoveLimit(svc, elig);
      if (blocked) return res.status(409).json({ error: MOVE_LIMIT_MESSAGE, code: 'MOVE_LIMIT' });
      const limited = applyDriveLimit(svc, elig, applyMoveLimit(limit, refreshed, refreshed, range));
      refreshed = limited.availability;
      const nextVisit = refreshed ? await loadNextVisitShift(svc, refreshed) : null;
      return res.status(409).json({
        error: 'That time is no longer open. Here are the latest available times.',
        code: 'SLOT_TAKEN',
        ...(nextVisit ? { nextVisit } : {}),
        ...limited.payload,
        availability: refreshed
          ? rescheduleAvailabilityPayload(refreshed, range)
          : null,
      });
    };

    // Anti-forgery: the customer can only commit a slot the availability
    // engine still offers for that day (route feasibility, lunch reserve,
    // whole-hour grid). The rebooker's transactional
    // conflict check below still owns the race.
    const dayAvailability = await buildAvailabilityForService(svc, {
      rangeFrom: date,
      rangeTo: date,
      config,
      makeRoomTargetStart: startTime, routeOffers: 'commit',
    });
    const day = dayAvailability?.days?.find((d) => d.date === date);
    const slot = day?.slots?.find((s) => s.start_time === startTime);
    if (!slot) {
      return slotTakenResponse();
    }

    const newWindow = { start: slot.start_time, end: slot.end_time };
    // Series-scope consent pin — see seriesScopeMismatch. Mismatch means the
    // page's disclosure no longer matches what this commit would do.
    if (seriesScopeMismatch(svc, req.body)) {
      return res.status(409).json({
        error: 'The scheduling details for your plan just updated — please review the latest options.',
        code: 'SCOPE_CHANGED',
      });
    }
    // Big pull-forward on a recurring visit re-anchors the whole series
    // (owner ruling 2026-07-13): the customer getting service ~a month early
    // should have every later visit follow, not sit a double interval out.
    // Strict statuses only (no allowLive) — eligibility already gated those.
    const reanchor = shouldReanchor(svc, date);
    // Self-serve MOVE notice window re-check INSIDE the rebooker's
    // transaction (owner ruling 2026-09-23; split from the book window
    // 2026-09-28): the guard above ran on an unlocked snapshot before the
    // availability build. The `expect` fence below pins the row to that
    // snapshot (a concurrent staff move that changed date/start aborts the
    // CAS with SLOT_TAKEN instead of moving a row this page never saw), and
    // beforeMove re-reads the clock under the scheduling locks so a request
    // that waited across the boundary is refused, missed exemption
    // preserved. Same code/message as the pre-check.
    const noticeRecheck = async () => {
      if (!elig.missed && isUnheldMoveNoticeBlocked(svc)) {
        throw Object.assign(new Error('This visit starts too soon to move online — call (941) 297-5749 and our team can help.'), {
          statusCode: 409, isOperational: true, code: 'SELF_SERVE_NOTICE',
        });
      }
      // The DESTINATION too (Codex r1 P1): the availability build above
      // floored its offers at now + notice on an unlocked clock; a request
      // that waited across the boundary must not commit a start that is now
      // inside the window (missed visits skip the current-visit check
      // above, so this is their only guard). Same code as the offer floor.
      if (violatesSelfServeNotice({ date, startTime: newWindow.start })) {
        throw Object.assign(new Error('That time is too soon to book online — call (941) 297-5749 and our team can help.'), {
          statusCode: 409, isOperational: true, code: 'SELF_SERVE_NOTICE',
        });
      }
    };
    // The office move approval, re-read on the LOCKED row (codex #6039 r3
    // P1): `svc` was read before any lock, so a staff move away and back
    // (which clears the approval) could leave this request holding a stale
    // one while the expect fence still matches. The rebooker calls
    // moveGuard inside its transaction right before this row's own lock
    // and CAS, so the lock here holds the row steady until the write.
    // Next-visit date pin (GATE_RESCHEDULE_NEXT_VISIT_DATE; Codex r2 P1, r3
    // P1/P2): the page named the next plan visit's date today and its new
    // date, or named none. The series mover decides under its locks whether
    // that visit moves (it keeps a customer-confirmed, dispatch-locked,
    // reminded, shared or frozen one in place, and every later visit when
    // its reminder read fails). It hands that verdict to moveGuard before
    // its first write; a page that said something else is refused with
    // SCOPE_CHANGED and reloads. No-op while the gate is unset.
    const nextVisitPin = async ({ nextVisit }) => {
      if (nextVisitDisclosureMismatch(svc, req.body, nextVisit)) {
        throw Object.assign(new Error('The scheduling details for your plan just updated — please review the latest options.'), {
          statusCode: 409, isOperational: true, code: 'SCOPE_CHANGED',
        });
      }
    };
    const officeApprovalRecheck = async ({ trx }) => {
      const locked = await trx('scheduled_services').where({ id: svc.id }).forUpdate()
        .first('scheduled_date', 'window_start', 'window_end', 'status', 'office_move_approved_for', 'recurring_pattern', 'recurring_interval_days', 'customer_pick_by', 'technician_id',
          ...visitHold.heldColumn(),
          'service_id', 'is_recurring', 'recurring_parent_id', 'is_callback', 'followup_included',
          'date_exception', 'date_exception_cadence_date');
      await assertLockedHoldState({ trx, svc, locked, date, startTime });
      // Both movers save the offered slot's technician (offerTechnicianScope kept the one this request read):
      // a staff reassignment since then refuses on the LOCKED row, missed visits too, never overwritten.
      if (String(locked?.technician_id || '') !== String(svc.technician_id || '')) {
        throw Object.assign(new Error('Cannot reschedule — appointment changed concurrently'), {
          statusCode: 409, isOperational: true, code: 'SLOT_TAKEN',
        });
      }
      // GATE_RESCHEDULE_CAP_ALL day cap, counted under this row's lock (a missed visit too).
      if (await moveLimits.dayCapReached(svc, { database: trx })) throw moveLimitError();
      // The size rule the page disclosed, judged again on the locked row for EVERY commit (a missed visit
      // too): a series re-anchor can change the regular date while the date and window the expect fence
      // pins stay put, and the single-versus-series decision was made on the unlocked read.
      if (roundsOneOffMismatch(locked, req.body)) {
        throw Object.assign(new Error('The scheduling details for your plan just updated — please review the latest options.'), {
          statusCode: 409, isOperational: true, code: 'SCOPE_CHANGED',
        });
      }
      if (elig.missed) return;
      if (isUnheldMoveNoticeBlocked(locked)) {
        throw Object.assign(new Error('This visit starts too soon to move online — call (941) 297-5749 and our team can help.'), {
          statusCode: 409, isOperational: true, code: 'SELF_SERVE_NOTICE',
        });
      }
      // The move limit was judged with the plan cadence this request loaded.
      // Staff can change the cadence with no move; the locked row decides.
      if (cadenceChangedSince(svc, await withCatalogCadence(locked, trx))) {
        throw Object.assign(new Error('The scheduling details for your plan just updated — please review the latest options.'), {
          statusCode: 409, isOperational: true, code: 'SCOPE_CHANGED',
        });
      }
    };
    let result;
    const holdRelease = require('../services/visit-hold').visitHoldLive() ? { releaseHold: true } : {};
    try {
      result = reanchor
        ? await SmartRebooker.rescheduleSeries(
          svc.id,
          date,
          newWindow,
          'customer_request',
          'customer_self_serve',
          // Anchor keeps the tech whose route offered the slot (the
          // rebooker applies it with the same lock + overlap guard the
          // single path uses); siblings keep their existing techs.
          // expectAnchor pins the anchor to the state the re-anchor
          // DECISION was computed from — if it moved concurrently, the
          // rebooker aborts (SLOT_TAKEN) instead of shifting a series the
          // pull-forward math no longer justifies.
          {
            technicianId: slot.technician_id,
            expectAnchor: { scheduled_date: svc.scheduled_date, window_start: svc.window_start },
            sourceSurface: 'customer_web',
            ...holdRelease,
            disclosedFuturePlacementDays: req.body.disclosed_future_placement_days ?? null,
            travelGap: true, routeOffers: true,
            // Number each moved visit's day (stop numbers only; no road
            // purchase, no message). Arrival routing off: false.
            placeInRoute: bookingPlacesInRoute(),
            // The confirmation is the series pass's durable text (below).
            notifyRequested: true,
            beforeMove: noticeRecheck,
            moveGuard: async (ctx) => {
              await officeApprovalRecheck(ctx);
              await nextVisitPin(ctx);
            },
          }
        )
        : await SmartRebooker.reschedule(
          svc.id,
          date,
          newWindow,
          'customer_request',
          'customer_self_serve',
          // This page discloses its series scope to the customer (the
          // seriesScopeMismatch consent pin above) and decides it here —
          // the collective choke point must not widen a disclosed single move.
          // travelGap: customer-facing move — the rebooker's occupancy probe
          // applies GATE_SLOT_TRAVEL_GAP (the offers above were built under it).
          {
            technicianId: slot.technician_id,
            seriesPolicy: 'single',
            travelGap: true, routeOffers: true,
            // Single-visit ONLY — see buildAvailabilityForService above.
            capacityPlacement: true,
            expect: { scheduled_date: svc.scheduled_date, window_start: svc.window_start },
            beforeMove: noticeRecheck,
            moveGuard: officeApprovalRecheck,
            placeInRoute: bookingPlacesInRoute(),
            // GATE_DAY_ONLY_PROMISE part B3: the picker's slots are hours the customer chose, recorded by this move's own UPDATE
            // (rebooker.js moveIntentColumns). Gate off: no key, so the call keeps today's exact arguments.
            ...(await dayPromiseMoveIntent(svc)),
            // GATE_VISIT_HOLD: the customer's own link is the "I will call you when ready" call; it ends a hold.
            ...holdRelease,
            allowMakeRoom: slot.make_room === true,
            // No arrivalGraceMinutes (owner ruling 2026-09-28, scope cut
            // Codex r1 P1 #5314): this page's own commit runs a STRICT
            // pre-verify travel probe that a grace-kept slot would fail
            // before reaching the rebooker's capacity check — grace is
            // estimate-picker and /book only (GATE_BOOK_ARRIVAL_GRACE,
            // 2026-09-29); this page never opts into the /book grace.
          }
        );
    } catch (err) {
      // Capacity verify failure (rescheduleOnce's verifyArrivalCapacity,
      // single-visit path only — capacityError's own code): the slot passed
      // the anti-forgery check above but failed the deeper route-capacity
      // re-verify under lock (a changed fingerprint, an infeasible live
      // fit, or a technician that stopped qualifying since). Same customer
      // event as the anti-forgery miss — the slot is gone — so it gets the
      // SAME recovery response, not the bare error line SLOT_UNAVAILABLE
      // would otherwise fall through to (ScheduleFlowPage only clears the
      // stale selection and refreshes the calendar on SLOT_TAKEN).
      if (err?.code === 'HOLD_RELEASE_REPLAY') {
        return res.json(await buildReplayResponse({ ...svc, ...err.locked }, date, startTime));
      }
      if (err?.code === 'SLOT_UNAVAILABLE') {
        return slotTakenResponse();
      }
      if (err?.statusCode) {
        return failedConfirm.answerRefusal(res, err, { svc, date, startTime });
      }
      throw err;
    }
    const shiftedOccurrences = reanchor && Array.isArray(result.rescheduledOccurrences)
      ? result.rescheduledOccurrences
      : null;

    // Self-booked visits carry a linked self_booked_appointments row (the
    // booking's slot copy) — move it with the visit so the copy keeps the
    // visit's date and window. Best-effort right after the rebooker commit.
    if (svc.self_booking_id) {
      try {
        await db('self_booked_appointments')
          .where({ id: svc.self_booking_id })
          .update({
            date,
            start_time: slot.start_time,
            end_time: slot.end_time,
            technician_id: slot.technician_id || null,
            updated_at: db.fn.now(),
          });
      } catch (err) {
        logger.error(`[reschedule-public] self-booking row sync failed for ${svc.id}: ${err.message}`);
      }
    }

    // Post-commit reminder + notification sync.
    //
    // Single visit: handleReschedule re-arms reminders AND sends the standard
    // appointment_rescheduled confirmation text.
    //
    // Series re-anchor: every post-commit effect — sibling + anchor reminder
    // sync, board broadcasts, the conflict card for windowless landings, and
    // the ONE appointment_series_rescheduled confirmation (the same template
    // this route rendered by hand before) — runs through the shared durable
    // pass (applySeriesMoveEffects): marker-fenced on the series_moves row,
    // so an operation_key replay (timeout retry, double submit) never texts
    // twice, and a pass that dies after the commit is finished by the
    // 15-minute reconciler (customer_web is a reconciled surface). A
    // quiet-hours hold is a deferral the reconciler retries once the window
    // opens (hook r25 P1 — the existing mechanism, not a parallel path).
    const AppointmentReminders = require('../services/appointment-reminders');
    let seriesNoticeSent = false;
    if (shiftedOccurrences) {
      try {
        const { applySeriesMoveEffects } = require('./admin-dispatch');
        const effects = await applySeriesMoveEffects({
          result,
          serviceId: svc.id,
          newDate: date,
          newWindow,
          notify: true,
          actorId: null,
          reasonText: null,
        });
        seriesNoticeSent = effects.notificationSent === true;
      } catch (err) {
        logger.error(`[reschedule-public] series effects pass failed for ${svc.id}: ${err.message} — the reconciler finishes it`);
      }
    } else {
      try {
        await AppointmentReminders.handleReschedule(
          svc.id,
          `${date}T${slot.start_time}`,
          ...await moveNoticeArgs(svc, 'set_time'),
        );
      } catch (err) {
        logger.error(`[reschedule-public] reminder sync failed for ${svc.id}: ${err.message}`);
      }
    }

    {
      const { emitDispatchJobUpdate } = require('../services/dispatch-assignment');
      // The series pass already broadcast every occurrence.
      const jobIds = shiftedOccurrences ? [] : [svc.id];
      // Per-occurrence isolation (same as the admin series path): one socket
      // failure must not leave the remaining shifted visits stale.
      for (const jobId of jobIds) {
        try {
          await emitDispatchJobUpdate({ jobId, actorId: null });
        } catch (err) {
          logger.error(`[reschedule-public] board broadcast failed for ${jobId}: ${err.message}`);
        }
      }
    }

    // Series-shift conflicts: the rebooker hard-aborts any NEAR-TERM
    // occurrence that would land on an occupied window, and any occurrence
    // whose occupant is a real booking (nothing double-booked ever
    // commits). A BEYOND-horizon occurrence whose projected window held
    // only a seeded placeholder commits at its cadence date WINDOWLESS with
    // its tech KEPT and comes back flagged (occ.conflicted). Owner model is
    // hands-off + exception-based: park the flagged ones as an admin
    // notification for retiming from dispatch.
    const siblingConflicts = (shiftedOccurrences || [])
      .filter((occ) => occ.conflicted)
      .map((occ) => ({ id: occ.id, date: String(occ.date).split('T')[0] }));
    if (siblingConflicts.length) {
      // The schedule_conflict card itself is rung (marker-fenced) by the
      // series effects pass above; this is the log line only.
      logger.warn(`[reschedule-public] series re-anchor for ${svc.id} committed ${siblingConflicts.length} far-out occurrence(s) windowless (projected window held a seeded placeholder): ${JSON.stringify(siblingConflicts)}`);
    }

    // Close only proposals linked to a promised link for this exact visit.
    try {
      await require('../services/reschedule-link-promises').resolveUsedLink(db, svc.id);
    } catch (err) {
      logger.warn(`[reschedule-public] promise resolve failed for ${svc.id}: ${err.code || err.name || 'error'}`);
    }

    // Office alert — same record a new self-booked appointment writes. Was an
    // internal text to the owner's phone, silenced since 2026-09
    // (services/owner-alerts.js).
    try {
      const name = [svc.cust_first_name, svc.cust_last_name].filter(Boolean).join(' ') || 'Customer';
      const displayDate = new Date(`${date}T12:00:00`).toLocaleDateString('en-US', {
        weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/New_York',
      });
      const seriesNote = shiftedOccurrences
        ? `\nSERIES RE-ANCHORED — ${shiftedOccurrences.length} visit(s) shifted${siblingConflicts.length ? ` — ${siblingConflicts.length} left WITHOUT a time window (see bell)` : ''}`
        : '';
      const move = `${apptDateStr(svc.scheduled_date)} → ${displayDate} ${slot.start_label}-${slot.end_label}`;
      await require('../services/owner-alerts').recordOwnerAlert('self-rescheduled', {
        action: 'look over a visit a customer moved',
        why: `${name} moved ${svc.service_type || 'a visit'} to ${displayDate}.`,
        subject: { type: 'visit', id: String(svc.id) },
        text: `Customer self-rescheduled:\n${name}\n${svc.service_type || 'service'}\n${move}${seriesNote}\n${svc.city || ''}`,
        link: `/admin/customers?customerId=${encodeURIComponent(svc.customer_id)}`,
        // One row per move: the same visit moved again to another slot is a new row.
        dedupeKey: `owner-alert:self-rescheduled:${svc.id}:${date}:${slot.start_label}`,
        itemKeys: [`${svc.id}:${date}`],
        metadata: { customerId: svc.customer_id },
      });
    } catch (err) {
      logger.warn(`[reschedule-public] office alert failed for ${svc.id}: ${err.message}`);
    }

    return res.json({
      success: true,
      originalDate: result.originalDate,
      newDate: date,
      window: newWindow,
      startLabel: slot.start_label,
      endLabel: slot.end_label,
      // The success card tells the customer their following visits moved too.
      seriesShifted: !!shiftedOccurrences,
      futurePlacementDays: result.futurePlacementDays || null,
      occurrencesRescheduled: shiftedOccurrences ? shiftedOccurrences.length : 1,
    });
  } catch (err) {
    next(err);
    failedConfirm.alertOffice(err, { svc, date, startTime });
  }
});

router._test = {
  nextVisitDisclosureMismatch,
  applyMoveLimit,
  assertMoveLimitAllows,
  fullRangeForLimit,
  visitChangedSince,
  cadenceChangedSince,
  withCatalogCadence,
  pageEligibilityWithLimit,
  MOVE_LIMIT_MESSAGE,
  eligibility,
  eligibilityAsync,
  withSelfServeNotice,
  accountInactive,
  bookingRange,
  searchParseOpts,
  RESCHEDULE_ADVANCE_DAYS_MAX,
  apptDateStr,
  label12,
  pullForwardDays,
  shouldReanchor,
  pickerMayReanchor,
  REANCHOR_PULLFORWARD_DAYS,
  loadWeatherMove,
  WEATHER_MOVE_MAX_AGE_DAYS,
  collectiveAnchorActive,
  nextVisitDateActive,
  loadNextVisitShift,
  seriesScopeMismatch,
  roundsOneOffTerms,
  roundsOneOffDate,
  disclosedRoundsOneOff,
  buildAvailabilityForService,
  customerPickFields,
  pickByLabel,
  pickSlotCount,
};

module.exports = router;
module.exports.requestBoxPreGuard = requestBoxPreGuard;
// The reschedule link's own picker, for callers that offer times for ONE
// existing visit outside this router (the texting AI, GATE_SMS_OFFERS_SCHEDULER):
// load the visit, take the page's eligibility verdict, and build availability
// over the page's own booking range — never a mirror of any of them.
module.exports._internals = {
  TOKEN_RE,
  loadById,
  loadByIds,
  loadByToken,
  pageEligibility,
  assertMoveLimitAllows,
  bookingRange,
  rescheduleEligibleDateFor,
  applyMoveLimit,
  applyDriveLimit,
  buildAvailabilityForService,
  // The single-or-series split for a picked date (the SMS move executor
  // commits through the same one, services/sms-scheduling-act.js).
  shouldReanchor,
  // The re-service fold's customer move (services/reservice-fold.js) texts and routes exactly as this page's single move does.
  moveNoticeArgs,
  dayPromiseMoveIntent,
  bookingPlacesInRoute,
  hhmm,
  withSelfServeNotice, isUnheldMoveNoticeBlocked, assertLockedHoldState, findConcurrentHoldReplay, cadenceChangedSince, withCatalogCadence,
};
// The portal's card-removal notice (billing-v2) offers a reschedule link only
// when THIS page would honor it — one eligibility verdict, never a mirror.
module.exports.eligibilityAsync = eligibilityAsync;
