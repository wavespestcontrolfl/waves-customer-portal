/**
 * Night told-lock (owner 2026-11-05, "D1 a"): which visits has the customer actually been told a time for?
 * GATE_DAY_ONLY_PROMISE (owner 2026-11-05 "D2 a"): and which only the DAY for? loadPromiseLevels answers with
 * 'none' / 'day' / 'hour'; loadToldVisitIds({ anyPromise: true }) is the "told anything" set.
 *
 * The answer is the system's own record of what went out, the no-show detector's promise reader
 * (no-show-detector.js loadPromiseEvents + latestPromises: delivered texts and pushes, emails, call commitments,
 * bookings, applied reschedules, series moves). A visit is TOLD when its latest promise carries a known slot
 * (start_at != null). reminder_72h_sent is NOT used: the sender also sets it when the 72-hour reminder was skipped
 * (customer opted out, booked inside 72 hours, a time change inside 72 hours marks it covered).
 *
 * A latest promise with an unknown window ("at a time we'll confirm", a legacy move notice without a saved time) does
 * NOT count as told by default. With `anyPromise` (GATE_DAY_ONLY_PROMISE, auto-dispatch only) it does: the dispatcher
 * moves DATES, and a customer told only the day was still told that day. The levels reader treats an unknown window
 * as 'hour' (fail closed).
 *
 * A WITHDRAWN latest promise (`withdrawn: true`: Quick Move's "let the customer pick a day" text, no-show-detector.js
 * PICK_HANDOFF_MESSAGE_TYPE_PREFIX) is never told, with `anyPromise` too. That text takes the old time back, tells no new
 * one, and tells the customer the night run books the visit if they do not pick (rain-out.js handOffToCustomer; the
 * owner's 2026-11-17 "pick limit" exemption in move-limit.js). A time picked afterwards is a newer promise and freezes
 * again. The levels reader still answers 'hour' for it (an unknown window, fail closed), so a delayed day-only body for
 * the old date never goes over it (appointment-reminders.js delayedSendIsStale).
 *
 * Throws when a read fails: every caller must fail closed (route-tiers loadReminderFreeze returns failed: true, the
 * day re-plan keeps every stop fixed). no-show-detector is required lazily, inside the function, so this module can be
 * loaded from route-tiers without a require cycle.
 */

/**
 * The requested rows and every member of their stops (same visit_id), in ANY status: a grouped reminder's window is
 * linked to whichever member won the send claim, and that member may since have been cancelled (no-show-detector.js
 * stopPromise, codex P1 round 25), so the evidence must be read from all of them.
 */
async function loadStopMembers(conn, ids) {
  const rows = await conn('scheduled_services').whereIn('id', ids).select('id', 'visit_id', 'status', 'scheduled_date');
  const visitIds = [...new Set(rows.map((r) => r.visit_id).filter((v) => v != null).map(String))];
  const members = visitIds.length
    ? await conn('scheduled_services').whereIn('visit_id', visitIds).select('id', 'visit_id', 'status', 'scheduled_date') : [];
  const membersOf = new Map();
  for (const member of members) {
    const key = String(member.visit_id);
    if (!membersOf.has(key)) membersOf.set(key, []);
    membersOf.get(key).push(member);
  }
  const stopOf = new Map(rows.map((r) => [String(r.id), r.visit_id != null ? membersOf.get(String(r.visit_id)) || [] : []]));
  // Two reads of one id that disagree (a move between them) give null: an unknown date, so the filter fails closed
  // and an expected-date read reports a mismatch (pre-push Codex P1).
  const dateOf = new Map(rows.map((r) => [String(r.id), visitDateOf(r.scheduled_date)]));
  for (const m of members) {
    const id = String(m.id);
    const day = visitDateOf(m.scheduled_date);
    dateOf.set(id, dateOf.has(id) && dateOf.get(id) !== day ? null : day);
  }
  // A grouped row missing from its own stop read (it left the stop between the reads) has an unknown date too.
  for (const r of rows) {
    if (r.visit_id != null && !(stopOf.get(String(r.id)) || []).some((m) => String(m.id) === String(r.id))) dateOf.set(String(r.id), null);
  }
  const rowOf = new Map(rows.map((r) => [String(r.id), r]));
  return { stopOf, memberIds: members.map((m) => String(m.id)), dateOf, rowOf };
}

/** A visit's calendar date as 'YYYY-MM-DD', or null when it is missing or unreadable (the caller then fails closed). */
function visitDateOf(value) {
  try {
    if (value == null || value === '') return null;
    const { dateOnlyString, validDateOnly } = require('../../utils/date-only');
    const day = dateOnlyString(value);
    return validDateOnly(day) ? day : null;
  } catch {
    return null;
  }
}

/** The ET calendar date of a promise slot, or null. */
function slotDateOf(start) {
  try {
    return require('../../utils/datetime-et').etDateString(start) || null;
  } catch {
    return null;
  }
}

/** A 72-hour day-only reminder belongs to `visitDate` when its recorded `promised_date` matches `visitDate`
 *  exactly, or (when no `promised_date` is recorded) when sent 0–4 ET calendar days before it. Missing or
 *  unparseable dates fail closed (true). */
function isReminder72hOnVisitDate(promise, visitDate) {
  if (!visitDate) return true;
  const { diffDateOnlyDays, validDateOnly } = require('../../utils/date-only');
  if (promise?.promised_date != null) {
    return !validDateOnly(promise.promised_date) || promise.promised_date === visitDate;
  }
  if (!promise?.communicated_at) return true;
  const sentAt = new Date(promise.communicated_at);
  const sentDay = Number.isNaN(sentAt.getTime()) ? null : slotDateOf(sentAt);
  if (!sentDay) return true;
  const diff = diffDateOnlyDays(sentDay, visitDate);
  return diff == null || (diff >= 0 && diff <= 4);
}

function isStrictDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return require('../../utils/date-only').validDateOnly(value);
}

/** Is this promise about `visitDate` (the REQUESTED visit's own date)? A known slot on another ET date is not (owner
 *  2026-11-24, "fix"), a 72-hour day-only reminder matches `promised_date` (or 0–4 days when absent), and a
 *  start_at-null series_move tombstone only pins the occurrence's post-move date (`series_after_date`, owner
 *  2026-12-21). Pre-72h day-only confirmations, unknown windows, missing/invalid dates and unreadable slots keep
 *  the promise (fail closed). */
function onVisitDate(promise, visitDate) {
  if (!promise || !isStrictDateOnly(visitDate)) return true;
  if (promise.start_at == null) {
    if (promise.tier === 'reminder72h' && promise.level === 'day') {
      return isReminder72hOnVisitDate(promise, visitDate);
    }
    if (promise.source === 'series_move' && promise.series_after_date != null) {
      return !isStrictDateOnly(promise.series_after_date) || promise.series_after_date === visitDate;
    }
    return true;
  }
  const at = new Date(promise.start_at);
  const slotDate = Number.isNaN(at.getTime()) ? null : slotDateOf(at);
  return !slotDate || visitDate === slotDate;
}

/** The stop-wide resolved promise for each requested id: Map<id, promise|null>. One stop-members read and one
 *  loadPromiseEvents read, however many ids. Throws when a read fails. With `sameDateOnly` (loadPromiseFacts only), a
 *  promise whose slot is on another date than the REQUESTED visit's date does not stand: it is dropped AFTER every
 *  supersession rule (a newer notice still replaces an older one, even when the newer one is the off-date one), so
 *  nothing it replaced comes back. A single visit's off-date latest reads null; in a stop, stopPromise's `keep` test
 *  drops off-date candidates before its newest/earliest choice, so a sibling's current hour still stands. */
/** Runs `fn` on ONE read-only REPEATABLE READ snapshot of the database (owner 2026-11-24 *snapshot*): a decision that reads
 *  a visit, its stop and its promises in several queries then sees one moment, so a move or regroup between the queries
 *  cannot make them disagree. A caller's own transaction (conn.isTransaction) is used as is: its isolation is the caller's. */
const SNAPSHOT = Object.freeze({ isolationLevel: 'repeatable read', readOnly: true });
const opensSnapshot = (conn) => Boolean(conn) && !conn.isTransaction && typeof conn.transaction === 'function';
async function readSnapshot(conn, fn) {
  return opensSnapshot(conn) ? conn.transaction((trx) => fn(trx), SNAPSHOT) : fn(conn);
}

function resolveVisitEntry(stop, id, eventsByVisit, latest, now, keep, candidatesOut) {
  const detector = require('../no-show-detector');
  const stopOpts = {
    ...(keep ? { keep } : {}),
    ...(candidatesOut ? { onCandidates: (own) => candidatesOut.set(id, own) } : {}),
  };
  const promise = stop.length > 1
    ? detector.stopPromise(stop, eventsByVisit, now, stopOpts)
    : latest.get(String(id));
  if (promise && keep && !keep(promise)) return null;
  if (stop.length <= 1 && candidatesOut) candidatesOut.set(id, promise ? [promise] : []);
  return promise || null;
}

function keepPredicateFor(sameDateOnly, dropOffDateSeriesTombstones, visitDate) {
  if (sameDateOnly) return (promise) => onVisitDate(promise, visitDate);
  if (!dropOffDateSeriesTombstones || !visitDate) return null;
  return (promise) => !(promise?.source === 'series_move' && promise.start_at == null) || onVisitDate(promise, visitDate);
}

async function resolvePromises(conn, ids, now, options = {}) {
  // Its own reads on one snapshot too (readSnapshot); it re-enters itself ONCE on the snapshot's transaction (onSnapshot).
  if (!options.onSnapshot && opensSnapshot(conn)) {
    return conn.transaction((trx) => resolvePromises(trx, ids, now, { ...options, onSnapshot: true }), SNAPSHOT);
  }
  const { sameDateOnly = false, dropOffDateSeriesTombstones = false, membersOut = null, firstOut = null, candidatesOut = null, latestByVisitOut = null } = options;
  const detector = require('../no-show-detector');
  const wanted = ids.map(String);
  const { stopOf, memberIds, dateOf, rowOf } = await loadStopMembers(conn, wanted);
  const events = await detector.loadPromiseEvents(conn, [...new Set([...wanted, ...memberIds])], { now });
  const latest = detector.latestPromises(events, now);
  if (latestByVisitOut) {
    for (const [k, v] of latest.entries()) latestByVisitOut.set(k, v);
  }
  const eventsByVisit = detector.byVisit(events);
  // `sameDateOnly` may be the EXPECTED date (the date a confirmation replay renders, time-promise
  // dayOnlyReplayDecision): the filter then uses that date, and a visit observed on another date (or none) answers an
  // unknown-window promise, read as 'hour' (fail closed: the stale body is suppressed). Pre-push Codex P1, 2026-11-24.
  // It may also be a Map<id, date> (a customer screen's rows, each rendered on its own date).
  const expectedOf = (id) => (typeof sameDateOnly === 'string' ? sameDateOnly
    : sameDateOnly instanceof Map ? sameDateOnly.get(String(id)) || null : null);
  return new Map(ids.map((id) => {
    const expected = expectedOf(id);
    const stop = stopOf.get(String(id)) || [];
    // `membersOut` (an expected-date read): the stop members this read judged, so a later read can prove it saw the same.
    // A standalone visit is its own one member, so joining a stop between the reads is a change too (Codex P1).
    const judged = stop.length ? stop : [rowOf.get(String(id))].filter(Boolean);
    if (membersOut) membersOut.set(id, judged.map((m) => ({ id: String(m.id), status: m.status })));
    if (expected && dateOf.get(String(id)) !== expected) {
      return [id, { visit_id: id, start_at: null, communicated_at: null, date_mismatch: true }];
    }
    const visitDate = sameDateOnly
      ? expected || dateOf.get(String(id)) || null
      : (dropOffDateSeriesTombstones ? dateOf.get(String(id)) || null : null);
    const keep = keepPredicateFor(sameDateOnly, dropOffDateSeriesTombstones, visitDate);
    if (firstOut && visitDate) {
      const first = earliestToldOnDate(judged.flatMap((m) => eventsByVisit.get(String(m.id)) || []), visitDate, now);
      if (first) firstOut.set(id, first);
    }
    return [id, resolveVisitEntry(stop, id, eventsByVisit, latest, now, keep, candidatesOut)];
  }));
}

/** The earliest hour slot (a Date) the customer was told for `visitDate` in the CURRENT run of hour notices: the
 *  stop's events read newest first, back to the first one that breaks the run (a day-only notice, a withdrawn time, or
 *  a known slot on another date). An unknown window neither counts nor breaks the run. null when no known slot is in
 *  the run. The day re-plan caps a told stop at 2 hours after this slot (owner 2026-11-25 *cap 2*, row 62): a told 9
 *  may become 11, and then it stays at 11, so repeated re-plans and 3-day texts cannot walk the time later. */
function earliestToldOnDate(events, visitDate, now) {
  const at = (value) => {
    const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(time) ? time : NaN;
  };
  const told = events.filter((e) => Number.isFinite(at(e.communicated_at)) && at(e.communicated_at) <= now.getTime())
    .sort((a, b) => at(b.communicated_at) - at(a.communicated_at));
  let first = null;
  for (const event of told) {
    if (event.withdrawn === true || event.level === 'day') break;
    if (event.start_at == null) continue;
    const start = event.start_at instanceof Date ? event.start_at : new Date(event.start_at);
    if (Number.isNaN(start.getTime())) continue;
    if (slotDateOf(start) !== visitDate) break;
    if (!first || start < first) first = start;
  }
  return first;
}

const SIGNUP_CONFIRMATION_TEMPLATE_KEYS = Object.freeze([
  'estimate.accepted_signup', 'estimate.accepted_onboarding', 'estimate.accepted_additional_property',
]);
const DELIVERED_EMAIL_STATUSES = Object.freeze([
  'sent', 'processed', 'delivered', 'complained', 'spam_report', 'unsubscribed',
]);
const DELIVERED_EMAIL_STATUS_SET = new Set(DELIVERED_EMAIL_STATUSES);
const QUEUED_IN_FLIGHT_MS = 2 * 60 * 1000;
const SIGNUP_APPOINTMENT_PREFIX = 'Your first visit is scheduled for ';
const DELIVERED_STATUS_SQL = DELIVERED_EMAIL_STATUSES.map((s) => `'${s}'`).join(', ');
const EFFECTIVE_SIGNUP_SENT_SQL = `COALESCE(
  CASE WHEN em.status IN (${DELIVERED_STATUS_SQL}) AND COALESCE(em.sent_at, em.delivered_at) IS NOT NULL THEN COALESCE(em.sent_at, em.delivered_at) END,
  CASE WHEN rec.status IN (${DELIVERED_STATUS_SQL}) AND COALESCE(rec.sent_at, rec.delivered_at) IS NOT NULL THEN COALESCE(rec.sent_at, rec.delivered_at) END,
  CASE WHEN em.status = 'queued' THEN COALESCE(em.queued_at, em.created_at) END,
  CASE WHEN rec.status = 'queued' THEN COALESCE(rec.queued_at, rec.created_at) END
)`;

function toMsOrNaN(value) {
  if (value == null) return NaN;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function resolveEmailLegMs({ status, sentAt, deliveredAt, queuedAt, createdAt }, nowMs, includeInFlight) {
  const delivered = sentAt || deliveredAt;
  if ((status == null && delivered != null) || DELIVERED_EMAIL_STATUS_SET.has(status)) {
    const ms = toMsOrNaN(delivered);
    return Number.isFinite(ms) && ms <= nowMs ? ms : NaN;
  }
  if (includeInFlight && status === 'queued') {
    const ms = toMsOrNaN(queuedAt || createdAt);
    return Number.isFinite(ms) && ms <= nowMs && ms >= nowMs - QUEUED_IN_FLIGHT_MS ? ms : NaN;
  }
  return NaN;
}

function resolveSignupEmailEffectiveMs(row, now = new Date(), { includeInFlight = true } = {}) {
  const nowMs = toMsOrNaN(now);
  if (!Number.isFinite(nowMs) || !row) return NaN;
  const origMs = resolveEmailLegMs(
    { status: row.status, sentAt: row.sent_at, deliveredAt: row.delivered_at, queuedAt: row.queued_at, createdAt: row.created_at },
    nowMs, includeInFlight,
  );
  const recMs = resolveEmailLegMs(
    { status: row.recovery_status, sentAt: row.recovery_sent_at, deliveredAt: row.recovery_delivered_at, queuedAt: row.recovery_queued_at, createdAt: row.recovery_created_at },
    nowMs, includeInFlight,
  );
  if (Number.isFinite(origMs) && Number.isFinite(recMs)) return Math.max(origMs, recMs);
  return Number.isFinite(origMs) ? origMs : recMs;
}

function signupEmailMatchesVisitSlot(appointmentLine, scheduledDate, windowStart) {
  const line = String(appointmentLine || '').trim();
  if (!line) return false;
  if (!line.startsWith(SIGNUP_APPOINTMENT_PREFIX)) return true;
  const dateStr = require('./dates').toDateStr(scheduledDate);
  if (!dateStr) return true;
  const expected = require('../estimate-accepted-email')._private.appointmentLineFor({ scheduled_date: dateStr, window_start: windowStart || null });
  return !expected || line === expected;
}

function applySignupDeliveryFilter(qb, now, inFlightFloor) {
  qb.where(function origDelivered() {
    this.whereIn('em.status', DELIVERED_EMAIL_STATUSES)
      .whereRaw('COALESCE(em.sent_at, em.delivered_at) <= ?', [now]);
  }).orWhere(function recDelivered() {
    this.whereIn('rec.status', DELIVERED_EMAIL_STATUSES)
      .whereRaw('COALESCE(rec.sent_at, rec.delivered_at) <= ?', [now]);
  }).orWhere(function origInFlight() {
    this.where('em.status', 'queued').whereRaw('COALESCE(em.queued_at, em.created_at) BETWEEN ? AND ?', [inFlightFloor, now]);
  }).orWhere(function recInFlight() {
    this.where('rec.status', 'queued').whereRaw('COALESCE(rec.queued_at, rec.created_at) BETWEEN ? AND ?', [inFlightFloor, now]);
  });
}

// Delivered or active in-flight estimate-accepted confirmation emails (including bounce_recovery:<id> resends)
// for root/one-time visits whose current slot still matches the quoted appointment_line. Scoped strictly to
// told-visits (auto-dispatch and day-replan only) so reminders and no-show-detector are unaffected.
async function loadSignupEmailToldRows(conn, ids, now = new Date()) {
  const wanted = [...new Set((ids || []).filter((v) => v != null).map(String))];
  if (!wanted.length) return [];
  const { placementSql } = require('./eligibility');
  const nowDate = now instanceof Date ? now : new Date(now);
  const inFlightFloor = new Date(nowDate.getTime() - QUEUED_IN_FLIGHT_MS);
  const rows = await conn('scheduled_services as sv')
    .join('email_messages as em', function joinSignupEmail() {
      this.on(conn.raw("split_part(em.idempotency_key, ':', 2) = sv.source_estimate_id::text"));
    })
    .leftJoin('email_messages as rec', function joinRecoveryEmail() {
      this.on(conn.raw("rec.idempotency_key = 'bounce_recovery:' || em.id::text"));
    })
    .whereIn('sv.id', wanted)
    .whereNull('sv.recurring_parent_id')
    .whereNotNull('sv.source_estimate_id')
    .whereIn('em.template_key', SIGNUP_CONFIRMATION_TEMPLATE_KEYS)
    .where(function filterDeliveredOrInFlight() { applySignupDeliveryFilter(this, nowDate, inFlightFloor); })
    .whereRaw("NULLIF(BTRIM(COALESCE(em.payload_snapshot->>'appointment_line', '')), '') IS NOT NULL")
    .whereRaw(`(sv.date_exception_at IS NULL OR sv.date_exception_at <= ${EFFECTIVE_SIGNUP_SENT_SQL})`)
    .whereRaw(`NOT EXISTS (
      SELECT 1 FROM reschedule_log rl
      WHERE rl.scheduled_service_id = sv.id AND rl.new_date IS NOT NULL
        AND rl.created_at > ${EFFECTIVE_SIGNUP_SENT_SQL} AND ${placementSql('rl.')}
    )`)
    .select(
      'sv.id as visit_id', 'sv.scheduled_date', 'sv.window_start',
      'em.status', 'em.sent_at', 'em.delivered_at', 'em.queued_at', 'em.created_at',
      'rec.status as recovery_status', 'rec.sent_at as recovery_sent_at', 'rec.delivered_at as recovery_delivered_at',
      'rec.queued_at as recovery_queued_at', 'rec.created_at as recovery_created_at',
      conn.raw("em.payload_snapshot->>'appointment_line' as appointment_line"),
    );
  return (rows || []).filter((r) => (
    r.appointment_line == null
      ? true
      : signupEmailMatchesVisitSlot(r.appointment_line, r.scheduled_date, r.window_start)
  ));
}

function latestSignupSentAtByVisit(rows, now = new Date()) {
  const byVisit = new Map();
  for (const r of rows || []) {
    if (r?.visit_id == null) continue;
    const key = String(r.visit_id);
    const ms = resolveSignupEmailEffectiveMs(r, now, { includeInFlight: true });
    if (!Number.isFinite(ms)) continue;
    const prev = byVisit.get(key);
    if (prev == null || ms > prev) byVisit.set(key, ms);
  }
  return byVisit;
}

function signupEmailToldForStop(id, membersOut, latestByVisitOut, signupByVisit) {
  const memberIds = (membersOut.get(id) || []).map((m) => String(m.id));
  const checkIds = memberIds.length ? memberIds : [String(id)];
  return checkIds.some((mid) => {
    const sentMs = signupByVisit.get(mid);
    if (sentMs == null) return false;
    const ownLatest = latestByVisitOut.get(mid);
    if (!ownLatest || ownLatest.withdrawn !== true || !ownLatest.communicated_at) return true;
    const at = new Date(ownLatest.communicated_at).getTime();
    return !Number.isFinite(at) || at <= sentMs;
  });
}

/** Set of requested ids whose root/one-time visit received a delivered (or active in-flight) estimate-accepted
 *  confirmation email quoting an appointment_line that has not since been superseded by a move. Throws on DB failure (fail closed). */
async function loadSignupEmailToldVisitIds(conn, ids, now = new Date()) {
  if (!ids || ids.length === 0) return new Set();
  const signupByVisit = latestSignupSentAtByVisit(await loadSignupEmailToldRows(conn, ids, now), now);
  return new Set(ids.filter((id) => signupByVisit.has(String(id))));
}

/** Set of the given ids whose communicated window (the visit's own latest promise, or its stop's) locks the visit
 *  against automatic moves on its current date (`sameDateOnly: true` by default so stale reminders from missed or
 *  rebooked dates do not freeze the new date). Delivered 72-hour day-only reminders (`tier === 'reminder72h'`) lock
 *  the date even when `anyPromise` is false, while pre-72h day-only confirmations stay movable (W20). Delivered or
 *  in-flight estimate-accepted confirmation emails with an appointment_line also lock unmoved root/one-time visits
 *  (owner 2026-12-15). With `anyPromise` (GATE_DAY_ONLY_PROMISE) ANY resolved promise counts. A withdrawn promise never counts. */
async function loadToldVisitIds(conn, ids, now = new Date(), { anyPromise = false, sameDateOnly = true } = {}) {
  if (!ids || ids.length === 0) return new Set();
  return readSnapshot(conn, async (snap) => {
    const candidatesOut = new Map();
    const membersOut = new Map();
    const latestByVisitOut = new Map();
    await resolvePromises(snap, ids, now, { sameDateOnly, candidatesOut, membersOut, latestByVisitOut });
    const allMemberIds = [...new Set([
      ...ids.map(String),
      ...[...membersOut.values()].flatMap((list) => list.map((m) => String(m.id))),
    ])];
    const signupByVisit = latestSignupSentAtByVisit(await loadSignupEmailToldRows(snap, allMemberIds, now), now);
    return new Set(ids.filter((id) => (
      (candidatesOut.get(id) || []).some((promise) => (
        !!promise && promise.withdrawn !== true
        && (anyPromise || promise.start_at != null || (promise.tier === 'reminder72h' && promise.level === 'day'))
      ))
      || signupEmailToldForStop(id, membersOut, latestByVisitOut, signupByVisit)
    )));
  });
}

/** The level of ONE resolved promise (resolvePromises): 'none' = no promise at all. 'day' = a day-only promise (explicit
 *  metadata.promise_level 'day' marker, no slot). 'hour' = anything else: a known slot, OR an unknown window without the day
 *  marker (a legacy move notice, "at a time we'll confirm", a call with no time). Unknown counts as 'hour' on purpose: it
 *  fails closed, since we cannot prove the customer was not told an hour. THE one rule: loadPromiseLevels and the office's
 *  told badge (time-promise.loadOfficeToldFields) both use it. */
function promiseLevelOf(promise) {
  if (!promise) return 'none';
  if (promise.start_at == null && promise.level === 'day') return 'day';
  return 'hour';
}

/** Map<id, { level, start }>: what the customer was told about each visit (same stop-wide resolution as
 *  loadToldVisitIds; the level rule is promiseLevelOf) and, for an 'hour' level with a known slot, that slot's start
 *  (`start`, a Date; null otherwise, and for a withdrawn promise). ONE promise read gives both facts, so they always
 *  agree (the day re-plan's 2-hour told shift, owner 2026-11-24). Throws when a read fails; every caller must fail closed.
 *
 *  An hour told for ANOTHER date is not an hour for this visit (owner 2026-11-24, "fix"): a standing promise whose known
 *  slot is on another ET date than the requested visit's date is dropped after supersession (resolvePromises
 *  sameDateOnly), so a visit whose latest hour was for another date reads 'none', and in a grouped stop a sibling's
 *  current hour still stands. Seen live after a no-show: the 24-hour text said Nov 14 9-11, the office moved the visit to
 *  Nov 23 with no text, and the 3-day text still quoted an hour. An unknown visit date or slot date keeps the event (fail
 *  closed); so does an unknown window. resolvePromises, the night freeze and the office's told badge are unchanged.
 *
 *  `sameDateOnly: false` keeps the raw rule (an hour for ANY date counts). Delayed day-only sends use it
 *  (appointment-reminders delayedSendIsStale): every stored body, bounce and queued replay was written for its own date,
 *  and the raw rule suppresses it after a move, as before this change. Owner 11-24 *narrow*: the known gap is that a
 *  bounced or queued day-only resend for the new date can be skipped; the 24-hour text with the window still goes. */
async function loadPromiseFacts(conn, ids, now = new Date(), { sameDateOnly = true } = {}) {
  const facts = new Map();
  if (!ids || ids.length === 0) return facts;
  const expectedRead = typeof sameDateOnly === 'string' || sameDateOnly instanceof Map;
  const membersOut = expectedRead ? new Map() : null;
  const firstOut = sameDateOnly ? new Map() : null;
  const promises = await resolvePromises(conn, ids, now, membersOut ? { sameDateOnly, membersOut, firstOut } : { sameDateOnly, firstOut });
  for (const id of ids) {
    const promise = promises.get(id);
    const level = promiseLevelOf(promise);
    let start = null;
    if (level === 'hour' && promise.withdrawn !== true && promise.start_at != null) {
      const at = promise.start_at instanceof Date ? promise.start_at : new Date(promise.start_at);
      if (!Number.isNaN(at.getTime())) start = at;
    }
    // A visit seen off its expected date (date_mismatch) is unverified: callers keep the hour and mark the read failed.
    const fact = promise?.date_mismatch === true ? { level, start, mismatch: true } : { level, start };
    // `firstStart`: the earliest hour told for this date in the current run (earliestToldOnDate), never later than
    // `start`. Only with a known `start`; the day re-plan's cap (owner 2026-11-25 *cap 2*).
    if (start && firstOut) {
      const first = firstOut.get(id);
      fact.firstStart = first && first < start ? first : start;
    }
    if (membersOut) fact.members = membersOut.get(id) || [];
    facts.set(id, fact);
  }
  return facts;
}

/** Map<id, 'none' | 'day' | 'hour'>: what the customer was told about each visit (loadPromiseFacts' level). Throws when
 *  a read fails; every caller must fail closed. */
async function loadPromiseLevels(conn, ids, now = new Date(), { sameDateOnly = true } = {}) {
  const facts = await loadPromiseFacts(conn, ids, now, { sameDateOnly });
  return new Map([...facts].map(([id, fact]) => [id, fact.level]));
}

// Shared W20 night-run policy (owner 2026-11-26): day-only confirmations are NOT frozen
// before the 72h reminder; only explicit time-window promises freeze the slot.
const NIGHT_FREEZE_ANY_PROMISE = false;

module.exports = {
  NIGHT_FREEZE_ANY_PROMISE,
  SIGNUP_CONFIRMATION_TEMPLATE_KEYS,
  DELIVERED_EMAIL_STATUSES,
  QUEUED_IN_FLIGHT_MS,
  resolveSignupEmailEffectiveMs,
  signupEmailMatchesVisitSlot,
  earliestToldOnDate, onVisitDate, loadToldVisitIds, loadSignupEmailToldVisitIds, loadSignupEmailToldRows, loadPromiseLevels, loadPromiseFacts, resolvePromises, promiseLevelOf, readSnapshot };
