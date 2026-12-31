/**
 * Auto-dispatch eligibility.
 *
 * `isEligibleForAutoDispatch` is a PURE, synchronous gate over a joined
 * scheduled_services row — recurring-only, valid status, outside the lock
 * window, active customer, not locked/excluded, has usable geo. The one check
 * that needs the DB (is the recurring plan paused/lapsed?) is a separate async
 * helper so the cheap sync gate can reject most rows without a query.
 *
 * Maps to existing Waves concepts:
 *   recurring   = scheduled_services.is_recurring OR recurring_parent_id set
 *   valid status= pending | confirmed | rescheduled (== rebooker RESCHEDULABLE)
 *   customer    = customers.active
 */
const { resolveGeo } = require('./geo');
const { toDateStr } = require('./dates');
const { daysBetween, tierRadiusForDaysOut, TIER2_MIN_DAYS_OUT } = require('./route-tiers');

// Only live, staff-owned visits. 'rescheduled' is deliberately excluded: the
// customer route sets that status as a pending reschedule REQUEST with a stale
// date/window that staff must action through SmartRebooker — auto-moving it
// would silently confirm the stale slot and override the request.
const VALID_STATUSES = new Set(['pending', 'confirmed']);
// Terminal/live/request statuses → a specific skip reason for the audit trail.
const STATUS_REASON = {
  completed: 'COMPLETED',
  cancelled: 'CANCELLED',
  skipped: 'SKIPPED',
  en_route: 'INVALID_STATUS',
  on_site: 'INVALID_STATUS',
  rescheduled: 'RESCHEDULE_REQUEST_PENDING',
};

function deny(reason_code, reason_description) {
  return { eligible: false, reason_code, reason_description };
}

// The date/day-move lock decision for one visit — pulled out of
// isEligibleForAutoDispatch (already over the repo's complexity budget;
// AGENTS.md forbids raising it further) so GATE_AUTO_DISPATCH_FLEX_TIER's
// own branch lives in a dedicated, budgeted function instead of adding to
// that one. Returns a deny() result, or null when the date itself imposes no
// lock here:
//   - an unplaced recurring due-date visit (no customer-promised time yet);
//   - GATE_AUTO_DISPATCH_FLEX_TIER on — the Flexible tier's OWN lock is the
//     25h reminder freeze (the 24-hour reminder is the lock, owner 2026-11-03), decided later in index.js from the live
//     reminder row (flex-tier.js), never from days-out;
//   - GATE_ROUTE_TIERS on and the visit clears its days-out tier radius.
function resolveDateLockDenial(service, ctx, dateStr) {
  if (service.recurring_dispatch_due_date && !service.window_start) return null;
  if (ctx.flexTier && ctx.flexTier.enabled === true) return null;
  if (ctx.routeTiers && ctx.routeTiers.enabled === true) {
    // ROUTE-TIERS (GATE_ROUTE_TIERS on): the flat lock is replaced by the tier
    // ladder — day-moves need a non-zero tier radius (>= 7 days out). Tier 3 /
    // frozen visits belong to the intra-day reorder pass (route-reorder.js) or
    // to nobody. Anything unparseable fails closed into the lock.
    const daysOut = daysBetween(ctx.routeTiers.today || ctx.today, dateStr);
    if (daysOut == null || tierRadiusForDaysOut(daysOut) === 0) {
      return deny('TIER_LOCKED', `Inside route-tier day-move lock (under ${TIER2_MIN_DAYS_OUT} days out)`);
    }
    return null;
  }
  if (ctx.lockBoundary && dateStr <= ctx.lockBoundary) {
    // Legacy flat lock (gate off): inclusive — anything on or before today+N days is locked.
    return deny('INSIDE_LOCK_WINDOW', `Within ${ctx.lockWindowDays ?? 14}-day lock window (on/before ${ctx.lockBoundary})`);
  }
  return null;
}

// A visit a person took out of auto-dispatch, whatever its date or pin: staff
// locked or excluded it. The ONE rule for the eligibility check and for the
// missing-pin notice, which is moot for such a visit (Codex #6208 r21, r24 P2).
// Returns the denial, or null. A customer confirmation no longer holds a visit
// (owner 2026-11-22: "i dont think it matters if staff pick it or tom confirmed
// it", and again that evening, "this is all too limiting"; this replaces the
// 2026-10-09 confirmed hold). The reminders carry the final day and hour.
const { MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES } = require('../pricing-engine/service-duration');

function isMultiHourDedicatedBlock(service) {
  if (!service) return false;
  if (Number(service.estimated_duration_minutes) > MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES) return true;
  const { startMin, endMin } = require('../scheduling/window-rules').rowBlockMinutes(service);
  return startMin != null && endMin != null && (endMin - startMin) > MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES;
}

function heldOutOfAutoDispatch(service) {
  if (service.auto_dispatch_locked === true) return deny('MANUALLY_LOCKED', 'Locked from auto-dispatch by staff');
  if (service.auto_dispatch_excluded === true) return deny('AUTO_DISPATCH_EXCLUDED', 'Excluded from auto-dispatch');
  if (isMultiHourDedicatedBlock(service)) {
    return deny('MULTI_HOUR_BLOCK', 'Dedicated multi-hour block (>2h) stays locked from auto-dispatch');
  }
  return null;
}

function isRecurringFirstVisit(service) {
  return Boolean(service && service.is_recurring === true && service.recurring_parent_id == null);
}

// Series-position rule (owner 2026-12-15, partially superseding 2026-11-26):
//   - A plan's FIRST visit (is_recurring=true, recurring_parent_id=null) is
//     fixed and cannot be auto-dispatched: the customer accepted and was told
//     that initial slot on signup. Standing conflict alerts still fire for it.
//   - A booster-month row (is_recurring=false WITH a recurring_parent_id) is
//     not part of the series cadence and stays out.
//   - Recurring child visits (Visit 2+) and un-told one-time visits remain
//     eligible subject to the told lock, 25h freeze, and proofreader.
function seriesPositionDenial(service) {
  if (service.is_recurring !== true && service.recurring_parent_id != null) {
    return deny('NON_RECURRING', 'Booster-month visit (not part of the series cadence)');
  }
  if (isRecurringFirstVisit(service)) {
    return deny('RECURRING_FIRST_VISIT', 'First visit of a recurring plan is fixed and cannot be auto-dispatched');
  }
  return null;
}

function isEligibleForAutoDispatch(service, ctx = {}) {
  if (!service) return deny('NOT_FOUND', 'Service row missing');

  const positionDenial = seriesPositionDenial(service);
  if (positionDenial) return positionDenial;

  const status = String(service.status || '');
  if (!VALID_STATUSES.has(status)) {
    return deny(STATUS_REASON[status] || 'INVALID_STATUS', `Status '${status}' is not auto-dispatchable`);
  }

  const held = heldOutOfAutoDispatch(service);
  if (held) return held;

  const dateStr = toDateStr(service.scheduled_date) || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return deny('INVALID_DATE', 'Missing/invalid scheduled_date');
  const dateLockDenial = resolveDateLockDenial(service, ctx, dateStr);
  if (dateLockDenial) return dateLockDenial;

  // customer_active comes from the LEFT JOIN; null (no customer row) is not a
  // positive churn signal, so only an explicit false skips.
  if (service.customer_active === false) return deny('CUSTOMER_INACTIVE', 'Customer is inactive');

  if (!resolveGeo(service)) return deny('MISSING_GEO', 'No usable latitude/longitude for service or customer');

  return { eligible: true, reason_code: null, reason_description: null };
}

/**
 * Is the recurring plan behind this service still active?
 *
 * Signal: an unresolved plan_lapsed alert on this series (joinable
 * on recurring_parent_id and the current customer_id). We deliberately do NOT veto on
 * customer_subscriptions: active recurring plans in this app are driven by the
 * scheduled_services rows themselves (the future recurring row loadEligible-
 * Services already found), while customer_subscriptions is a legacy/Square
 * table that can hold stale paused/cancelled rows for an otherwise-active
 * customer — vetoing on it would silently exclude valid recurring visits.
 *
 * A plan_ending row is a refill reminder, not a pause/lapse instruction.
 * This caller already has a live future recurring visit; an old ending alert
 * must not veto that visit after a refill or annual-prepay conversion, even
 * when the renewal banner no longer displays the stale reminder.
 *
 * Best-effort: a missing table or query error is treated as "active" (fail
 * open — don't block optimization on a bookkeeping gap), never as inactive.
 */
async function isRecurringPlanActive(service, db) {
  const parentId = service.recurring_parent_id || service.id;

  try {
    const alert = await db('recurring_plan_alerts')
      .where('recurring_parent_id', parentId)
      .where('customer_id', service.customer_id)
      .where('alert_type', 'plan_lapsed')
      .whereNull('resolved_at')
      .first('id', 'alert_type');
    if (alert) {
      return { active: false, reason_code: 'RECURRING_PLAN_INACTIVE', reason_description: `Unresolved ${alert.alert_type} alert on series` };
    }
  } catch (_) { /* table optional — fail open */ }

  return { active: true, reason_code: null, reason_description: null };
}

// The same signal for MANY visits in one read: the `customer:series` keys
// that carry an unresolved plan_lapsed alert (planKey of each). A scan over a
// long horizon must not make one round trip per series (Codex #6208 r21 P2).
// Fails open like the single check: an unreadable table lapses nothing.
function planKey(service) {
  return `${service.customer_id}:${service.recurring_parent_id || service.id}`;
}

async function lapsedPlanKeys(services, db, { strict = false } = {}) {
  const parentIds = [...new Set(services.map((s) => s.recurring_parent_id || s.id).filter(Boolean))];
  if (!parentIds.length) return new Set();
  try {
    const alerts = await db('recurring_plan_alerts')
      .whereIn('recurring_parent_id', parentIds)
      .where('alert_type', 'plan_lapsed')
      .whereNull('resolved_at')
      .select('recurring_parent_id', 'customer_id');
    return new Set(alerts.map((a) => `${a.customer_id}:${a.recurring_parent_id}`));
  } catch (err) {
    if (strict) throw err;
    return new Set();
  }
}

/**
 * Does the CUSTOMER hold this visit's current slot, or did staff lock it? (owner 2026-11-22, the fixed-visit rule:
 * "if they have a preferred time.day in the app, mowing days for lawn, or if they speficallyb requested a time, via
 * text, email, call, or if we clciked keep auto dispatch off this visit"; and that evening, of the staff-placed and
 * confirmed holds, "this is all too limiting".) Both night jobs ask this one rule: the 4:10 AM run before it moves a
 * visit's day or hour, and the 4:40 AM re-plan (day-replan) before it changes an hour. A visit is held when:
 *   - staff locked or excluded it ("Keep auto-dispatch off this visit"): MANUALLY_LOCKED;
 *   - the customer asked for this time (customer_asked_time, the office's box or a customer surface), while that intent
 *     still holds for the current slot (time-promise.currentIntent, THE one read rule): CUSTOMER_ASKED_TIME;
 *   - a Waves Assessment (assessment-booking.js isAssessmentBooking): WAVES_ASSESSMENT_FIXED (owner 2026-11-26).
 *   - it shares its clock hour with ANOTHER customer's visit and a person made that pair (sharesOfficeMadeHour): OFFICE_SHARED_HOUR
 *     (owner 2026-12-24: "if two visits are on the same hr, that was recently placed by admin, to leave it alone"). For
 *     as long as both sit there, however far apart, and whether or not GATE_SHARED_ARRIVAL_WINDOWS is on.
 *   A customer's own reschedule no longer holds a visit (owner 2026-11-26: "even reservices or reschedules by customers
 *   can be moved, if they are before the 72 hr reminders are sent"; it replaced the CUSTOMER_PICKED hold). Only the
 *   asked box and the staff lock hold; the told lock and the 25-hour freeze still stop every night move.
 * A staff placement and a customer confirmation alone do not hold it any more (they replace the 10-06 person-placed hold
 * and the 10-09 confirmed hold). An office "day only" intent (customer_asked_time false, recorded with the newest move) is
 * a staff placement. Preferred days and times (candidate-slots), mowing days, an hour told in writing (the told lock) and
 * the AI move check (texts, emails, calls, notes) are separate rules and unchanged. The series texts no longer promise
 * "won't change unless we talk with you first" (20261006220000_sms_template_tighten); every text now promises a reminder
 * before each visit, and the reminders carry the final day and hour.
 *
 * Evidence, newest wins: the newest reschedule_log PLACEMENT row (new_date set and the date or START changed; audit-only
 * rows such as a no-show record never shadow a move, an end-only edit (a longer visit) never shadows the placement before
 * it, and every row one move writes shares its transaction's created_at), and the visit's own date-exception stamp
 * (date_exception + _at + _source), which direct date edits write without a log row. A customer placement holds only
 * while the visit keeps its date and start: the edit screen changes a slot without a log row, and that change is the
 * office's placement, not the customer's. A technician-only reassignment chose no slot and is ignored. A windowless recurring due visit is never held: it has
 * no promised time yet, and the run exists to place it.
 *
 * opts.refresh re-reads the row's own lock, stamp and intent columns FOR SHARE until the caller's transaction ends (the
 * apply-time guards hold a pre-transaction snapshot): a lock, an intent or a customer pick that lands after the mover's
 * pre-read is either seen here or waits for the move to commit (Codex #6055 r5, r7; #6207 r3 P2).
 *
 * Fails CLOSED and DEGRADED: a read error holds the visit for this run and marks the result degraded so the run does not
 * report as healthy. The function keeps its old name for its callers.
 */
const CUSTOMER_INITIATORS = new Set(['customer', 'customer_self_serve', 'customer_portal', 'customer_sms', 'sms_offer_ai', 'ai_call_pipeline']);
// A row records a chosen slot only when the date or the window changed.
const SLOT_CHANGED_SQL = '(original_date IS DISTINCT FROM new_date OR original_window IS DISTINCT FROM new_window)';
// A row PLACES the visit when the date or the START changed (placesVisit below, in SQL; the log's windows are 'HH:MM-HH:MM',
// 'HH:MM:SS-HH:MM:SS' or NULL). An end-only edit (a longer visit) does not. A NULL new_window is a move that kept the
// visit's window (the rebooker keeps window_start when a caller passes none: a date-only move, a technician-only
// reassignment), so on the same date it changed nothing.
const placementSql = (t = '') => `(${t}original_date IS DISTINCT FROM ${t}new_date OR (NULLIF(${t}new_window, '') IS NOT NULL`
  + ` AND left(split_part(COALESCE(${t}original_window, ''), '-', 1), 5) IS DISTINCT FROM left(split_part(${t}new_window, '-', 1), 5)))`;
const PLACEMENT_SQL = placementSql();
const PLACEMENT_COLUMNS = ['auto_dispatch_locked', 'auto_dispatch_excluded', 'date_exception', 'date_exception_source',
  'date_exception_at', 'customer_asked_time', 'customer_asked_time_at', 'window_start', 'service_type', 'service_id',
  'customer_id', 'technician_id'];
const LOG_COLUMNS = ['created_at', 'new_date', 'initiated_by', 'reason_code', 'original_date', 'original_window', 'new_window'];
// Staff moves made FOR the customer's request hold like the customer's own: the reviewed AI-call reschedule
// (call-reschedule-apply.js) and the legacy 'customer_call_request', both logged as 'admin'. The series writer adds
// '_series' to the reason (rebooker.js). Not the reschedule dialog's 'customer_request': that is its default reason
// (SchedulePage.jsx), so it proves nothing; the office ticks "Customer asked for this time" instead.
const CUSTOMER_REQUEST_REASONS = new Set(['customer_call_request', 'ai_call_reschedule']);
const customerRequested = (r) => CUSTOMER_REQUEST_REASONS.has(String(r.reason_code || '').replace(/_series$/, ''));

// The history columns, plus after_intent for a visit with a recorded intent (time-promise memberIntentState).
const logSelect = (db, query, withIntent) => (withIntent
  ? query.select(...LOG_COLUMNS,
    db.raw(`reschedule_log.created_at > (SELECT s.customer_asked_time_at FROM scheduled_services s
        WHERE s.id = reschedule_log.scheduled_service_id) AS after_intent`))
  : query.select(...LOG_COLUMNS));

// The HH:MM start of a window value ('09:00-10:00', '09:00:00-10:00:00', a time column), or null for no window.
function startOf(value) {
  if (value == null || value === '') return null;
  const m = /^\s*(\d{1,2}):(\d{2})/.exec(String(value));
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : String(value).trim();
}

// A move PLACES the visit when it changed the date or the start (PLACEMENT_SQL in JS; a NULL new_window kept the window).
const placesVisit = (r) => toDateStr(r.original_date) !== toDateStr(r.new_date)
  || (r.new_window != null && r.new_window !== '' && startOf(r.original_window) !== startOf(r.new_window));

// The newest placement rows (one move's rows share a created_at). When only an end-only edit is newest (2 of 1,163 rows on
// 2026-11-22), the newest placement before it, chosen entirely in SQL: created_at has microsecond precision and a JS Date
// keeps only milliseconds (Codex #6055 r5). The JS filter is the same rule again.
async function newestPlacementRows(db, serviceId, newestRows, withIntent) {
  const placements = newestRows.filter(placesVisit);
  if (placements.length || !newestRows.length) return placements;
  const older = await logSelect(db, db('reschedule_log')
    .where('scheduled_service_id', serviceId)
    .whereNotNull('new_date')
    .whereRaw(PLACEMENT_SQL)
    .whereRaw(`created_at = (SELECT max(r2.created_at) FROM reschedule_log r2
        WHERE r2.scheduled_service_id = reschedule_log.scheduled_service_id
          AND r2.new_date IS NOT NULL AND ${placementSql('r2.')})`), withIntent);
  return older.filter(placesVisit);
}

// The placement still owns the visit's slot: same date and same start. A row with no new window is a date-only move: the
// rebooker keeps the visit's start and logs NULL, so the old start or no start both match. A start the read did not
// return matches (fail closed).
function ownsSlot(r, dateStr, start) {
  if (toDateStr(r.new_date) !== dateStr) return false;
  if (r.new_window === undefined) return true;
  if (r.new_window == null || r.new_window === '') return start === null || start === startOf(r.original_window);
  return startOf(r.new_window) === start;
}

// The row as the rule reads it: the caller's copy, or a fresh read of the placement columns (always on refresh, and when
// the caller's select left the intent or stamp columns out, so a missing column can never read as "not asked").
async function placementRow(service, db, refresh) {
  if (!refresh && service.customer_asked_time !== undefined && service.date_exception_source !== undefined
    && service.window_start !== undefined && service.service_type !== undefined && service.service_id !== undefined
    && service.customer_id !== undefined && service.technician_id !== undefined) return service;
  const query = db('scheduled_services').where({ id: service.id });
  const fresh = await (refresh ? query.forShare() : query).first(...PLACEMENT_COLUMNS);
  return fresh ? { ...service, ...fresh } : service;
}

function customerExceptionAt(service) {
  if (service.date_exception !== true || !service.date_exception_at) return null;
  if (!CUSTOMER_INITIATORS.has(String(service.date_exception_source || ''))) return null;
  const at = new Date(service.date_exception_at);
  return Number.isNaN(at.getTime()) ? null : at;
}

// The automatic movers. Every other initiator (office, customer, system, one added later) counts as a person.
const NIGHT_PLACERS = new Set(['auto_dispatch', 'day_replan', 'booking_make_room']);

// A person saved the visit in this slot after the night tool placed it (another technician, a longer visit): the slot is
// the office's now. A move that keeps the date and start still writes a reschedule_log row; the dispatch board's
// technician picker writes an audit_log row.
async function wasSavedByPerson(db, service, placement) {
  const saved = await db('reschedule_log')
    .where({ scheduled_service_id: service.id })
    .where('created_at', '>', placement.created_at)
    .whereNotNull('new_date')
    .whereNotIn('initiated_by', [...NIGHT_PLACERS])
    .first('id');
  if (saved) return true;
  const manual = await db('audit_log')
    .where({ resource_type: 'scheduled_service', resource_id: String(service.id), action: 'dispatch.technician_assigned' })
    .where('created_at', '>', placement.created_at)
    .first('id');
  if (manual) return true;
  if (String(placement.initiated_by) !== 'auto_dispatch' || !service.technician_id) return false;
  const audit = await db('auto_dispatch_audit_logs')
    .where({ scheduled_service_id: service.id, action: 'changed' })
    .orderBy('created_at', 'desc')
    .first('new_technician_id');
  return Boolean(audit?.new_technician_id) && String(audit.new_technician_id) !== String(service.technician_id);
}

// A night tool put the visit in the slot it holds now. No history = booked there, by a person.
async function isNightPlaced(db, service) {
  const owners = await newestPlacementRows(db, service.id, await loadNewestSlotRows(db, service.id), false);
  const [dateStr, start] = [toDateStr(service.scheduled_date), startOf(service.window_start)];
  if (!owners.length || !owners.every((r) => NIGHT_PLACERS.has(String(r.initiated_by)) && ownsSlot(r, dateStr, start))) return false;
  return !(await wasSavedByPerson(db, service, owners[0]));
}

// The other live visits that start in the same clock hour of the same date on the same technician (isOtherStop, the
// night tool's own overlap rule). An unclaimed estimate hold has no customer and is no visit.
async function sameHourVisits(db, service, excludeIds) {
  const hour = Number((startOf(service.window_start) || '').split(':')[0]);
  const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
  const rows = await require('../visit-hold').excludeHeld(db('scheduled_services')
    .where('scheduled_date', toDateStr(service.scheduled_date))
    .whereNotIn('id', [service.id, ...excludeIds].map(String))
    .whereNotNull('customer_id')
    .whereNotIn('status', [...NOT_A_ROUTE_STOP_STATUSES, 'completed'])
    .whereRaw('EXTRACT(HOUR FROM window_start) = ?', [hour]), 'scheduled_services')
    .select('id', 'customer_id', 'scheduled_date', 'window_start', 'technician_id');
  const { isOtherStop } = require('./current-conflict');
  return rows.filter((r) => isOtherStop(r, service));
}

/**
 * Does the visit share its hour with another customer's visit because a PERSON put one of them there? True unless night
 * tools placed every visit in the hour. `excludeIds`: visits moving in the same transaction (a two-way swap). `ownHomes`:
 * one customer's homes in one hour count as a pair too (the far-apart check). Throws on a failed read.
 */
async function sharesOfficeMadeHour(db, service, { excludeIds = [], ownHomes = false } = {}) {
  if (!service.window_start || service.customer_id == null) return false;
  const others = await sameHourVisits(db, service, excludeIds);
  if (!others.some((o) => ownHomes || String(o.customer_id) !== String(service.customer_id))) return false;
  for (const visit of [service, ...others]) {
    if (!(await isNightPlaced(db, visit))) return true;
  }
  return false;
}

const asked = (service) => service.customer_asked_time === true || service.customer_asked_time === false;

async function isPersonPlacedVisit(input, db, opts = {}) {
  const dateStr = toDateStr(input.scheduled_date);
  if (!input.id || !dateStr) return { placed: false };
  if (input.recurring_dispatch_due_date && !input.window_start) return { placed: false };
  try {
    const service = await placementRow(input, db, opts.refresh === true);
    if (service.auto_dispatch_locked === true || service.auto_dispatch_excluded === true) {
      return { placed: true, reason_code: 'MANUALLY_LOCKED', reason_description: 'Locked from auto-dispatch by staff' };
    }
    // A Waves Assessment never moves (owner 2026-11-26: "lock waves assessments, but clear the rest"). The canonical
    // identity read (name, else the catalog row), on the caller's connection: the apply-time refresh reads it on `trx`.
    if (await require('../assessment-booking').isAssessmentBooking(service, db)) {
      return { placed: true, reason_code: 'WAVES_ASSESSMENT_FIXED', reason_description: 'A Waves Assessment keeps its booked time' };
    }
    const withIntent = asked(service);
    const newestRows = await loadNewestSlotRows(db, service.id, { withIntent });
    // The newest change of date or start: an end-only edit makes neither an asked time nor a date edit stale (the same
    // rule as time-promise memberIntentState).
    const owners = await newestPlacementRows(db, service.id, newestRows, withIntent);
    // Lazy: time-promise requires this module lazily too.
    const intent = withIntent ? require('../time-promise').currentIntent(service, owners[0] || null) : null;
    if (intent === true) return { placed: true, reason_code: 'CUSTOMER_ASKED_TIME', reason_description: 'The customer asked for this time' };
    if (await sharesOfficeMadeHour(db, { ...service, scheduled_date: dateStr }, opts)) {
      return { placed: true, reason_code: 'OFFICE_SHARED_HOUR', reason_description: 'The office put two visits in this hour' };
    }
    return { placed: false };
  } catch (err) {
    return { placed: true, degraded: true, reason_code: 'PERSON_PLACED_UNKNOWN', reason_description: `Could not read the move history: ${err.message}` };
  }
}

/**
 * Did the CUSTOMER pick this visit's current slot? (GATE_DAY_ONLY_PROMISE, services/time-promise.js dayOnlyEligibility.)
 * The same evidence as isPersonPlacedVisit, but only customer sources count: the newest slot-changing reschedule_log row
 * was made by a CUSTOMER_INITIATORS source, or the visit carries a customer date exception newer than that row. A
 * system or office placement is not a customer pick, so the customer keeps the day-only promise for it.
 * A read error answers picked (fail closed): the customer keeps today's window copy.
 */
async function isCustomerPickedVisit(input, db, loadedRows = null) {
  if (!input || !input.id) return { picked: false };
  try {
    // loadedRows: the newest PLACEMENT rows (time-promise memberIntentState), so an end-only edit never hides a pick.
    const owners = loadedRows || await newestPlacementRows(db, input.id, await loadNewestSlotRows(db, input.id), false);
    const placedAt = owners.length ? new Date(owners[0].created_at) : null;
    const exceptionAt = customerExceptionAt(input);
    if (exceptionAt && (!placedAt || exceptionAt > placedAt)) return { picked: true };
    const dateStr = toDateStr(input.scheduled_date);
    // A caller row without its start is judged on the date alone (fail closed: a pick on the date counts).
    const start = input.window_start === undefined ? undefined : startOf(input.window_start);
    const current = (r) => !dateStr || (start === undefined ? toDateStr(r.new_date) === dateStr : ownsSlot(r, dateStr, start));
    const byCustomer = (r) => CUSTOMER_INITIATORS.has(r.initiated_by) || customerRequested(r);
    return { picked: owners.some((r) => byCustomer(r) && current(r)) };
  } catch (err) {
    return { picked: true, degraded: true, reason_description: `Could not read the move history: ${err.message}` };
  }
}

/**
 * The visit's NEWEST slot-changing reschedule_log rows (every row of the newest move, which share its transaction's
 * created_at), chosen entirely in SQL: created_at has microsecond precision and a JS Date keeps only milliseconds, so the
 * timestamp never round-trips through JS as a key. Each row also carries `after_intent`: whether it is NEWER than the visit's
 * customer_asked_time_at (compared in SQL, so the microseconds and the tz-less created_at both compare exactly; NULL when the
 * intent has no time), which is how time-promise.js currentIntent decides whether a recorded intent is stale. The ONE move
 * history read for isCustomerPickedVisit and for the intent. Throws on a failed read.
 */
async function loadNewestSlotRows(db, serviceId, { withIntent = false } = {}) {
  const query = db('reschedule_log')
    .where('scheduled_service_id', serviceId)
    .whereNotNull('new_date')
    .whereRaw(SLOT_CHANGED_SQL)
    .whereRaw(`created_at = (SELECT max(r2.created_at) FROM reschedule_log r2
        WHERE r2.scheduled_service_id = reschedule_log.scheduled_service_id
          AND r2.new_date IS NOT NULL
          AND (r2.original_date IS DISTINCT FROM r2.new_date OR r2.original_window IS DISTINCT FROM r2.new_window))`);
  return logSelect(db, query, withIntent);
}

module.exports = {
  isEligibleForAutoDispatch, heldOutOfAutoDispatch, isMultiHourDedicatedBlock, isRecurringFirstVisit, isRecurringPlanActive, lapsedPlanKeys, planKey, isPersonPlacedVisit, sharesOfficeMadeHour, isCustomerPickedVisit, loadNewestSlotRows, newestPlacementRows, PLACEMENT_SQL, placementSql, CUSTOMER_INITIATORS, VALID_STATUSES, SLOT_CHANGED_SQL,
  NIGHT_PLACERS, customerRequested, ownsSlot, startOf,
};
