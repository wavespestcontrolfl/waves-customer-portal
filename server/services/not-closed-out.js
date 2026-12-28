/**
 * "Visit not closed out" — the worklist behind the 6 PM missed-appointment check.
 *
 * That check logs reschedule_log `customer_noshow` for every visit still open at
 * 6 PM. Production (60 days to 2026-10-03): all 74 such rows came from the check;
 * 64% of the visits were later cancelled and 27% later completed. The row means
 * "not closed out", not "we missed it" — only a person knows which. Owner
 * 2026-10-03: give the office a card per flagged visit and record what they
 * decide (missed-visit-worklist rulings).
 *
 * One Action Queue card (dispatch_alerts, type 'visit_not_closed_out') per
 * flagged visit, gated by notClosedOutQueue. What settles a flagged row:
 *   - the visit is rebooked through the rebooker        → 'rebooked'
 *   - the visit is completed                            → 'completed'
 *   - the visit is cancelled / skipped                  → 'dismissed'
 *   - a person says "Not a miss" on the card            → 'not_a_miss'
 *     (its own value: a person's "not a miss" never counts toward the repeated-
 *     miss outreach, while a visit cancelled later is counted as it always was)
 *   - a person presses "Done" on a confirmed miss       → 'handled'
 *     (a no_show visit is terminal: it cannot be moved, so its rebooking is a
 *     new appointment and only a person can say it was dealt with)
 * and separately a person may say "This was a miss" (miss_confirmed_at): the row
 * stays open — it still needs rebooking — but is now a CONFIRMED miss. Only a
 * confirmed, unresolved row may ever reach a customer-facing apology.
 *
 * Every write here is best-effort from its caller's point of view: a failure to
 * stamp a resolution or raise a card must never fail a status change, a move or
 * the nightly check. Callers inside a transaction pass `trx`; this module then
 * runs in a savepoint so a hiccup cannot abort the caller's transaction.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isEnabled } = require('../config/feature-gates');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const ALERT_TYPE = 'visit_not_closed_out';
const ALERT_SOURCE = 'missed_appointment_check';
const RESOLUTIONS = Object.freeze(['rebooked', 'completed', 'dismissed', 'handled', 'not_a_miss', 'held']);
// The status a visit moves TO → how its flagged rows settle. A person marking
// no_show is a confirmed miss that still needs rebooking: not a resolution.
const RESOLUTION_BY_STATUS = Object.freeze({ completed: 'completed', cancelled: 'dismissed', skipped: 'dismissed' });

const queueEnabled = () => isEnabled('notClosedOutQueue');
const dateOnly = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v ? String(v).slice(0, 10) : null));

/**
 * Is the visit — read under its row lock — still the no-show occurrence a flagged
 * row recorded (`date` + `window` = the row's original_date / original_window)?
 * A manual no-show is recorded after its status change committed, so a rebook, a
 * completion or a second no-show can land first; the occurrence key is the slot,
 * not the visit row. A NULL date or window on the row matches (legacy rows).
 */
function isSameNoShowOccurrence(visit, { date = null, window = null } = {}) {
  if (!visit || visit.status !== 'no_show') return false;
  if (date && dateOnly(date) !== dateOnly(visit.scheduled_date)) return false;
  const visitWindow = visit.window_start ? `${visit.window_start}-${visit.window_end}` : null;
  if (window && window !== visitWindow) return false;
  return true;
}

// Did a move change the appointment's slot (date or window)? A technician-only
// move at the same date and window is not a rebooking: the flagged appointment
// stands, so its row and card stay. Times compare as HH:MM.
const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
function slotChanged(before = {}, after = {}) {
  return dateOnly(before.date) !== dateOnly(after.date)
    || hhmm(before.start) !== hhmm(after.start)
    || hhmm(before.end) !== hhmm(after.end);
}

// Run `fn(t)` in its own transaction, or — inside a caller's — in a savepoint,
// so an error here never poisons the caller's transaction.
function isolated(trx, fn) {
  return (trx || db).transaction(fn);
}

/**
 * Raise the card for a freshly logged flagged visit. `confirmed`: a person
 * marked the no-show (dispatch), so it is a confirmed miss from the start.
 * `strict`: the card REPLACES one the caller just closed in the same transaction
 * (a decision). A failure is thrown so that transaction rolls back and the old
 * card stays — never an open flagged row with no card.
 */
async function raiseCard({ logId, service, confirmed = false, trx = null, strict = false } = {}) {
  if (!queueEnabled() || !logId || !service || !service.id) return { raised: false };
  try {
    const { createAlertOnce } = require('./dispatch-alerts');
    const alert = {
      type: ALERT_TYPE,
      severity: 'warn',
      techId: service.technician_id || null,
      jobId: service.id,
      existingPayloadSource: ALERT_SOURCE,
      payload: {
        source: ALERT_SOURCE,
        log_id: String(logId),
        scheduled_date: dateOnly(service.scheduled_date),
        window_start: service.window_start || null,
        window_end: service.window_end || null,
        service_type: service.service_type || null,
        miss_confirmed: confirmed === true,
      },
    };
    // Inside a caller's transaction the insert runs in a savepoint: a database
    // error here must not abort the caller's transaction (the catch below alone
    // would leave it poisoned).
    const { created } = trx
      ? await trx.transaction((sp) => createAlertOnce({ ...alert, trx: sp }))
      : await createAlertOnce(alert);
    return { raised: created === true };
  } catch (err) {
    logger.warn(`[not-closed-out] card not raised for visit ${service.id}: ${err.message}`);
    if (strict) throw err;
    return { raised: false };
  }
}

// Close every open card for a visit (auto: a system side effect, not a person
// acknowledging the card itself).
// dispatch_alerts.resolved_by is a uuid (a staff id); callers also pass labels such
// as the rebooker's initiatedBy ("admin", "customer") — those stay on the log row only.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function closeCards(t, jobId, resolvedBy) {
  const { resolveAlert } = require('./dispatch-alerts');
  const by = UUID_RE.test(String(resolvedBy || '')) ? resolvedBy : null;
  const open = await t('dispatch_alerts').where({ type: ALERT_TYPE, job_id: jobId }).whereNull('resolved_at').select('id');
  for (const { id } of open || []) await resolveAlert({ id, resolvedBy: by, trx: t, auto: true });
}

/**
 * Settle every unresolved flagged row of a visit and close its card.
 * @returns {Promise<{resolved: number}>}
 */
async function resolveForService({ serviceId, resolution, resolvedBy = null, trx = null } = {}) {
  if (!serviceId || !RESOLUTIONS.includes(resolution)) return { resolved: 0 };
  try {
    let resolved = 0;
    await isolated(trx, async (t) => {
      resolved = Number(await t('reschedule_log')
        .where({ scheduled_service_id: serviceId, reason_code: 'customer_noshow' })
        .whereNull('resolved_at')
        .update({ resolved_at: t.fn.now(), resolution, resolved_by: resolvedBy ? String(resolvedBy).slice(0, 80) : null })) || 0;
      await closeCards(t, serviceId, resolvedBy);
    });
    return { resolved };
  } catch (err) {
    logger.warn(`[not-closed-out] resolution '${resolution}' not recorded for visit ${serviceId}: ${err.message}`);
    return { resolved: 0 };
  }
}

/**
 * Settle the flagged rows of every visit a series move moved. One read finds the
 * few (usually zero) moved visits that carry an open flagged row; only those are
 * settled, each as resolveForService does.
 * @returns {Promise<{resolved: number}>}
 */
async function resolveForServices({ serviceIds, resolution, resolvedBy = null, trx = null } = {}) {
  const ids = [...new Set((serviceIds || []).filter(Boolean).map(String))];
  if (!ids.length || !RESOLUTIONS.includes(resolution)) return { resolved: 0 };
  let flagged = [];
  try {
    flagged = await isolated(trx, (t) => t('reschedule_log')
      .whereIn('scheduled_service_id', ids)
      .where({ reason_code: 'customer_noshow' })
      .whereNull('resolved_at')
      .select('scheduled_service_id'));
  } catch (err) {
    logger.warn(`[not-closed-out] flagged rows of a series move not read: ${err.message}`);
    return { resolved: 0 };
  }
  let resolved = 0;
  for (const serviceId of new Set((Array.isArray(flagged) ? flagged : []).map((r) => String(r.scheduled_service_id)))) {
    resolved += (await resolveForService({ serviceId, resolution, resolvedBy, trx })).resolved;
  }
  return { resolved };
}

/** job-status hook: a visit's new status settles its flagged rows (or not). */
async function resolveOnTransition({ jobId, toStatus, resolvedBy = null, trx = null } = {}) {
  const resolution = RESOLUTION_BY_STATUS[String(toStatus || '')];
  if (!jobId || !resolution) return { resolved: 0 };
  return resolveForService({ serviceId: jobId, resolution, resolvedBy, trx });
}

// One flagged row by id, LOCKED: the two person decisions, a completion, a
// cancellation and a rebooker move all settle the same row, so a decision reads it
// under FOR UPDATE and acts on what the lock shows — never on an earlier read.
async function lockLog(t, logId) {
  return t('reschedule_log')
    .where({ id: logId, reason_code: 'customer_noshow' })
    .forUpdate()
    .first('id', 'scheduled_service_id', 'customer_id', 'resolved_at', 'resolution', 'miss_confirmed_at', 'original_date', 'original_window');
}

// Every decision takes the VISIT's row lock before the log row's — the order a
// status change, a move and the nightly check take them (visit lock, then the
// visit's flagged rows). The other order deadlocks against them: a replacement
// card's job_id foreign key needs a share lock on the visit while they wait on
// the log row.
async function lockVisitThenLog(t, logId) {
  const ref = await t('reschedule_log').where({ id: logId, reason_code: 'customer_noshow' }).first('scheduled_service_id');
  if (!ref) return { visit: null, log: null };
  const visit = ref.scheduled_service_id
    ? await t('scheduled_services').where({ id: ref.scheduled_service_id }).forUpdate().first('id', 'status', 'scheduled_date', 'window_start', 'window_end')
    : null;
  return { visit: visit || null, log: await lockLog(t, logId) };
}

// The slot a flagged row recorded as missed ("HH:MM:SS-HH:MM:SS"), for its card.
function loggedSlot(log) {
  const [start, end] = String((log && log.original_window) || '').split('-');
  return { scheduled_date: dateOnly(log && log.original_date), window_start: start || null, window_end: end || null };
}

// The repair's guard (confirmMiss `onlyIf`): true when it says this row needs nothing.
const guardRefuses = async (onlyIf, ctx) => !!onlyIf && !(await onlyIf(ctx));

/**
 * "This was a miss": the row stays open (it still needs rebooking) and is now a
 * confirmed miss. The card is replaced by one that says so, through the alert
 * writer, so every connected dispatcher sees the change.
 *
 * `reopen`: a person marking the visit no-show in dispatch when the nightly check
 * had ALREADY flagged that same occurrence (admin-dispatch skips a second log
 * row). That person's call stands even on a row settled earlier — a "not a miss"
 * dismissal or the backlog clear — so the row is reopened as a confirmed miss.
 * The card's own button never reopens: a settled row is `not_found` there.
 * A reopen runs after the no-show transition committed, so it holds only while the
 * visit, read under its own lock, is still that no-show occurrence: one that was
 * rebooked or completed in between keeps the settlement it got (`visit_moved_on`).
 * `onlyIf({ t, visit, log })`: the nightly repair's guard (reopenUnconfirmedNoShows),
 * asked under both locks before anything is written; false = `not_needed`.
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function confirmMiss({ logId, confirmedBy = null, reopen = false, onlyIf = null } = {}) {
  if (!logId) return { ok: false, reason: 'not_found' };
  return db.transaction(async (t) => {
    const { visit, log } = await lockVisitThenLog(t, logId);
    if (!log) return { ok: false, reason: 'not_found' };
    if (log.resolved_at && !reopen) return { ok: false, reason: 'not_found' };
    if (await guardRefuses(onlyIf, { t, visit, log })) return { ok: false, reason: 'not_needed' };
    const by = confirmedBy ? String(confirmedBy).slice(0, 80) : null;
    if (log.resolved_at) {
      if (!isSameNoShowOccurrence(visit, { date: log.original_date, window: log.original_window })) {
        return { ok: false, reason: 'visit_moved_on' };
      }
      await t('reschedule_log').where({ id: logId })
        .update({ resolved_at: null, resolution: null, resolved_by: null, miss_confirmed_at: t.fn.now(), miss_confirmed_by: by });
    } else if (!log.miss_confirmed_at) {
      await t('reschedule_log').where({ id: logId })
        .update({ miss_confirmed_at: t.fn.now(), miss_confirmed_by: by });
    }
    // The stale card is closed whether or not the queue gate is still on (a gate
    // turned off must not strand a decision-only card); raiseCard itself is gated.
    if (log.scheduled_service_id) {
      const service = await t('scheduled_services').where({ id: log.scheduled_service_id })
        .first('id', 'technician_id', 'scheduled_date', 'window_start', 'window_end', 'service_type');
      const stale = await t('dispatch_alerts').where({ type: ALERT_TYPE, job_id: log.scheduled_service_id }).whereNull('resolved_at').first('payload');
      const payload = stale && typeof stale.payload === 'string' ? JSON.parse(stale.payload) : (stale && stale.payload) || {};
      if (payload.miss_confirmed !== true) {
        await closeCards(t, log.scheduled_service_id, confirmedBy);
        // the card names the slot that was MISSED (its own payload), not the row's slot now
        if (service) {
          await raiseCard({
            logId,
            service: { ...service, scheduled_date: payload.scheduled_date || service.scheduled_date, window_start: payload.window_start ?? service.window_start, window_end: payload.window_end ?? service.window_end, service_type: payload.service_type || service.service_type },
            confirmed: true,
            trx: t,
            strict: true,
          });
        }
      }
    }
    // The repeated-miss outreach task counts person-confirmed misses only while the
    // queue is on (missed-appointment.js evaluateThreshold), so a first confirmation
    // is when it is evaluated — HERE, under the row lock, so the task commits with
    // the confirmation and a later "Not a miss" (which waits on the same lock)
    // always finds it to withdraw. In a savepoint: never fails the decision.
    if (!log.miss_confirmed_at && log.customer_id && queueEnabled()) {
      try {
        await t.transaction((sp) => require('./workflows/missed-appointment').evaluateThreshold(log.customer_id, 'confirmed_miss', sp, { logId }));
      } catch (err) {
        logger.warn(`[not-closed-out] outreach evaluation failed for a confirmed miss: ${err.message}`);
      }
    }
    return { ok: true };
  });
}

// A person settled one flagged row. Close the visit's card when no other flagged
// row of the visit is still open; otherwise hand the card to the row still open.
// Card cleanup runs whether or not the queue gate is on; raiseCard is gated.
async function cardAfterSettle(t, log, settledBy) {
  if (!log.scheduled_service_id) return;
  const stillOpen = await t('reschedule_log')
    .where({ scheduled_service_id: log.scheduled_service_id, reason_code: 'customer_noshow' })
    .whereNull('resolved_at').orderBy('created_at', 'desc')
    .first('id', 'miss_confirmed_at', 'original_date', 'original_window');
  if (!stillOpen) {
    await closeCards(t, log.scheduled_service_id, settledBy);
    return;
  }
  // A card that pointed at the row just settled would come back on reload with
  // buttons that only answer not_found: replace it with one for the row that
  // still needs a call.
  const open = await t('dispatch_alerts').where({ type: ALERT_TYPE, job_id: log.scheduled_service_id }).whereNull('resolved_at').first('payload');
  const payload = open && typeof open.payload === 'string' ? JSON.parse(open.payload) : (open && open.payload) || {};
  if (String(payload.log_id || '') === String(stillOpen.id)) return;
  await closeCards(t, log.scheduled_service_id, settledBy);
  const service = await t('scheduled_services').where({ id: log.scheduled_service_id })
    .first('id', 'technician_id', 'scheduled_date', 'window_start', 'window_end', 'service_type');
  if (!service) return;
  const slot = loggedSlot(stillOpen);
  await raiseCard({
    logId: stillOpen.id,
    service: slot.scheduled_date ? { ...service, ...slot } : service,
    confirmed: !!stillOpen.miss_confirmed_at,
    trx: t,
    strict: true,
  });
}

/**
 * "Not a miss": settle this one row as `not_a_miss` and close the visit's card when
 * no other flagged row of the visit is still open. It also withdraws an earlier
 * "This was a miss" on the row: a person's later call wins, and the row no longer
 * counts as a person-marked miss (the repeated-miss outreach count).
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function dismiss({ logId, dismissedBy = null, note = null } = {}) {
  if (!logId) return { ok: false, reason: 'not_found' };
  return db.transaction(async (t) => {
    const { log } = await lockVisitThenLog(t, logId);
    if (!log || log.resolved_at) return { ok: false, reason: 'not_found' };
    const by = dismissedBy ? String(dismissedBy).slice(0, 80) : null;
    const reason = String(note || '').trim().slice(0, 200);
    await t('reschedule_log').where({ id: logId }).whereNull('resolved_at').update({
      resolved_at: t.fn.now(), resolution: 'not_a_miss', resolved_by: by,
      miss_confirmed_at: null, miss_confirmed_by: null,
      ...(reason ? { notes: t.raw("left(concat_ws(' | ', NULLIF(notes, ''), ?::text), 500)", [`not a miss: ${reason}`]) } : {}),
    });
    // one counted miss fewer (the row no longer counts, confirmed or not): a
    // pending outreach task that no longer has its two misses goes with it
    if (log.customer_id) {
      await require('./workflows/missed-appointment').withdrawOutreachIfBelowThreshold(log.customer_id, t);
    }
    await cardAfterSettle(t, log, dismissedBy);
    return { ok: true };
  });
}

/**
 * "Done" on a CONFIRMED miss: the office dealt with it (the customer was rebooked
 * on a new appointment, or declined). A no_show visit is terminal — it cannot be
 * moved or completed — so nothing else can settle its row. An unconfirmed row is
 * `not_confirmed`: it is settled by closing the visit out or by "Not a miss".
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function markHandled({ logId, handledBy = null } = {}) {
  if (!logId) return { ok: false, reason: 'not_found' };
  return db.transaction(async (t) => {
    const { log } = await lockVisitThenLog(t, logId);
    if (!log || log.resolved_at) return { ok: false, reason: 'not_found' };
    if (!log.miss_confirmed_at) return { ok: false, reason: 'not_confirmed' };
    await t('reschedule_log').where({ id: logId }).whereNull('resolved_at').update({
      resolved_at: t.fn.now(), resolution: 'handled', resolved_by: handledBy ? String(handledBy).slice(0, 80) : null,
    });
    await cardAfterSettle(t, log, handledBy);
    return { ok: true };
  });
}

// How an open flagged row's visit settles it now, read from the visit itself: a
// closed visit by its status; a still-open visit that left the flagged slot was
// moved. null = the row stays open (same slot still open, or a no_show visit,
// which only a person's "Done" settles).
// `startedVisits` (nightly repair, gate on): a moved visit that has since reached
// en_route, on_site or no_show also counts as moved, so its old card does not stay
// when the settling write failed before the visit started. A no_show visit's
// person-CONFIRMED row still waits for "Done": the person's call is not undone.
const MOVABLE_STATUSES = Object.freeze(['pending', 'confirmed', 'rescheduled']);
const STARTED_STATUSES = Object.freeze(['en_route', 'on_site', 'no_show']);
function settlementFromVisit(visit, log, { startedVisits = false } = {}) {
  if (!visit) return null;
  if (RESOLUTION_BY_STATUS[visit.status]) return RESOLUTION_BY_STATUS[visit.status];
  const statuses = startedVisits ? [...MOVABLE_STATUSES, ...STARTED_STATUSES] : MOVABLE_STATUSES;
  if (!statuses.includes(visit.status) || !log.original_date) return null;
  if (visit.status === 'no_show' && log.miss_confirmed_at) return null;
  const visitWindow = visit.window_start ? `${visit.window_start}-${visit.window_end}` : null;
  const moved = dateOnly(log.original_date) !== dateOnly(visit.scheduled_date)
    || (!!log.original_window && log.original_window !== visitWindow);
  return moved ? 'rebooked' : null;
}

// Retry of a dispatch no-show's reopen (confirmMiss `reopen`) whose replacement card
// insert failed: that rolls the whole reopen back, leaving a settled row with no
// card, and nothing else would look at it again. The evidence is the visit's own
// history: a PERSON (transitioned_by) marked it no_show AFTER the row was settled,
// and it is still that no-show occurrence. A "Not a miss" given after the mark is
// newer than the mark, so it stands. Only rows settled as the reopen is meant for
// (`not_a_miss`, the migration's `backlog`) and never confirmed. Bound: no-show marks
// of the last 14 days, so a transient failure is retried for two weeks of nights,
// then left (the set is a handful of rows). Every condition is re-checked under the
// visit and row locks, and a reopened row is open and confirmed, so a second run, or
// the dispatch path racing it, finds nothing to do.
const REOPENABLE = Object.freeze(['backlog', 'not_a_miss']);
const REOPEN_REPAIR_DAYS = 14;
async function reopenUnconfirmedNoShows() {
  let reopened = 0;
  try {
    const marks = await db('job_status_history')
      .where({ to_status: 'no_show' })
      .whereNotNull('transitioned_by')
      .where('transitioned_at', '>', db.raw("NOW() - (?::int * INTERVAL '1 day')", [REOPEN_REPAIR_DAYS]))
      .select('job_id');
    const personMarkedAfterSettling = async ({ t, log }) => REOPENABLE.includes(log.resolution)
      && !log.miss_confirmed_at
      && !!(await t('job_status_history')
        .where({ job_id: log.scheduled_service_id, to_status: 'no_show' })
        .whereNotNull('transitioned_by')
        .where('transitioned_at', '>', log.resolved_at)
        .first('id'));
    for (const jobId of new Set((Array.isArray(marks) ? marks : []).map((m) => String(m.job_id)))) {
      try {
        const rows = await db('reschedule_log')
          .where({ scheduled_service_id: jobId, reason_code: 'customer_noshow' })
          .whereNotNull('resolved_at')
          .whereNull('miss_confirmed_at')
          .whereIn('resolution', REOPENABLE)
          .select('id');
        const outs = [];
        for (const { id } of Array.isArray(rows) ? rows : []) {
          outs.push(await confirmMiss({ logId: id, confirmedBy: 'dispatch', reopen: true, onlyIf: personMarkedAfterSettling }));
        }
        reopened += outs.filter((o) => o.ok).length;
      } catch (err) {
        logger.warn(`[not-closed-out] reopen of visit ${jobId} not repaired: ${err.message}`);
      }
    }
  } catch (err) {
    logger.warn(`[not-closed-out] reopen repair failed: ${err.message}`);
  }
  return { reopened };
}

/**
 * The nightly repair pass over EVERY open flagged row (a card has no expiry, so
 * neither does its repair; the migration settled the backlog, and this pass keeps
 * the open set small). Both
 * the first card and settle-on-evidence are best-effort where they run (they
 * never fail a status change, a move or the check), so a failure there would
 * otherwise be permanent:
 *   - a row whose visit is already completed, cancelled, skipped or moved is
 *     settled from the visit's state (runs with the queue gate on or off);
 *   - an open row with no card gets one (gate on only).
 * Each repair runs under the visit's lock and re-reads the row.
 * With the gate on it also settles a moved visit that has since started (see
 * settlementFromVisit) and retries a reopen that failed (reopenUnconfirmedNoShows;
 * the replacement card it raises counts in `raised`).
 * @returns {Promise<{raised: number, settled: number}>}
 */
// Track 5B: close orphaned open visit_not_closed_out dispatch_alerts whose
// linked scheduled_services row is already in a terminal resolved state
// ('completed', 'cancelled', 'skipped') — e.g. when the reschedule_log row was
// already closed or missing but its Action Queue card stayed open. Each repair
// locks the visit row first and re-verifies status under lock before resolving.
async function reconcileOrphanedDispatchAlerts() {
  let closed = 0;
  try {
    const openCards = await db('dispatch_alerts')
      .where({ type: ALERT_TYPE })
      .whereNull('resolved_at')
      .whereNotNull('job_id')
      .select('id', 'job_id');
    const seenJobs = new Set();
    for (const card of Array.isArray(openCards) ? openCards : []) {
      const visitId = card.job_id;
      if (!visitId || seenJobs.has(String(visitId))) continue;
      seenJobs.add(String(visitId));
      try {
        const glance = await db('scheduled_services').where({ id: visitId }).first('id', 'status');
        if (!glance || !RESOLUTION_BY_STATUS[glance.status]) continue;
        const count = await db.transaction(async (t) => {
          const lockedVisit = await t('scheduled_services').where({ id: visitId }).forUpdate().first('id', 'status');
          const resolution = lockedVisit ? RESOLUTION_BY_STATUS[lockedVisit.status] : null;
          if (!resolution) return 0;
          await t('reschedule_log')
            .where({ scheduled_service_id: visitId, reason_code: 'customer_noshow' })
            .whereNull('resolved_at')
            .update({ resolved_at: t.fn.now(), resolution, resolved_by: 'system' });
          const openForVisit = await t('dispatch_alerts')
            .where({ type: ALERT_TYPE, job_id: visitId })
            .whereNull('resolved_at')
            .select('id');
          if (!openForVisit || !openForVisit.length) return 0;
          await closeCards(t, visitId, null);
          return openForVisit.length;
        });
        closed += count;
      } catch (err) {
        logger.warn(`[not-closed-out] orphaned dispatch alert for visit ${visitId} not closed: ${err.message}`);
      }
    }
  } catch (err) {
    logger.warn(`[not-closed-out] orphan dispatch alert pass failed: ${err.message}`);
  }
  return { closed };
}

async function reconcileOpenRows() {
  let raised = 0;
  let settled = 0;
  const startedVisits = queueEnabled();
  try {
    const open = await db('reschedule_log')
      .where({ reason_code: 'customer_noshow' })
      .whereNull('resolved_at')
      .orderBy('created_at', 'desc')
      .select('id', 'scheduled_service_id', 'original_date', 'original_window', 'miss_confirmed_at');
    const seen = new Set();
    for (const row of Array.isArray(open) ? open : []) {
      const visitId = row.scheduled_service_id;
      if (!visitId || seen.has(String(visitId))) continue;
      seen.add(String(visitId));
      try {
        // unlocked look first: most rows need nothing
        const glance = await db('scheduled_services').where({ id: visitId }).first('id', 'status', 'scheduled_date', 'window_start', 'window_end');
        const hasCard = await db('dispatch_alerts').where({ type: ALERT_TYPE, job_id: visitId }).whereNull('resolved_at').first('id');
        if (!settlementFromVisit(glance, row, { startedVisits }) && (hasCard || !queueEnabled())) continue;
        const result = await db.transaction(async (t) => {
          const { visit, log } = await lockVisitThenLog(t, row.id);
          if (!log || log.resolved_at) return {};
          const resolution = settlementFromVisit(visit, log, { startedVisits });
          if (resolution) {
            return { settled: (await resolveForService({ serviceId: visitId, resolution, resolvedBy: 'system', trx: t })).resolved };
          }
          if (hasCard) return {};
          const service = await t('scheduled_services').where({ id: visitId })
            .first('id', 'technician_id', 'scheduled_date', 'window_start', 'window_end', 'service_type');
          if (!service) return {};
          const slot = loggedSlot(log);
          return raiseCard({ logId: log.id, service: slot.scheduled_date ? { ...service, ...slot } : service, confirmed: !!log.miss_confirmed_at, trx: t });
        });
        if (result && result.raised) raised += 1;
        if (result && result.settled) settled += result.settled;
      } catch (err) {
        logger.warn(`[not-closed-out] open flagged row of visit ${visitId} not repaired: ${err.message}`);
      }
    }
  } catch (err) {
    logger.warn(`[not-closed-out] repair pass failed: ${err.message}`);
  }
  settled += (await reconcileOrphanedDispatchAlerts()).closed;
  if (queueEnabled()) raised += (await reopenUnconfirmedNoShows()).reopened;
  return { raised, settled };
}

function buildCloseoutUrl(jobId, scheduledDate) {
  if (!jobId) return null;
  const params = new URLSearchParams({ tab: 'schedule' });
  const ymd = dateOnlyString(scheduledDate);
  if (ymd && validDateOnly(ymd)) params.set('date', ymd);
  params.set('completeService', String(jobId));
  // Today's visit opens as the Complete button opens it. A day that is over keeps the full form, which alone has the quiet late closeout.
  if (params.get('date') >= etDateString()) params.set('completeSheet', '1');
  return `/admin/dispatch?${params.toString()}`;
}

/**
 * Option A (rescope 2026-12-02, GATE_INTEGRITY_PROPOSAL_BUTTONS):
 * Enrich open 'visit_not_closed_out' Action Queue alerts when the tech arrived
 * (`status = 'on_site'`), the visit has a positive price, no prepayment/included
 * coverage/monthly plan, and zero non-void unarchived invoices.
 */
async function enrichUnbilledArrivedAlerts(alerts, { database = db } = {}) {
  if (!Array.isArray(alerts) || alerts.length === 0) return alerts;
  if (require('../config/feature-gates').integrityProposalButtonsLive() !== true) {
    return alerts;
  }

  const jobIds = [...new Set(
    alerts
      .filter((a) => a && a.type === ALERT_TYPE && a.job_id)
      .map((a) => String(a.job_id)),
  )];
  if (!jobIds.length) return alerts;

  const rows = await database('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .whereIn('s.id', jobIds)
    .where('s.status', 'on_site')
    .whereRaw('COALESCE(s.is_callback, false) = false')
    .whereRaw('COALESCE(s.estimated_price, 0) > 0')
    .whereRaw('COALESCE(s.followup_included, false) = false')
    .whereNull('s.prepaid_at')
    .whereNull('s.annual_prepay_term_id')
    .whereRaw('COALESCE(s.prepaid_amount, 0) <= 0')
    .whereRaw("COALESCE(c.billing_mode, '') NOT IN ('monthly', 'monthly_membership')")
    .whereRaw(
      `NOT EXISTS (
        SELECT 1 FROM invoices i
        LEFT JOIN service_records sr ON sr.id = i.service_record_id
        WHERE COALESCE(i.scheduled_service_id, sr.scheduled_service_id) = s.id
          AND i.status <> 'void'
          AND i.archived_at IS NULL
      )`,
    )
    .select(
      's.id', 's.customer_id', 's.property_id', 's.scheduled_date', 's.window_start',
      's.status', 's.service_id', 's.service_type', 's.service_key_snapshot',
      's.is_recurring', 's.recurring_pattern', 's.recurring_parent_id',
      's.is_callback', 's.prepaid_method', 's.source_estimate_id',
      's.annual_prepay_term_id', 's.prepaid_amount', 's.estimated_price',
      'c.billing_mode', 'c.waveguard_tier', 'c.monthly_rate',
    );

  if (!Array.isArray(rows) || !rows.length) return alerts;
  const { resolveBillingLane } = require('./billing-lane');
  const eligibleRows = rows.filter(
    (r) => String(r.billing_mode || '').toLowerCase() !== 'monthly'
      && resolveBillingLane(r).mode !== 'monthly_membership',
  );
  if (!eligibleRows.length) return alerts;
  const { findBillingCoveredVisits } = require('../routes/admin-schedule');
  let covered;
  try {
    covered = await findBillingCoveredVisits(database, eligibleRows, { feeRails: false, liveInvoice: true });
  } catch (err) {
    if (err?.code === 'VISIT_BUSY_RETRY') {
      logger.warn(`[not-closed-out] skipped unbilled alert enrichment due to busy billing lock: ${err.message}`);
      return alerts;
    }
    throw err;
  }
  const unbilledRows = eligibleRows.filter((r) => !covered.has(r.id) && !covered.has(String(r.id)));
  if (!unbilledRows.length) return alerts;
  const byJobId = new Map(unbilledRows.map((r) => [String(r.id), r]));
  return alerts.map((alert) => {
    if (!alert || alert.type !== ALERT_TYPE || !alert.job_id) return alert;
    const match = byJobId.get(String(alert.job_id));
    if (!match) return alert;
    const amount = Math.round(Number(match.estimated_price) * 100) / 100;
    if (!(amount > 0)) return alert;
    return {
      ...alert,
      unbilled_arrived_amount: amount,
      closeout_url: buildCloseoutUrl(match.id, match.scheduled_date || alert.scheduled_date || alert.payload?.scheduled_date),
    };
  });
}

module.exports = {
  ALERT_TYPE,
  ALERT_SOURCE,
  RESOLUTIONS,
  RESOLUTION_BY_STATUS,
  isSameNoShowOccurrence,
  settlementFromVisit,
  slotChanged,
  raiseCard,
  resolveForService,
  resolveForServices,
  resolveOnTransition,
  confirmMiss,
  dismiss,
  markHandled,
  reopenUnconfirmedNoShows,
  reconcileOrphanedDispatchAlerts,
  reconcileOpenRows,
  queueEnabled,
  buildCloseoutUrl,
  enrichUnbilledArrivedAlerts,
};
