'use strict';
/**
 * SMS scheduling executor, MOVE (GATE_SMS_SCHEDULING_ACT_MOVE, dark).
 *
 * The decide step (sms-scheduling-decide.js) recorded a would-move: a customer
 * accepted one offered time for one visit and every check passed. With this
 * gate on, that decision is carried out here, through the same choke points
 * the customer's own reschedule link uses (routes/reschedule-public.js):
 *   1. claim the decision row (one executor per decision, never retried);
 *   2. the link's own verdict on the visit, and its picker rebuilt for that one
 *      day: the accepted time must still be offered;
 *   3. the link's own move (one visit, or the series for a recurring visit's
 *      date move), pinned to the visit as the decide step read it. Under the move's locks the guard reads every fence again (the offer
 *      is still open, the visit is as it was checked, nothing newer on the
 *      conversation, no move logged since the offer went out, no staff
 *      schedule-change request, no unanswered reminder reply-1/2 offer) and
 *      writes "moved" on the decision and "accepted" on the offer in the
 *      move's own transaction: the visit moves and the record says so, or
 *      neither happens;
 *   4. the standard rescheduled text and reminder sync, exactly as the link
 *      sends them (code-rendered from the committed visit, never model words).
 *
 * Anything that refuses leaves the visit untouched and the text to staff, as
 * today. Never throws.
 *
 * PII: never logs message bodies or phone numbers.
 */

const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/datetime-et');
const { phoneIdentitySql } = require('./sms-response-policy');
const { DISPATCH_OWNED_PENDING_SOURCE_ACTIONS, OFFICE_REVIEW_PENDING_SOURCE_ACTIONS } = require('./call-booking-source-actions');

const REASON_CODE = 'customer_request'; // reschedule_log.reason_code varchar(30)
// reschedule_log.initiated_by varchar(20). Its own value, so the scheduling
// funnel never scores the executor's move as a person confirming the decision.
const INITIATED_BY = 'sms_offer_ai';
// The customer-driven SMS surface the series reconciler already finishes.
const SOURCE_SURFACE = 'sms_reply';
// A reply the 15-minute sweep recovered hours later is not acted on: the
// customer has waited too long for a move and a text to arrive unannounced.
const MAX_REPLY_AGE_MS = 15 * 60000;

/** GATE_SMS_SCHEDULING_ACT_MOVE, read at call time: a flip needs no redeploy. */
function actMoveLive() {
  return gateEnvValue('GATE_SMS_SCHEDULING_ACT_MOVE');
}

// Code only, never the message: a Knex error embeds bound values.
const errorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 40);
const hhmm = (value) => (value == null ? null : String(value).slice(0, 5));

function refusal(reason, detail = null) {
  return { executed: false, status: 'refused', reason, ...(detail ? { detail: String(detail).slice(0, 60) } : {}) };
}

function guardError(reason) {
  return Object.assign(new Error(reason), { code: 'SMS_ACT_REFUSED', refusal: reason });
}

/** One executor per decision: only an unclaimed would-move is taken. */
async function claimDecision(dbh, decisionId) {
  const rows = await dbh('sms_offer_decisions')
    .where({ id: decisionId, outcome: 'would_move' })
    .whereNull('execution_status')
    .update({ execution_status: 'claimed' })
    .returning('id');
  return rows.length > 0;
}

// The result of a claim that did not move. Never overwrites "moved".
async function closeClaim(dbh, decisionId, status, execution) {
  await dbh('sms_offer_decisions')
    .where({ id: decisionId, execution_status: 'claimed' })
    .update({ execution_status: status, execution: JSON.stringify(execution), executed_at: dbh.fn.now() });
}

/**
 * The checks the move runs under its own locks, and the two writes that
 * commit with it. `expected` is the visit as the decide step checked it.
 */
// The move notice rule on the LOCKED row: an office move approval read
// before the lock may have been cleared by a move away and back (codex
// #6039 r3 P1). A missed visit (noticeApplies false) is being rebooked.
function refuseInsideMoveNotice(row, noticeApplies) {
  if (noticeApplies && require('./scheduling/self-serve-notice').visitInsideMoveNoticeWindow(row)) throw guardError('self_serve_notice');
}

// The size-rule inputs of a visit (lawn rounds): its pattern, whether its date is a date exception, and the regular (cadence)
// date that exception deviated from. The decide step chose single or series from them (shouldReanchor), so the locked row
// must still carry the same ones, as the public POST pins. Not the admin-gate scope check: this executor runs on its own gates.
const sizeRuleKey = (row) => [row.recurring_pattern, row.date_exception === true, dateOnlyString(row.date_exception_cadence_date)].join('|');

function buildMoveGuard({ decisionId, offer, visitId, customerId, now, target, expected, inboundSmsLogId, repliedAt, noticeApplies }) {
  return async ({ trx }) => {
    const fences = require('./call-reschedule-apply');
    // The visit's own row lock: the portal request route holds it while it
    // files a schedule-change request, so that request is either visible
    // below or starts after this move.
    const row = await trx('scheduled_services').where({ id: visitId }).forUpdate()
      .first('scheduled_date', 'window_start', 'window_end', 'status', 'customer_id', 'visit_id', 'source_action', 'customer_confirmed', 'office_move_approved_for',
        'recurring_pattern', 'date_exception', 'date_exception_cadence_date', 'customer_pick_by');
    // The locked visit is still the one the decide step checked: an Edit
    // appointment save logs no move, and the series mover pins only date and
    // start, so the comparison is made here for both movers.
    const unchanged = row
      && [dateOnlyString(row.scheduled_date), hhmm(row.window_start), hhmm(row.window_end), sizeRuleKey(row)].join('|')
        === [expected.date, expected.start, expected.end, expected.rule].join('|')
      && row.status === expected.status && String(row.customer_id) === String(customerId) && !row.visit_id;
    if (!unchanged) throw guardError('visit_changed');
    refuseInsideMoveNotice(row, noticeApplies);
    // The decide step's ownership checks, on the locked row: an office-review
    // booking can go back to unconfirmed with no change to its date, window
    // or status.
    if (OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(row.source_action) && row.customer_confirmed !== true) throw guardError('office_review_unconfirmed');
    if (DISPATCH_OWNED_PENDING_SOURCE_ACTIONS.includes(row.source_action) && row.status === 'pending') throw guardError('dispatch_owned_pending');
    const current = await trx('sms_offers').where({ id: offer.id }).forUpdate().first('id', 'status');
    if (!current || current.status !== 'open') throw guardError('offer_closed');
    const moved = await trx('reschedule_log').where({ scheduled_service_id: visitId })
      .where('created_at', '>', offer.sent_at).first('id');
    if (moved) throw guardError('moved_since_offer');
    // Anything newer on this conversation, either way: the customer wrote
    // again ("actually, leave it") or someone at Waves already answered. The
    // decision read only the thread up to its own text.
    const newer = await trx('sms_log')
      .whereRaw(`${phoneIdentitySql("CASE WHEN direction = 'inbound' THEN from_phone ELSE to_phone END")} = ?`, [offer.phone_last10])
      .whereRaw(`${phoneIdentitySql("CASE WHEN direction = 'inbound' THEN to_phone ELSE from_phone END")} = ?`, [offer.waves_line])
      .where('created_at', '>', repliedAt)
      .whereNot('id', inboundSmsLogId)
      // A text cancelled before it went out (the bar keeps its row) is neither
      // the customer writing again nor Waves answering.
      .whereRaw("COALESCE(status, '') NOT IN ('canceled', 'cancelled')")
      .first('id');
    if (newer) throw guardError('newer_message');
    if (await fences.openPortalRequest(trx, customerId, visitId)) throw guardError('portal_request_open');
    if (await fences.pendingSmsOffer(trx, customerId, visitId, now)) throw guardError('reminder_offer_pending');
    const marked = await trx('sms_offer_decisions')
      .where({ id: decisionId, execution_status: 'claimed' })
      .update({ execution_status: 'moved', mode: 'live', execution: JSON.stringify(target), executed_at: trx.fn.now() });
    if (!marked) throw guardError('claim_lost');
    await trx('sms_offers').where({ id: offer.id })
      .update({ status: 'accepted', closed_at: trx.fn.now(), updated_at: trx.fn.now() });
  };
}

const MAX_SYNC_ATTEMPTS = 3;

// GATE_DAY_ONLY_PROMISE part B2: the customer accepted an offered hour, which is a set time, so the move's notice keeps its
// window and the visit records customer_asked_time = true. `previousDate` is the date the visit moved from.
// Owner rulings 2026-11-02 & 2026-11-27 (resched A): bypass the 8 AM–8 PM ET quiet-hours fence ONLY when a live
// webhook reply came directly from the account holder's primary phone in validated canonical E.164 format, AND
// re-verified against the reloaded primary and actual recipient inside safeSendAppointment at dispatch time.
function liveAccountHolderSenderE164({ liveWebhook, fromPhone, accountHolderPhone }) {
  if (liveWebhook !== true) return null;
  const { toE164, isValidNanpNumber } = require('../utils/phone');
  const sender = toE164(String(fromPhone || ''));
  const holder = toE164(String(accountHolderPhone || ''));
  return sender && holder && sender.startsWith('+1') && holder.startsWith('+1')
    && isValidNanpNumber(sender) && isValidNanpNumber(holder) && sender === holder
    ? sender : null;
}

function setTimeMoveOptions(previousDate, customerInitiatedPhone) {
  const base = { timePromise: 'set_time', previousDate };
  return customerInitiatedPhone
    ? { ...base, customerInitiated: true, customerInitiatedPhone }
    : { ...base, customerInitiated: false, customerInitiatedPhone: null };
}
const stampEffects = (dbh, key) => dbh.raw("COALESCE(execution, '{}'::jsonb) || jsonb_build_object(?::text, to_jsonb(now()))", [key]);
const countAttempt = (dbh) => dbh.raw("COALESCE(execution, '{}'::jsonb) || jsonb_build_object('effects_attempts', COALESCE((execution->>'effects_attempts')::int, 0) + 1)");

/**
 * A single move's reminder sync, pinned to the slot the move committed so it
 * never overwrites a newer move's reminder state. handleReschedule never
 * throws: it returns the reminder row when the sync ran and null when it
 * could not. Stamps effects_done_at when it ran.
 *
 * The customer's confirmation text is attempted ONCE, here, right after the
 * commit (`notify: true`). Every later run is the sweep's and is silent
 * (`sendNotification: false`): it puts the reminders on the new time, so the
 * day-before reminder still tells the customer, and it can never send a
 * second confirmation, whatever happened to the first attempt.
 */
async function syncReminders({ dbh, decisionId, visitId, date, start, notify, previousDate = null, customerInitiatedPhone = null, deps = {} }) {
  let synced = null;
  try {
    synced = await (deps.reminders || require('./appointment-reminders')).handleReschedule(
      visitId, `${date}T${start}`, {
        expectSchedule: { date, windowStart: start },
        // Silent, and a confirmation still waiting to go (the first attempt's
        // after-hours hold, due at 8 AM) stays waiting.
        ...(notify ? setTimeMoveOptions(previousDate, customerInitiatedPhone) : { sendNotification: false, keepPendingConfirmation: true }),
      },
    );
  } catch (err) {
    logger.error(`[sms-scheduling-act] reminder sync failed for ${visitId}: ${errorCode(err)}`);
  }
  await dbh('sms_offer_decisions').where({ id: decisionId })
    .update({ execution: synced ? stampEffects(dbh, 'effects_done_at') : countAttempt(dbh) })
    .catch((err) => logger.warn(`[sms-scheduling-act] effects stamp failed for ${decisionId}: ${errorCode(err)}`));
  return Boolean(synced);
}

/**
 * A self-booked visit's /book snapshot (the customer's
 * confirmation-code page reads it) follows the move. Written from the visit's
 * own row and only while it still holds this move's time, so it can run again
 * safely and never writes a slot a newer move replaced. Stamped on the
 * decision when it ran; finishMoveEffects retries one that did not.
 */
async function syncSelfBooking({ dbh, decisionId, visitId, target }) {
  try {
    await dbh.raw(
      `UPDATE self_booked_appointments sb
          SET date = ?::date, start_time = ?, end_time = ?, technician_id = s.technician_id, updated_at = now()
         FROM scheduled_services s
        WHERE s.id = ? AND sb.id = s.self_booking_id
          AND s.scheduled_date = ?::date AND to_char(s.window_start, 'HH24:MI') = ?`,
      [target.date, target.start, target.end, visitId, target.date, target.start],
    );
    await dbh('sms_offer_decisions').where({ id: decisionId }).update({ execution: stampEffects(dbh, 'snapshot_synced_at') });
    return true;
  } catch (err) {
    logger.warn(`[sms-scheduling-act] self-booking sync failed for ${visitId}: ${errorCode(err)}`);
    return false;
  }
}

// Long past the executor's own attempt, which takes seconds.
const EFFECTS_MIN_AGE_MS = 5 * 60000;
const EFFECTS_LOOKBACK_MS = 24 * 3600000;

/**
 * Moves whose after-commit effects did not finish (the process exited right
 * after the move committed, or the sync failed): finish them. The /book
 * snapshot for any move; a silent reminder sync for a single move (a series
 * move's effects are the series reconciler's).
 * Runs on the offer-ledger cron, gate on or off, so a kill switch never
 * strands a customer who was already moved. Never throws.
 */
async function finishMoveEffects({ now = new Date(), dbh = db, deps = {} } = {}) {
  let finished = 0;
  try {
    const nowMs = new Date(now).getTime();
    const due = () => dbh('sms_offer_decisions as d')
      .join('sms_offers as o', 'o.id', 'd.sms_offer_id')
      .where('d.execution_status', 'moved')
      .where('d.executed_at', '>=', new Date(nowMs - EFFECTS_LOOKBACK_MS))
      .where('d.executed_at', '<=', new Date(nowMs - EFFECTS_MIN_AGE_MS));
    const unsynced = await due().whereRaw("d.execution->>'snapshot_synced_at' IS NULL").limit(20)
      .select('d.id', 'd.execution', 'o.scheduled_service_id');
    for (const row of unsynced) {
      const target = typeof row.execution === 'string' ? JSON.parse(row.execution) : (row.execution || {});
      if (!row.scheduled_service_id || !target.date || !target.start) continue;
      await syncSelfBooking({ dbh, decisionId: row.id, visitId: row.scheduled_service_id, target });
    }
    const rows = await due()
      .whereRaw("d.execution->>'effects_done_at' IS NULL")
      .whereRaw("COALESCE((d.execution->>'effects_attempts')::int, 0) < ?", [MAX_SYNC_ATTEMPTS])
      .whereRaw("COALESCE(d.execution->>'series', 'false') <> 'true'")
      .limit(20)
      .select('d.id', 'd.execution', 'o.scheduled_service_id');
    for (const row of rows) {
      const target = typeof row.execution === 'string' ? JSON.parse(row.execution) : (row.execution || {});
      if (!row.scheduled_service_id || !target.date || !target.start) continue;
      if (await syncReminders({ dbh, decisionId: row.id, visitId: row.scheduled_service_id, date: target.date, start: target.start, notify: false, deps })) finished += 1;
    }
    return { finished };
  } catch (err) {
    logger.warn(`[sms-scheduling-act] effects sweep failed: ${errorCode(err)}`);
    return { finished, error: true };
  }
}

// After the commit, each effect on its own: a failed sync must not read as a
// failed move.
async function afterMove({ dbh, decisionId, svc, date, window, result, liveWebhook, fromPhone, accountHolderPhone, deps }) {
  await syncSelfBooking({ dbh, decisionId, visitId: svc.id, target: { date, start: window.start, end: window.end } });
  const customerInitiatedPhone = liveAccountHolderSenderE164({
    liveWebhook,
    fromPhone,
    accountHolderPhone: accountHolderPhone ?? svc.customer_phone,
  });
  const customerInitiated = Boolean(customerInitiatedPhone);
  if (result?.seriesMoveId) {
    // A recurring visit's date move shifted the later visits with it: the
    // shared pass owns the one series text, the reminder sync and the board,
    // and the reconciler finishes it if this process dies.
    try {
      const effects = deps.applySeriesMoveEffects || require('../routes/admin-dispatch').applySeriesMoveEffects;
      await effects({
        result,
        serviceId: svc.id,
        newDate: date,
        newWindow: window,
        notify: true,
        actorId: null,
        reasonText: null,
        customerInitiated,
        customerInitiatedPhone,
      });
    } catch (err) {
      logger.error(`[sms-scheduling-act] series effects failed for ${svc.id} (reconciler will retry): ${errorCode(err)}`);
    }
    return;
  }
  await syncReminders({ dbh, decisionId, visitId: svc.id, date, start: window.start, notify: true, previousDate: dateOnlyString(svc.scheduled_date), customerInitiatedPhone, deps });
  try {
    await (deps.emitDispatchJobUpdate || require('./dispatch-assignment').emitDispatchJobUpdate)({ jobId: svc.id, actorId: null });
  } catch (err) {
    logger.warn(`[sms-scheduling-act] board broadcast failed for ${svc.id}: ${errorCode(err)}`);
  }
}

async function moveVisit({ dbh, decisionId, offer, slot, visit, inboundSmsLogId, repliedAt, liveWebhook, fromPhone, accountHolderPhone, now, deps }) {
  if (!repliedAt || new Date(now).getTime() - new Date(repliedAt).getTime() > MAX_REPLY_AGE_MS) return refusal('reply_too_old');
  const page = deps.reschedulePublic || require('../routes/reschedule-public')._internals;
  const svc = await page.loadById(offer.scheduled_service_id, dbh);
  if (!svc) return refusal('visit_missing');
  // An archived profile keeps active = true; the link refuses it the same way.
  if (svc.customer_deleted_at) return refusal('customer_archived');
  // Exactly the visit the decide step checked, or nothing.
  const same = dateOnlyString(svc.scheduled_date) === dateOnlyString(visit?.scheduled_date)
    && hhmm(svc.window_start) === hhmm(visit?.window_start) && hhmm(svc.window_end) === hhmm(visit?.window_end)
    && svc.status === visit?.status && String(svc.customer_id) === String(offer.customer_id);
  if (!same) return refusal('visit_changed');
  const eligible = await page.pageEligibility(svc, now, dbh);
  if (!eligible.ok) return refusal('not_eligible', eligible.reason);
  const config = await (deps.loadBookingConfig || require('../routes/booking')._internals.loadBookingConfig)();
  const range = page.bookingRange(config, now);
  if (slot.date < range.rangeFrom || slot.date > range.rangeTo) return refusal('outside_booking_range');
  // The link's own anti-forgery rebuild: the accepted time must be one the
  // picker offers for that day right now.
  const availability = await page.buildAvailabilityForService(svc, { rangeFrom: slot.date, rangeTo: slot.date, config });
  const open = availability?.days?.find((d) => d.date === slot.date)?.slots?.find((s) => hhmm(s.start_time) === slot.start);
  if (!open) return refusal('slot_gone');

  const window = { start: hhmm(open.start_time), end: hhmm(open.end_time) };
  const series = page.shouldReanchor(svc, slot.date);
  const target = { date: slot.date, start: window.start, end: window.end, series };
  // The link's own split: a recurring visit's date move shifts the later
  // visits with it (owner rulings 2026-07-13 and 2026-07-30); anything else
  // moves this one visit and keeps the picker's route placement.
  // The link's notice rules again under the mover's locks, on the clock as it
  // reads then: a request that waited across the cutoff is refused, as the
  // link refuses it. A missed visit is being rebooked; its own start is past.
  const notice = deps.notice || require('./scheduling/self-serve-notice');
  const beforeMove = async () => {
    if (!eligible.missed && notice.visitInsideMoveNoticeWindow(svc)) throw guardError('self_serve_notice');
    if (notice.violatesSelfServeNotice({ date: slot.date, startTime: window.start })) throw guardError('self_serve_notice');
  };
  const moveGuard = buildMoveGuard({
    decisionId, offer, visitId: svc.id, customerId: svc.customer_id, now, target, inboundSmsLogId, repliedAt,
    expected: { date: dateOnlyString(svc.scheduled_date), start: hhmm(svc.window_start), end: hhmm(svc.window_end), status: svc.status, rule: sizeRuleKey(svc) },
    noticeApplies: !eligible.missed,
  });
  // Customer-facing move: the offer was built under the travel-gap rule.
  // operationKey: this decision's own, so the series mover never answers with
  // an earlier move to the same time (a replay would skip the guard).
  const shared = { technicianId: open.technician_id, sourceSurface: SOURCE_SURFACE, travelGap: true, beforeMove, moveGuard, operationKey: `sms_offer:${decisionId}` };
  const rebooker = deps.rebooker || require('./rebooker');
  let result;
  try {
    result = series
      // The series text is the shared pass's (afterMove), recorded on the move.
      ? await rebooker.rescheduleSeries(svc.id, slot.date, window, REASON_CODE, INITIATED_BY, {
        ...shared, notifyRequested: true,
        expectAnchor: { scheduled_date: svc.scheduled_date, window_start: svc.window_start },
      })
      : await rebooker.reschedule(svc.id, slot.date, window, REASON_CODE, INITIATED_BY, {
        ...shared, seriesPolicy: 'single', capacityPlacement: true,
        // visit_id pinned: a visit grouped after this read misses the pin and
        // is refused, never re-entered through the grouped mover unguarded.
        expect: {
          scheduled_date: dateOnlyString(svc.scheduled_date), window_start: svc.window_start ?? null, window_end: svc.window_end ?? null,
          status: svc.status, customer_id: svc.customer_id, visit_id: svc.visit_id ?? null,
        },
      });
  } catch (err) {
    if (err?.code === 'SMS_ACT_REFUSED') return refusal(err.refusal);
    // The mover's own refusals (slot taken under lock, the visit changed, a
    // series conflict): operational, nothing was written.
    if (err?.statusCode || err?.isOperational) return refusal('mover_refused', err.code || err.statusCode);
    throw err;
  }
  // The guard writes "moved" in the move's transaction. A mover that returned
  // without it (no path does today) is not treated as this decision's move:
  // no text is sent on an unchecked result.
  const marked = await dbh('sms_offer_decisions').where({ id: decisionId, execution_status: 'moved' }).first('id');
  if (!marked) return refusal('guard_not_run');
  await afterMove({ dbh, decisionId, svc, date: slot.date, window, result, liveWebhook, fromPhone, accountHolderPhone, deps });
  return { executed: true, status: 'moved', ...target, seriesMoveId: result?.seriesMoveId || null };
}

/**
 * Carry out one recorded would-move. `visit` is the visit row the decide step
 * checked; `repliedAt` is when the customer's text arrived; `now` is the
 * clock when the executor starts (after the model answered), not the
 * webhook's.
 * → { executed: true, status: 'moved', date, start, end }
 *   or { executed: false, status?, reason }. Never throws.
 */
function recordSchedulingMoveRun({ decisionId, visit, slot }) {
  return require('./agent-control/auto-run-recorder').recordAutonomousRun({
    workflowId: 'sms_scheduling_act_move',
    sourceRunId: `sms-move:${decisionId}`,
    idempotencyKey: `sms-move:${decisionId}`,
    summary: `Moved visit ${visit.id} to ${slot.date} ${slot.start}`,
    link: '/admin/schedule',
    disposition: 'applied',
  });
}

function hasValidMoveInput({ decisionId, offer, slot, visit, inboundSmsLogId }) {
  return Boolean(
    decisionId && offer?.kind === 'move_visit' && offer.scheduled_service_id
    && slot?.date && slot?.start && visit && inboundSmsLogId,
  );
}

async function executeMove({ decisionId, offer, slot, visit, inboundSmsLogId, repliedAt, liveWebhook, fromPhone, accountHolderPhone, now = new Date(), dbh = db, deps = {} } = {}) {
  if (!actMoveLive()) return { executed: false, reason: 'gate_off' };
  if (!hasValidMoveInput({ decisionId, offer, slot, visit, inboundSmsLogId })) {
    return { executed: false, reason: 'missing_input' };
  }
  let claimed = false;
  try {
    claimed = await claimDecision(dbh, decisionId);
    if (!claimed) return { executed: false, reason: 'already_claimed' };
    const outcome = await moveVisit({ dbh, decisionId, offer, slot, visit, inboundSmsLogId, repliedAt, liveWebhook, fromPhone, accountHolderPhone, now, deps });
    if (!outcome.executed) await closeClaim(dbh, decisionId, 'refused', { reason: outcome.reason, detail: outcome.detail || null });
    logger.info(`[sms-scheduling-act] decision ${decisionId} → ${outcome.executed ? 'moved' : `refused (${outcome.reason})`}`);
    if (outcome.executed) await recordSchedulingMoveRun({ decisionId, visit, slot });
    return outcome;
  } catch (err) {
    const code = errorCode(err);
    logger.warn(`[sms-scheduling-act] decision ${decisionId} failed: ${code}`);
    if (claimed) await closeClaim(dbh, decisionId, 'failed', { reason: code }).catch(() => {});
    return { executed: false, status: 'failed', reason: 'error' };
  }
}

module.exports = { actMoveLive, executeMove, finishMoveEffects, buildMoveGuard, sizeRuleKey, INITIATED_BY, MAX_REPLY_AGE_MS };
