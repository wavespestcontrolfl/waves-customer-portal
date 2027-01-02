/**
 * GATE_DAY_ONLY_PROMISE (owner 2026-11-05 "D1 a" / "D2 a", 2026-11-06 "office"): what has the customer been told about
 * a visit, and may a sender or a screen still say only the DAY?
 *
 * The rule: until the 24-hour reminder a customer is promised only the DAY of a visit. The 24-hour text gives the
 * 2-hour window and is the cutoff. A night tool never changes what the customer was told (the day, or the time). Online
 * booking and the AI call agent keep the customer's own hour pick (a set time, locked), so they are never day-only.
 *
 * This module is the stable API the later parts call (senders, customer screens, AI context, the office booking box).
 * Parts B1 (booking confirmation, 72-hour reminder) and B2 (move notices) call it. It sends nothing and spends nothing.
 */

const { loadPromiseLevels, loadPromiseFacts, resolvePromises, promiseLevelOf, readSnapshot } = require('./auto-dispatch/told-visits');
const { parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, addETDays, etParts } = require('../utils/datetime-et');
const { formatSmsTimeRange, arrivalWindowRange } = require('../utils/sms-time-format');

// The 24-hour reminder takes over inside this many hours. It is the same boundary the reminder sender uses:
// appointment-reminders.js reminder72hStillReachable (`> 24.25` hours out) and the cron branches (72-hour `hoursUntil >
// 24.25`, 24-hour `hoursUntil <= 24.25`). A day-only promise is only safe while that 24-hour text will still go out
// and give the window.
const DAY_PROMISE_CUTOFF_HOURS = 24.25;

// The metadata a day-only sender adds to its send (merged into the metadata the sender passes to the messaging audit
// or the email interaction row).
//   window_unknown: true  - appointment-reminders.js safeSendAppointment (and messaging/audit.js persistAudit) then
//                           record NO rendered_slot_ms, so the no-show detector does not read the send as an hour.
//   promise_level: 'day'  - the explicit marker the no-show detector's promise reader turns into level 'day'
//                           (no-show-detector.js loadPromiseEvents). Without it a send with no slot reads as an
//                           unknown window, which counts as an hour (fail closed).
const DAY_PROMISE_META = Object.freeze({ window_unknown: true, promise_level: 'day' });

// The day-only fields of a send's metadata: the marker the no-show reader turns into level 'day' (promise_level), the
// no-slot flag (window_unknown) and the occurrence guard (guard_slot_ms, promised_date; NOT promises, see
// appointment-reminders.js dayGuardMeta). Anything that stores a notice's body to send it LATER (the 8 AM replay of a
// held contact, the no-show reader's fallback record) must carry exactly these with the body, or the later send records
// an unknown-window promise, which the readers count as an hour.
const PROMISE_META_KEYS = Object.freeze(['promise_level', 'window_unknown', 'guard_slot_ms', 'promised_date']);

// A MOVE notice's own stamp (move_notice_at, appointment-reminders.js / admin-schedule.js). Kept apart from PROMISE_META_KEYS:
// a fallback to the window copy clears those keys but must keep the stamp (a bounce rebuilds the email key from it). It rides with a
// stored day-only body so the later send can tell which promise stands AFTER the move (revalidateDelayedDaySend noticeAt).
const MOVE_NOTICE_STAMP = 'move_notice_at';

/** The day-only fields present on a send's metadata (plus a move notice's stamp), or {} for a window send (and for anything
 *  that is not a day promise). */
function promiseMetaOf(meta) {
  // A held text about several linked jobs (admin-schedule.js linkedNotice) keeps each job's own record, whatever it promised.
  const out = meta?.linked_slots ? { digest_members: meta.digest_members, digest_service_ids: meta.digest_service_ids, linked_scheduled_service_ids: meta.linked_scheduled_service_ids, [MOVE_NOTICE_STAMP]: meta[MOVE_NOTICE_STAMP], guard_slot_ms: meta.linked_slots[0].guard_slot_ms } : {};
  if (!meta || meta.promise_level !== 'day') return out;
  for (const key of [...PROMISE_META_KEYS, MOVE_NOTICE_STAMP]) if (meta[key] !== undefined && meta[key] !== null) out[key] = meta[key];
  return out;
}

/** `meta` with the day-only fields saved from an earlier send re-applied (nothing added for a window send). */
function withPromiseMeta(meta, saved) {
  return { ...meta, ...promiseMetaOf(saved) };
}

// The email templates a day-only send uses (services/appointment-email.js; seeded by the B1 migration). A stored copy of
// one of these is a DAY promise that was true when it was written.
const DAY_EMAIL_TEMPLATE_KEYS = Object.freeze(['appointment.confirmation_day', 'appointment.reminder_72h_day', 'appointment.rescheduled_day']);

/** Is this stored email message a day-only appointment email? (Both stored-copy email rails ask this before a re-send.) */
function isDayOnlyEmail(message) {
  return DAY_EMAIL_TEMPLATE_KEYS.includes(String(message?.template_key || ''));
}

const DAY_KEY_DATE = /^day-(\d{4}-\d{2}-\d{2})$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The ET date a stored day-only email promised, read from its idempotency key (appointment-email.js emailKey): `day-<date>`
 * in the slot position of a per-service or coalesced key (`<event>:<visit>:day-<date>:...`), or the occurrence date segment
 * of a grouped key (`<event>:visit:<stop>:<effect>:<date>:day:...`). Null when the key carries no parseable date.
 */
function promisedDateFromEmailKey(key) {
  const parts = String(key || '').split(':');
  if (parts[1] === 'visit') return ISO_DATE.test(parts[4] || '') && parts[5] === 'day' ? parts[4] : null;
  const match = DAY_KEY_DATE.exec(parts[2] || '');
  return match ? match[1] : null;
}

/** Is the visit still on the date a stored day-only email promised? A mismatch, an unparseable key or an unreadable visit: no. */
async function storedDateStillHolds(message, scheduledServiceId) {
  const promised = promisedDateFromEmailKey(message.idempotency_key);
  if (!promised) return false;
  const visit = await require('../models/db')('scheduled_services').where({ id: scheduledServiceId }).first('scheduled_date');
  return dateOnlyString(visit?.scheduled_date) === promised;
}

/** The move context of a stored day-only MOVE email (template appointment.rescheduled_day): { noticeAt, noticeDate }, so the
 *  chokepoint judges the promises against that notice. {} for any other day-only email (a confirmation or 72-hour reminder:
 *  an older hour promise still suppresses it). The notice time is the row's creation; no creation time, no context. */
function storedMoveNotice(message) {
  if (String(message?.template_key || '') !== 'appointment.rescheduled_day' || !message.created_at) return {};
  return { noticeAt: message.created_at, noticeDate: promisedDateFromEmailKey(message.idempotency_key) };
}

/**
 * Must a stored day-only email NOT be re-sent from its stored copy? The email twin of the text replay: both email replay
 * boundaries (transactional-email-provider-retry.js retryOne, email-bounce-recovery.js runRecoveryFlow) ask this before
 * any re-send or update, and a day-only copy goes only when the delayed-send chokepoint (appointment-reminders.js
 * revalidateDelayedDaySend) still says 'day'. Otherwise (a newer promise such as the delivered 24-hour window, the 24-hour reminder switched off, inside the cutoff, or anything unreadable) the stored HTML is not sent: it
 * cannot be re-rendered safely from a stored copy, and the 24-hour reminder still gives the window to every customer who will
 * get it. A window email (any other template) is never affected: false, no read.
 */
async function dayOnlyStoredCopyStale(message) {
  if (!isDayOnlyEmail(message)) return false;
  try {
    const scheduledServiceId = String(message.trigger_event_id || '').split(':')[1] || null;
    const customerId = message.recipient_type === 'customer' ? message.recipient_id || null : null;
    if (!customerId || !scheduledServiceId) return true; // nothing to prove the promise against
    // The stored HTML names a DAY: it is still true only while the visit is on that same ET calendar date. A silent move to
    // another eligible date must not let it go, and no promise is read for a mismatch.
    if (!(await storedDateStillHolds(message, scheduledServiceId))) return true;
    const verdict = await require('./appointment-reminders').revalidateDelayedDaySend({ customerId, scheduledServiceId, ...storedMoveNotice(message) });
    return verdict !== 'day';
  } catch {
    return true;
  }
}

/** Hours from `now` to `startAt`, or NaN when `startAt` is missing or not a valid time. */
function hoursUntil(startAt, now) {
  if (startAt == null || startAt === '') return NaN;
  const start = startAt instanceof Date ? startAt.getTime() : new Date(startAt).getTime();
  const at = now instanceof Date ? now.getTime() : new Date(now).getTime();
  return (start - at) / 3600000;
}

/** Is the visit today or tomorrow on the ET calendar? The day before a visit is then today (or gone). */
function startsByTomorrowET(startAt, now) {
  return etDateString(new Date(startAt)) <= etDateString(addETDays(new Date(now), 1));
}

/**
 * May a sender promise only the DAY of this visit? Pure. True only when ALL of these hold:
 *  - `startAt` is a valid time more than DAY_PROMISE_CUTOFF_HOURS after `now`: the 24-hour text will still go out and
 *    give the window. A windowless visit (startAt null) is false: today's windowless copy stays.
 *  - the visit is not today or tomorrow on the ET calendar (owner 2026-11-19): "we'll text your arrival window the day
 *    before" sent ON the day before reads wrong, so a visit booked or moved to the next day always names the window.
 *  - `reminder24hEnabled` is not false: the customer will actually get that 24-hour text.
 *  - `customerPicked` is not true: the hour is the customer's own set time (online booking, the AI call agent) or an
 *    office booking marked "customer asked for this time", so it stays an hour.
 *  - `level` is not 'hour': the visit's latest promise is not already an hour ('none' or 'day' are fine).
 */
function shouldPromiseDayOnly({
  startAt, now = new Date(), reminder24hEnabled, customerPicked, level,
} = {}) {
  const hours = hoursUntil(startAt, now);
  if (!Number.isFinite(hours) || hours <= DAY_PROMISE_CUTOFF_HOURS) return false;
  if (startsByTomorrowET(startAt, now)) return false;
  if (reminder24hEnabled === false) return false;
  if (customerPicked === true) return false;
  return level !== 'hour';
}

/**
 * Should a customer screen show the HOUR for this visit? Pure. True when `startAt` is null (the
 * screen's own windowless rendering applies), when the customer was told an hour (`level === 'hour'`), or when the
 * visit is inside the cutoff (the 24-hour text has gone or is due: `startAt - now <= DAY_PROMISE_CUTOFF_HOURS`).
 * Otherwise false: show the day plus "Arrival window texted the day before".
 */
function showHourFor({
  level, startAt, now = new Date(),
} = {}) {
  if (startAt == null || startAt === '') return true;
  if (level === 'hour') return true;
  const hours = hoursUntil(startAt, now);
  if (!Number.isFinite(hours)) return true;
  return hours <= DAY_PROMISE_CUTOFF_HOURS;
}

// ── Who may be promised only the day (part B1: the booking confirmation and the 72-hour reminder; part B2 and the
// screens reuse the same rule) ──

// appointment_reminders.source values of a FIRST or one-time visit the OFFICE booked (the customer did not pick the
// hour, so the office may promise only the day). Where each comes from:
//   admin_manual      routes/admin-schedule.js create, the new-caller visit, the outbound review-confirm booking
//   admin_ib          services/intelligence-bar/tools.js (the Intelligence Bar books for the office)
//   estimate_followup services/estimate-converter.js (the office converts an accepted estimate into a visit)
//   health_alert_comp services/health-alerts.js (the office-approved comp visit)
//   ops_manual        ops scripts that book a visit by hand
//   admin             legacy admin bookings
const OFFICE_BOOKING_SOURCES = Object.freeze(['admin_manual', 'admin_ib', 'estimate_followup', 'health_alert_comp', 'ops_manual', 'admin']);

// Every OTHER registerAppointment source. None of them can be promised only the day: the customer picked the hour
// (online booking), the AI call agent committed one, the origin is unknown, or the visit is a recurring child
// (a child is judged by its move history instead, never by its source). A future booking path must be put in one of
// the two lists on purpose; server/tests/day-only-promise-b1-sources.test.js fails until it is.
//   booking_new, booking_followup   routes/booking.js, services/availability.js, completion-followup-booking.js
//   estimate_accept_slot            routes/estimate-public.js, services/one-tap-purchase.js (the customer picked a slot)
//   call_recording                  services/call-recording-processor.js (the AI call agent's committed time)
//   cron_selfheal                   appointment-reminders.js backfill of a missing reminder row (origin unknown)
//   recurring_auto_extend, recurring_cancel_reseed, recurring_alert_action
//                                   routes/admin-schedule.js spawned recurring children (judged by move history)
const CUSTOMER_OR_UNKNOWN_SOURCES = Object.freeze([
  'booking_new', 'booking_followup', 'estimate_accept_slot', 'call_recording', 'cron_selfheal',
  'recurring_auto_extend', 'recurring_cancel_reseed', 'recurring_alert_action',
]);

// Statuses that end a visit: a member in one of them is no longer part of the stop the customer hears about.
const ENDED_STATUSES = ['cancelled', 'completed', 'skipped'];

// window_start: the customer-pick check matches a placement's start too (eligibility isCustomerPickedVisit).
const MEMBER_COLUMNS = ['id', 'visit_id', 'status', 'scheduled_date', 'window_start', 'is_recurring', 'recurring_parent_id',
  'date_exception', 'date_exception_source', 'date_exception_at', 'customer_asked_time', 'customer_asked_time_at'];

/** The live members of each requested row's stop: Map<requested id, member rows[]>. A row with no stop is its own
 *  member; an ended (cancelled, completed, skipped) row has none. Throws on a failed read. */
async function loadStopFacts(conn, ids) {
  const own = await conn('scheduled_services').whereIn('id', ids.map(String)).select(MEMBER_COLUMNS);
  const visitIds = [...new Set(own.map((r) => r.visit_id).filter((v) => v != null).map(String))];
  const mates = visitIds.length
    ? await conn('scheduled_services').whereIn('visit_id', visitIds).whereNotIn('status', ENDED_STATUSES).select(MEMBER_COLUMNS)
    : [];
  const membersOfVisit = new Map();
  for (const m of mates) {
    const key = String(m.visit_id);
    if (!membersOfVisit.has(key)) membersOfVisit.set(key, []);
    membersOfVisit.get(key).push(m);
  }
  return new Map(own.map((r) => {
    if (ENDED_STATUSES.includes(String(r.status || ''))) return [String(r.id), []];
    // A live grouped row whose member read lists nobody changed between the two reads: no members (not eligible, and an
    // expected-date check reads it as unverified), never the stale first-read row (pre-push Codex P1).
    return [String(r.id), r.visit_id != null ? membersOfVisit.get(String(r.visit_id)) || [] : [r]];
  }));
}

/** Map<service id, appointment_reminders.source> of the newest live reminder row of each. Throws on a failed read. */
async function loadBookingSources(conn, memberIds) {
  if (!memberIds.length) return new Map();
  const rows = await conn('appointment_reminders').whereIn('scheduled_service_id', memberIds).where('cancelled', false)
    .orderBy('created_at', 'desc').select('scheduled_service_id', 'source');
  const sources = new Map();
  for (const r of rows) if (!sources.has(String(r.scheduled_service_id))) sources.set(String(r.scheduled_service_id), r.source);
  return sources;
}

const isRecurringChild = (m) => m.is_recurring === true && m.recurring_parent_id != null;

/**
 * The explicit intent a member still carries for the slot it holds NOW: true, false, or null (read as not recorded, so the
 * existing inference decides). THE one read rule for customer_asked_time. An intent is written with one move, so it holds only
 * while no slot change was logged AFTER it: `newestSlotChange` is the newest slot-changing reschedule_log row (the row
 * isCustomerPickedVisit reads, loadNewestSlotRows with intent), carrying `after_intent` (that row is newer than
 * customer_asked_time_at, compared in SQL; the move's own log row shares its transaction's now(), so equal is NOT newer).
 * No slot change logged: the intent holds. A NULL customer_asked_time_at (written at booking) holds only while none is logged.
 */
function currentIntent(member, newestSlotChange) {
  const asked = member && member.customer_asked_time;
  if (asked !== true && asked !== false) return null;
  if (!newestSlotChange) return asked;
  if (member.customer_asked_time_at == null) return null;
  return newestSlotChange.after_intent === false ? asked : null;
}

/** A member's current explicit intent and the move history it was judged on: { intent, rows }, rows = the newest placement
 *  rows (reused by the pick check). Reads the history only for a member that has an explicit value. Throws on a failed read. */
async function memberIntentState(conn, member) {
  if (member.customer_asked_time !== true && member.customer_asked_time !== false) return { intent: null, rows: null };
  const eligibility = require('./auto-dispatch/eligibility');
  const rows = await eligibility.loadNewestSlotRows(conn, member.id, { withIntent: true });
  // Judged against the newest change of date or start, as auto-dispatch's isPersonPlacedVisit judges it: an end-only edit
  // (a longer visit) never makes the intent stale (local audit 2026-11-22). Reads further back only after an end-only edit.
  const owners = await eligibility.newestPlacementRows(conn, member.id, rows, true);
  return { intent: currentIntent(member, owners[0] || null), rows: owners };
}

/** memberIntentState's answer for several visits in one read: Map<id, true | false | null>. `rows`: their own full rows. Throws on a failed read. */
async function loadCurrentIntents(conn, rows) {
  const asked = rows.filter((row) => row.customer_asked_time === true || row.customer_asked_time === false);
  const intents = new Map(rows.map((row) => [String(row.id), null]));
  if (!asked.length) return intents;
  const { PLACEMENT_SQL } = require('./auto-dispatch/eligibility');
  const placed = (extra) => `EXISTS (SELECT 1 FROM reschedule_log WHERE reschedule_log.scheduled_service_id = scheduled_services.id AND new_date IS NOT NULL AND ${PLACEMENT_SQL}${extra})`;
  const facts = await conn('scheduled_services').whereIn('id', asked.map((row) => row.id)).select('id', 'customer_asked_time', 'customer_asked_time_at',
    conn.raw(`${placed('')} AS moved`), conn.raw(`${placed(' AND reschedule_log.created_at > scheduled_services.customer_asked_time_at')} AS after_intent`));
  for (const fact of facts) intents.set(String(fact.id), currentIntent(fact, fact.moved ? { after_intent: fact.after_intent === true } : null));
  return intents;
}

/** May this ONE member be promised only the day? `customer_asked_time` is the explicit intent for the current slot, while it
 *  still holds (currentIntent): true = a set time (never), false = the day only was chosen (skip the source and customer-pick
 *  rules), otherwise infer. Inferred: a recurring child unless the customer picked its slot; a first or one-time visit only
 *  from an office source AND only while the customer has not since picked its slot (a self-service reschedule keeps the office
 *  source, but the hour is now the customer's own). Any read fails closed. Returns { eligible, degraded }: `degraded` is true
 *  when a move-history read FAILED (the intent's history read threw, or isCustomerPickedVisit swallowed the error and answered
 *  picked), so the caller can tell a failed read from a real "the customer picked it" verdict. */
async function memberEligible(conn, member, source, { projectedStaffMove = false } = {}) {
  if (projectedStaffMove) {
    return { eligible: isRecurringChild(member) || OFFICE_BOOKING_SOURCES.includes(source), degraded: false };
  }
  let state;
  try {
    state = await memberIntentState(conn, member);
  } catch {
    return { eligible: false, degraded: true };
  }
  if (state.intent === true) return { eligible: false, degraded: false };
  if (state.intent === false) return { eligible: true, degraded: false };
  if (!isRecurringChild(member) && !OFFICE_BOOKING_SOURCES.includes(source)) return { eligible: false, degraded: false }; // no move-history read
  // Lazy: auto-dispatch/eligibility pulls the route optimizer, which reads the feature gates at load time.
  const verdict = await require('./auto-dispatch/eligibility').isCustomerPickedVisit(member, conn, state.rows);
  return { eligible: !verdict.picked, degraded: verdict.degraded === true };
}

/**
 * Which visits may be promised only the DAY? Map<id, { eligible, level, failed? }>, one bulk read per fact, stop-wide: every live
 * member of a visit's stop must be eligible, else none is. `level` comes from loadPromiseLevels; a level of 'hour' is
 * never eligible (the customer already has an hour). Any read failure: not eligible, level 'hour', failed true (fail
 * closed: the customer keeps today's window copy; `failed` is the only way to tell it from a real 'hour' verdict). A swallowed
 * move-history read failure (isCustomerPickedVisit's degraded answer) is also not eligible and failed true, with its real level. A recurring child is judged by who placed its slot (isCustomerPickedVisit, one read
 * per child of the stop). A first or one-time visit needs an office booking source (OFFICE_BOOKING_SOURCES; any other source
 * is rejected without a read) AND the same customer-pick check, since a customer's self-service reschedule leaves the office
 * source in place.
 */
/** The promise level of each id, and the ids whose read saw the visit off its rendered date (`onDate`: one date, or a
 *  Map<id, date>). With `onDate`, one facts read pinned to that date (a mismatch is unverified, pre-push Codex P1). */
async function readLevels(conn, ids, now, { ignoreLevel, onDate }) {
  if (ignoreLevel) return { levels: new Map(ids.map((id) => [id, 'none'])), moved: new Set() };
  if (!onDate) return { levels: await loadPromiseLevels(conn, ids, now), moved: new Set() };
  const promiseFacts = await loadPromiseFacts(conn, ids, now, { sameDateOnly: onDate });
  return {
    levels: new Map([...promiseFacts].map(([id, fact]) => [id, fact.level])),
    moved: new Set([...promiseFacts].filter(([, fact]) => fact.mismatch === true).map(([id]) => id)),
    judged: new Map([...promiseFacts].map(([id, fact]) => [id, fact.members || null])),
  };
}

/** The rendered date for one id (`onDate` is one date or a Map<id, date>), or null. */
function renderedDateOf(onDate, id) {
  return typeof onDate === 'string' ? onDate : onDate instanceof Map ? onDate.get(String(id)) || null : null;
}

/** The live member ids the promise read judged for one id, sorted: its stop's non-ended members, or itself alone. */
function judgedLiveIds(judged, id) {
  const live = (judged || []).filter((m) => !ENDED_STATUSES.includes(String(m.status || ''))).map((m) => `${m.id}:${m.status}`);
  return judged && judged.length ? live.sort() : null;
}

/** Adds to `moved` every id whose later stop read disagrees with the promise read: its own row is off the rendered
 *  date or gone, or the stop's live members differ (a regroup between the reads; pre-push Codex P1). */
function addMovedInStopRead(moved, facts, ids, onDate, judged) {
  for (const id of onDate ? ids : []) {
    const expected = renderedDateOf(onDate, id);
    const members = facts.get(String(id)) || [];
    const own = members.find((m) => String(m.id) === String(id));
    // A missing own row (it left its stop between the stop reads) is unverified too: siblings never speak for it.
    if (expected && (!own || dateOnlyString(own.scheduled_date) !== expected)) { moved.add(id); continue; }
    // Status too: stopPromise treats a rescheduled sibling and a pending one differently (pre-push Codex P1).
    const seen = members.map((m) => `${m.id}:${m.status}`).sort();
    const before = judged && judged.has(id) ? judgedLiveIds(judged.get(id), id) : null;
    if (expected && before && before.join() !== seen.join()) moved.add(id);
  }
}

async function dayOnlyEligibility(conn, ids, now = new Date(), options = {}) {
  if (!ids || ids.length === 0) return new Map();
  // Every read of the decision on one snapshot (told-visits readSnapshot); a snapshot that cannot open is a failed read.
  try {
    return await readSnapshot(conn, (snapshot) => eligibilityIn(snapshot, ids, now, options));
  } catch {
    return new Map(ids.map((id) => [id, { eligible: false, level: 'hour', failed: true }]));
  }
}

async function eligibilityIn(conn, ids, now, { ignoreLevel = false, onDate = null, projectedStaffMove } = {}) {
  const result = new Map();
  try {
    // A MOVE replaces the old promise (part B2), so its decision ignores the level: every visit reads as 'none'.
    // `onDate` (a send's or screen row's own rendered date) pins both reads to it: a visit seen off that date in either
    // read is unverified (not eligible, 'hour', failed), so a screen keeps the hour and an AI context withholds it.
    const { levels, moved, judged } = await readLevels(conn, ids, now, { ignoreLevel, onDate });
    const facts = await loadStopFacts(conn, ids);
    addMovedInStopRead(moved, facts, ids, onDate, judged);
    const memberIds = [...new Set([...facts.values()].flat().map((m) => String(m.id)))];
    const sources = await loadBookingSources(conn, memberIds);
    for (const id of ids) {
      if (moved.has(id)) { result.set(id, { eligible: false, level: 'hour', failed: true }); continue; }
      const level = levels.get(id) || 'hour';
      const members = facts.get(String(id)) || [];
      let eligible = level !== 'hour' && members.length > 0;
      let degraded = false;
      for (const member of eligible ? members : []) {
        const verdict = await memberEligible(conn, member, sources.get(String(member.id)), { projectedStaffMove });
        if (!verdict.eligible) { eligible = false; degraded = verdict.degraded; break; }
      }
      // A degraded move-history read is not eligible (senders keep today's window copy) and carries the same failed marker
      // as a failed bulk read, so an AI context says only the day while a screen keeps the hour.
      result.set(id, degraded ? { eligible, level, failed: true } : { eligible, level });
    }
  } catch {
    // failed: true marks a READ FAILURE (as opposed to a real "customer was told an hour" verdict, which has the same
    // eligible/level). A screen ignores it and keeps showing the hour; an AI context (day-only-ai-context.js) says only the day.
    for (const id of ids) result.set(id, { eligible: false, level: 'hour', failed: true });
  }
  return result;
}

/**
 * The per-send decision for the booking confirmation and the 72-hour reminder (and part B2's move notices): should this
 * send promise only the day? { dayOnly, level, eligible }. `id` is one visit, or `ids` every member of a stop (all must
 * be eligible). The cheap checks (cutoff, the customer's 24-hour reminder) run first, so an
 * inside-the-cutoff send and a 24-hour-reminder-off customer read nothing from the database.
 * `ignoreLevel` (a delayed move recovery whose caller proved the visit's only hour promise predates the notice): the old
 * promise level is not read, as for a move.
 */
async function dayOnlySendDecision(conn, { id = null, ids = null, startAt, now = new Date(), reminder24hEnabled, ignoreLevel = false } = {}) {
  const wanted = (ids && ids.length ? ids : [id]).filter((v) => v != null);
  const no = { dayOnly: false, level: null, eligible: false };
  if (!wanted.length) return no;
  if (!shouldPromiseDayOnly({ startAt, now, reminder24hEnabled, customerPicked: false, level: 'none' })) return no;
  const onDate = startAt == null ? null : etDateString(startAt instanceof Date ? startAt : new Date(startAt)) || null;
  const verdicts = await dayOnlyEligibility(conn, wanted, now, { ignoreLevel, onDate });
  // A stop is judged as a whole: every requested member must be eligible, and no member's latest promise may be an hour.
  const all = wanted.map((w) => verdicts.get(w) || { eligible: false, level: 'hour' });
  const eligible = all.every((a) => a.eligible);
  const levels = all.map((a) => a.level);
  const level = levels.includes('hour') ? 'hour' : levels.includes('day') ? 'day' : 'none';
  const dayOnly = shouldPromiseDayOnly({ startAt, now, reminder24hEnabled, customerPicked: !eligible, level });
  return { dayOnly, level, eligible };
}

// ── Move notices (part B2): an office move, a customer move, a rain move and a series move ──

/** The ET calendar day of a date-like value ('YYYY-MM-DD', a Date, an ISO string), or null. */
function dayOf(value) {
  try {
    return value == null || value === '' ? null : dateOnlyString(value) || null;
  } catch {
    return null;
  }
}

/** What an office request says about the new time: "the customer asked for this time" (true) is a set time; anything
 *  else (the box absent or unchecked) chooses the day only. */
function officeMoveIntent(customerAskedTime) {
  return customerAskedTime === true ? 'set_time' : 'day';
}

/**
 * Should this MOVE notice promise only the new DAY? True only when ALL hold:
 *  - the DATE changes (`oldDate !== newDate`): a same-day re-time always names the new window, and a day-only "now Tuesday"
 *    for a visit that was already Tuesday reads wrong;
 *  - the new start is more than DAY_PROMISE_CUTOFF_HOURS away (the 24-hour text will still go out and give the window);
 *  - the customer's 24-hour reminder will really be sent (`reminder24hEnabled`, see reminder24hWillSend);
 *  - the intent is day-only: 'set_time' -> never; 'day' -> yes; anything else (a rain move, a series move, a caller that
 *    does not say) -> the visit's recorded intent (`customer_asked_time` true = set time, false = day only, NULL = inferred
 *    as dayOnlyEligibility does: a first visit by its booking source, a recurring child unless the customer picked its slot).
 * The OLD promise level is not read: the move replaces the old promise. Any read failure is false (the window text is the
 * safe side). `ids` (or `id`) are the visits whose recorded intent decides; every one must be day-only.
 */
async function dayOnlyMoveDecision(conn, {
  id = null, ids = null, newStartAt, oldDate, newDate, now = new Date(), reminder24hEnabled, intent, projectedStaffMove,
} = {}) {
  try {
    const from = dayOf(oldDate);
    const to = dayOf(newDate);
    if (!from || !to || from === to) return false;
    if (!shouldPromiseDayOnly({ startAt: newStartAt, now, reminder24hEnabled, customerPicked: false, level: 'none' })) return false;
    if (intent === 'set_time') return false;
    if (intent === 'day') return true;
    const wanted = (ids && ids.length ? ids : [id]).filter((v) => v != null);
    if (!wanted.length) return false;
    const verdicts = await dayOnlyEligibility(conn, wanted, now, { ignoreLevel: true, projectedStaffMove });
    return wanted.every((w) => verdicts.get(w)?.eligible === true);
  } catch {
    return false;
  }
}

/**
 * A held or merged MOVE notice re-sent later as a confirmation (a quiet-hours hold, a coalesced repeat move; part B2): may it
 * still promise only the day? The recorded intent decides, not the caller: `customer_asked_time` must be explicitly FALSE
 * (day only was chosen for the visit's current slot; true = a set time stays a window, NULL = today's rules decide).
 * Every live member of the stop must be eligible (dayOnlyEligibility, old level ignored), as for any day-only decision.
 * The move replaced the old promise, so an older hour promise does not block it, but a window promised for THIS date (a
 * newer known window) always does: a day promise is never sent over a newer known window. An unknown-window promise or an
 * unreadable promise: false. The 24.25 h cutoff and the 24-hour reminder as in shouldPromiseDayOnly. Never throws.
 */
async function dayOnlyReplayDecision(conn, { id, startAt, now = new Date(), reminder24hEnabled } = {}) {
  try {
    if (id == null || !shouldPromiseDayOnly({ startAt, now, reminder24hEnabled, customerPicked: false, level: 'none' })) return false;
    // The intent, the stop-wide eligibility and the promise read on ONE snapshot (told-visits readSnapshot).
    return await readSnapshot(conn, (snapshot) => replayIn(snapshot, { id, startAt, now }));
  } catch {
    return false;
  }
}

async function replayIn(conn, { id, startAt, now }) {
  const row = await conn('scheduled_services').where({ id: String(id) }).first('id', 'customer_asked_time', 'customer_asked_time_at');
  if (!row || (await memberIntentState(conn, { ...row, id: row.id ?? String(id) })).intent !== false) return false;
  // Stop-wide, like every other day-only decision: every live member of the visit's stop must be eligible too (a sibling the
  // customer picked blocks it), with the old level ignored (the move replaced the old promise; the check below judges the new date).
  if ((await dayOnlyEligibility(conn, [String(id)], now, { ignoreLevel: true })).get(String(id))?.eligible !== true) return false;
  // The date being rendered (startAt's ET date) is the expected date (pre-push Codex P1, 2026-11-24): an off-date promise
  // does not stand, so a sibling's hour for THIS date is never hidden by another member's older-date slot, and a visit
  // seen on another date answers an unknown window (no day-only text).
  const renderDate = etDateString(startAt instanceof Date ? startAt : new Date(startAt));
  const promise = (await resolvePromises(conn, [id], now, { sameDateOnly: renderDate })).get(id);
  if (!promise) return true;
  if (promise.start_at == null) return promise.level === 'day';
  return etDateString(new Date(promise.start_at)) !== etDateString(startAt instanceof Date ? startAt : new Date(startAt));
}

/** Records the office's "customer asked for this time" (true) or "day only" (false) on the moved visit(s). Throws on a failed write. ONLY for a caller that runs inside the
 *  transaction that moved the visit (admin-schedule.js recordOfficeMoveIntent): the intent then belongs to that move. A mover
 *  that owns its UPDATE writes the columns in the same statement instead (moveIntentColumns); a write AFTER the commit could
 *  land over a later move's intent (A -> B -> C -> B) and is never used. */
async function recordCustomerAskedTime(conn, ids, asked) {
  const list = [...new Set((ids || []).filter((v) => v != null).map(String))];
  if (!list.length) return 0;
  // customer_asked_time_at: the database clock, so the intent reads as stale once a newer slot change is logged (currentIntent).
  return conn('scheduled_services').whereIn('id', list).update(intentColumns(conn, asked));
}

/** The two intent columns, as they are written together: the value and the database clock (now()). */
function intentColumns(conn, asked) {
  return { customer_asked_time: asked === true, customer_asked_time_at: conn.raw('now()') };
}

// Where the CUSTOMER picks the new slot of a move (rebooker options.sourceSurface): the public rescheduler, a text reply or
// accepted text offer, the call agent (a staff-applied call reschedule included, call-reschedule-apply.js). Such a move records
// "the customer asked for this time" without its caller saying so.
// Since owner 2026-11-26 ("even reservices or reschedules by customers can be moved"; "lock waves assessments, but clear
// the rest") such a move records it only for a Waves Assessment (`assessment`, the mover's isAssessmentBooking read). Any
// other visit the customer moves records nothing: the night run may move it, and the customer's screens and reminders
// still show the hour they picked, because the day-only promise infers it from the move record (isCustomerPickedVisit).
const CUSTOMER_MOVE_SURFACES = Object.freeze(['customer_web', 'sms_reply', 'call_reschedule', 'call_makeup']);

/** The intent a move records for the slot it sets: an explicit boolean from the caller (options.customerAskedTime: the office
 *  box on a dispatch board move) or true for a customer surface; otherwise undefined (the move records no intent). A series
 *  move records the office box on its ANCHOR only, the occurrence the office picked the slot for (local audit 2026-11-22:
 *  a staff placement alone no longer holds a visit, so the box is what keeps the night jobs off that slot). */
function moveIntentFor(options, { series = false, anchor = false, assessment = false } = {}) {
  if ((!series || anchor === true) && typeof options?.customerAskedTime === 'boolean') return options.customerAskedTime;
  return assessment === true && isCustomerMoveSurface(options) ? true : undefined;
}

/** Does this move come from a customer surface (so the mover must say whether the visit is a Waves Assessment)? */
function isCustomerMoveSurface(options) {
  return CUSTOMER_MOVE_SURFACES.includes(options?.sourceSurface);
}

/**
 * The intent columns a MOVER adds to its own UPDATE of scheduled_services, so the intent is written by the same statement,
 * in the same transaction, as the slot change it describes (and shares its now() with the move's reschedule_log row): the
 * intent is bound to its own move, with no later write to race a newer move (customer_asked_time_at, currentIntent). {} when
 * the move records no intent, or when the move did not change the
 * slot (`slotChanged` false: a technician-only change keeps the intent of the slot it holds). `series`: a series move records
 * the intent of a CUSTOMER surface on every row, and the office box on the `anchor` row only. `assessment`: the row is a Waves
 * Assessment (the only visit a customer surface still records "asked for this time" on, owner 2026-11-26).
 */
function moveIntentColumns(conn, options, { slotChanged = true, series = false, anchor = false, assessment = false } = {}) {
  if (slotChanged !== true) return {};
  const asked = moveIntentFor(options, { series, anchor, assessment });
  return { ...(asked === undefined ? {} : intentColumns(conn, asked)), ...staffLockRelease(options, { series, anchor }) };
}

/** The reschedule form's lock switch turned off (options.releaseStaffLock): the staff lock is cleared by the same UPDATE. A
 *  series move clears it on the anchor only, the visit the office was looking at. */
function staffLockRelease(options, { series, anchor }) {
  return options?.releaseStaffLock === true && (!series || anchor === true) ? { auto_dispatch_locked: false } : {};
}

/** The visit's start time from its ET date and window start, or null. */
function composeStartAt(row) {
  const date = dateOnlyString(row && row.scheduled_date);
  const time = row && row.window_start ? String(row.window_start).slice(0, 8) : null;
  if (!date || !time) return null;
  const at = parseETDateTime(`${date}T${time}`);
  return at instanceof Date && !Number.isNaN(at.getTime()) ? at : null;
}

/**
 * Should a customer screen show the HOUR for each of these visits? Map<id, { showHour, level, eligible, failed? }>. Rows carry at
 * least id, scheduled_date and window_start. showHour = !eligible || the start is missing/invalid || it is within DAY_PROMISE_CUTOFF_HOURS. One bulk eligibility
 * read for all rows. A failed read: showHour true for every row (the safe side for a screen: the customer keeps seeing
 * the hour they may have been told) and `failed: true` on each, so an AI context can choose the other safe side.
 */
async function loadTimeDisplay(conn, rows, now = new Date()) {
  const out = new Map();
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.id != null) : [];
  // Each row is pinned to the date it renders (pre-push Codex P1): a visit moved between the screen's read and this one
  // keeps its hour, and an hour told for the rendered date is never dropped against a newer date.
  const onDate = new Map(list.map((r) => [String(r.id), dateOnlyString(r.scheduled_date)]).filter(([, d]) => d));
  const verdicts = await dayOnlyEligibility(conn, list.map((r) => r.id), now, { onDate });
  for (const r of list) {
    const { eligible, level, failed } = verdicts.get(r.id) || { eligible: false, level: 'hour' };
    const hours = hoursUntil(composeStartAt(r), now);
    out.set(r.id, {
      showHour: !eligible || !Number.isFinite(hours) || hours <= DAY_PROMISE_CUTOFF_HOURS,
      level,
      eligible,
      // Only on a failed eligibility read; every other row keeps its shape. Callers that ignore it behave as before.
      ...(failed === true ? { failed: true } : {}),
    });
  }
  return out;
}

// ── The office's view (part E): what was this customer told? ──

// The admin schedule shows "Told: ..." for visits this many days out (the ones a day-only promise can still hold).
const TOLD_HORIZON_DAYS = 14;

/**
 * What the customer was told, from the resolved promise itself (never the visit's current window): { level, dayOnly, date,
 * window }. level is told-visits.promiseLevelOf, the same rule loadPromiseLevels uses. A known slot (start_at, an ISO
 * instant) gives `date` (its ET date) and `window` (the arrival range the customer heard: the ET start plus 2 hours, as
 * arrivalWindowRange quotes it; the visit's own window is the job's length, never quoted). An unknown slot gives null for
 * both. A day-only promise event carries no date (start_at null, level 'day'), so its date and window are null too.
 */
function toldOf(promise) {
  const level = promiseLevelOf(promise);
  const told = { level, dayOnly: level === 'day', date: null, window: null };
  const start = promise && promise.start_at != null ? new Date(promise.start_at) : null;
  if (!start || Number.isNaN(start.getTime())) return told;
  const { hour, minute } = etParts(start);
  const pad = (n) => String(n).padStart(2, '0');
  told.date = etDateString(start);
  told.window = formatSmsTimeRange(arrivalWindowRange(`${pad(hour)}:${pad(minute)}`));
  return told;
}

const entryOf = (out, id) => {
  if (!out.has(id)) out.set(id, {});
  return out.get(id);
};

/**
 * What the office's visit cards and edit window need: Map<id, { customerAskedTime, autoDispatchLocked, told }>. Rows carry at least id,
 * scheduled date (`scheduled_date` or `scheduledDate`) and status. ONE bulk read of the CURRENT intent (`customer_asked_time` judged by currentIntent) for every row,
 * and ONE bulk resolvePromises read for the open visits of the next TOLD_HORIZON_DAYS days (never per row).
 * `told` = { level: 'none' | 'day' | 'hour', dayOnly, date, window } (toldOf). A failed read leaves that field out: the office
 * sees no badge rather than a promise nobody can prove (the fail-closed answer would read as "hour").
 */
async function loadOfficeToldFields(conn, rows, now = new Date()) {
  const out = new Map();
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.id != null) : [];
  if (!list.length) return out;
  const entry = (id) => entryOf(out, id);
  let visitsForReminders = [];
  try {
    // The CURRENT intent (currentIntent, the one read rule), not the raw column: an intent a later slot-changing move left
    // behind reads as not recorded (null), so the box never pre-checks a choice the customer made for an older slot. Both
    // facts come from this ONE query (the same filter and comparison as eligibility.loadNewestSlotRows withIntent).
    const slotRows = (extra) => `EXISTS (SELECT 1 FROM reschedule_log WHERE reschedule_log.scheduled_service_id = scheduled_services.id
      AND new_date IS NOT NULL AND ${require('./auto-dispatch/eligibility').SLOT_CHANGED_SQL}${extra})`;
    const stored = await conn('scheduled_services').whereIn('id', list.map((r) => r.id)).select(
      'id', 'customer_id', 'property_id', 'customer_asked_time', 'customer_asked_time_at', 'auto_dispatch_locked',
      conn.raw(`${slotRows('')} AS has_slot_change`),
      conn.raw(`${slotRows(' AND reschedule_log.created_at > scheduled_services.customer_asked_time_at')} AS slot_after_intent`),
    );
    for (const r of stored) {
      const newest = r.has_slot_change ? { after_intent: r.slot_after_intent === true } : null;
      const intent = currentIntent(r, newest);
      entry(r.id).customerAskedTime = intent === true ? true : intent === false ? false : null;
      // The staff lock, the other half of the forms' one lock switch: a feed that lacks it must not open the switch on Off.
      entry(r.id).autoDispatchLocked = r.auto_dispatch_locked === true;
    }
    visitsForReminders = stored.map((r) => ({ id: r.id, customer_id: r.customer_id, property_id: r.property_id }));
  } catch { /* no pre-fill: the box starts unchecked */ }
  try {
    const first = etDateString(now);
    const last = etDateString(addETDays(now, TOLD_HORIZON_DAYS));
    const open = list.filter((r) => {
      const day = dayOf(r.scheduled_date !== undefined ? r.scheduled_date : r.scheduledDate);
      return day && day >= first && day <= last && ![...ENDED_STATUSES, 'rescheduled'].includes(String(r.status || ''));
    });
    if (open.length) {
      const promises = await resolvePromises(conn, open.map((r) => r.id), now, { dropOffDateSeriesTombstones: true });
      for (const r of open) entry(r.id).told = toldOf(promises.get(r.id));
    }
  } catch { /* no badge */ }
  await addReminder24hFields(conn, out, visitsForReminders);
  return out;
}

/**
 * `reminder24hOn` per row: will the customer's 24-hour reminder go out for THIS visit (appointment-reminders.
 * loadVisitReminder24hAnswers, the senders' own rule including a saved property's toggles under enforcement, read-only, bulk
 * per payload)? The office's phone-script hint needs it, because a day-only promise is made only when that text will go out
 * (shouldPromiseDayOnly). A failed read leaves the field OUT: the client reads that as "will not go out", the senders' own
 * answer for unreadable preferences (reminder24hWillSend), so the hint then tells staff to name the time.
 */
async function addReminder24hFields(conn, out, visits) {
  try {
    const answers = await require('./appointment-reminders').loadVisitReminder24hAnswers(conn, visits);
    for (const [id, on] of answers) entryOf(out, id).reminder24hOn = on;
  } catch { /* no field */ }
}

module.exports = {
  DAY_EMAIL_TEMPLATE_KEYS,
  isDayOnlyEmail,
  promisedDateFromEmailKey,
  dayOnlyStoredCopyStale,
  PROMISE_META_KEYS,
  promiseMetaOf,
  withPromiseMeta,
  OFFICE_BOOKING_SOURCES,
  CUSTOMER_OR_UNKNOWN_SOURCES,
  dayOnlyEligibility,
  dayOnlySendDecision,
  loadTimeDisplay,
  ENDED_STATUSES,
  loadOfficeToldFields,
  TOLD_HORIZON_DAYS,
  dayOnlyMoveDecision,
  dayOnlyReplayDecision,
  officeMoveIntent,
  recordCustomerAskedTime,
  moveIntentColumns,
  moveIntentFor,
  isCustomerMoveSurface,
  CUSTOMER_MOVE_SURFACES,
  DAY_PROMISE_CUTOFF_HOURS,
  DAY_PROMISE_META,
  currentIntent,
  memberIntentState,
  loadCurrentIntents,
  shouldPromiseDayOnly,
  showHourFor,
  // Re-exported so later parts read the visit's promise level from one place.
  loadPromiseLevels,
};
