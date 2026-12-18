'use strict';
/**
 * Deterministic MOVE reply handler & atomic slot claim for cancellation
 * autofill SMS (PR 2b, GATE_CANCEL_AUTOFILL_SMS='live'). Zero LLM calls.
 * PII: never logs phone numbers, names, or message bodies.
 */
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/datetime-et');
const { toE164, isValidNanpNumber } = require('../utils/phone');
const { arrivalWindowRange, formatSmsTimeRange } = require('../utils/sms-time-format');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { parseHHMM } = require('./scheduling/window-rules');
const { phoneIdentitySql } = require('./sms-response-policy');
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { heldColumn } = require('./visit-hold');
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const { bookedVisitOrLiveHold } = require('./scheduling/reservation-occupancy');
const { countRestorations } = require('./cancel-generation-fence');
const {
  errorCode, hhmm, phoneLast10, shortDayLabel, rowEligibleForMove, visitMatchesOfferSnapshot, isSlotWorkableAndOpen,
} = require('./cancel-autofill');

const REPLY_LOOKBACK_HOURS = 48;
const EFFECTS_MIN_AGE_MS = 5 * 60000;
const EFFECTS_LOOKBACK_MS = 24 * 3600000;
const MOVE_INTENT_RE = /^move(?:\s+(?:it|me|up|please|it\s+up|me\s+up))?$/;
const SLOT_TAKEN_ERROR_CODES = new Set(['SLOT_TAKEN', 'SLOT_CONFLICT', 'TECH_DOUBLE_BOOKED', 'CAPACITY_UNAVAILABLE', 'TRAVEL_GAP_CONFLICT']);
const guardError = (code) => Object.assign(new Error(code), { code: 'CANCEL_AUTOFILL_REFUSED', refusal: code });
const parseOfferSnapshot = (raw) => (!raw ? {} : (typeof raw === 'string' ? JSON.parse(raw) : raw));

function parseCancelAutofillIntent(body) {
  const raw = String(body || '').trim();
  if (!raw || raw.includes('?')) return null;
  const normalized = raw.replace(/[.!]+$/, '').trim().replace(/\s+/g, ' ').toLowerCase();
  return MOVE_INTENT_RE.test(normalized) ? 'accept' : null;
}

function buildSlotTakenMessage({ firstName, serviceType, fromDate, fromStart, expired = false, liveVisitStillSet = true }) {
  const who = String(firstName || '').trim().split(/\s+/)[0] || 'there';
  const opener = expired ? 'That opening is no longer available' : 'That opening was just taken';
  if (!liveVisitStillSet || !fromDate) return `Hi ${who}, this is Waves. ${opener}.`;
  const svc = String(serviceType || 'visit').trim().replace(/\s+Service$/i, '');
  const day = shortDayLabel(dateOnlyString(fromDate));
  const range = fromStart ? arrivalWindowRange(hhmm(fromStart)) : null;
  const when = range ? `${day} (${formatSmsTimeRange(range)})` : day;
  return `Hi ${who}, this is Waves. ${opener}, so your ${svc} is still set for ${when}.`;
}

function liveAccountHolderPhoneE164(fromPhone, accountHolderPhone) {
  const sender = toE164(String(fromPhone || ''));
  const holder = toE164(String(accountHolderPhone || ''));
  return sender && holder && sender.startsWith('+1') && holder.startsWith('+1')
    && isValidNanpNumber(sender) && isValidNanpNumber(holder) && sender === holder ? sender : null;
}

async function hasNewerOutboundOnLine(conn, { phoneKey, wavesLine, sentAt, providerMessageId }) {
  if (!sentAt || !wavesLine) return true;
  let q = excludeUnresolvedSendReservations(conn('sms_log').where({ direction: 'outbound' }))
    .whereRaw(`${phoneIdentitySql('to_phone')} = ?`, [phoneKey])
    .whereRaw(`${phoneIdentitySql('from_phone')} = ?`, [wavesLine])
    .where('created_at', '>=', sentAt);
  if (providerMessageId) q = q.whereRaw("COALESCE(twilio_sid, '') <> ?", [providerMessageId]);
  return Boolean(await q.first('id'));
}

async function loadAuthorizedCustomer(conn, customerId, phoneKey) {
  const cols = [...new Set(['id', 'first_name', 'phone', 'active', ...KNOWN_CALLER_PHONE_COLS])];
  const row = await conn('customers').where({ id: customerId }).whereNull('deleted_at').first(...cols);
  if (!row || row.active === false) return null;
  return KNOWN_CALLER_PHONE_COLS.some((col) => phoneLast10(row[col]) === phoneKey) ? row : null;
}

async function hasNewerConversationMessage(conn, { phoneKey, wavesLine, repliedAt, smsLogId }) {
  if (!repliedAt || !wavesLine) return false;
  let q = excludeUnresolvedSendReservations(conn('sms_log'))
    .whereRaw(`${phoneIdentitySql("CASE WHEN direction = 'inbound' THEN from_phone ELSE to_phone END")} = ?`, [phoneKey])
    .whereRaw(`${phoneIdentitySql("CASE WHEN direction = 'inbound' THEN to_phone ELSE from_phone END")} = ?`, [wavesLine])
    .where('created_at', '>', repliedAt);
  if (smsLogId) q = q.whereNot('id', smsLogId);
  return Boolean(await q.first('id'));
}

async function buildLiveSlotTakenBody(conn, offer, customer, expired) {
  const snap = parseOfferSnapshot(offer.visit_snapshot);
  const liveVisit = await conn('scheduled_services').where({ id: offer.scheduled_service_id, customer_id: offer.customer_id })
    .first('scheduled_date', 'window_start', 'status', 'service_type').catch(() => null);
  const liveVisitStillSet = Boolean(liveVisit && ['pending', 'confirmed'].includes(liveVisit.status));
  return buildSlotTakenMessage({
    firstName: customer.first_name, serviceType: liveVisit?.service_type || snap.service_type,
    fromDate: liveVisitStillSet ? liveVisit.scheduled_date : null,
    fromStart: liveVisitStillSet ? liveVisit.window_start : null, expired, liveVisitStillSet,
  });
}

async function sendSlotTakenReplyOnce(conn, offer, { fromPhone, customer, smsLogId, messageSid, expired = false, now, deps }) {
  const claimed = await conn('cancel_autofill_offers').where({ id: offer.id })
    .whereIn('status', ['slot_taken', 'expired', 'cancelled']).whereNull('slot_taken_notified_at')
    .update({
      slot_taken_notified_at: now,
      replied_sms_log_id: conn.raw('COALESCE(replied_sms_log_id, ?)', [smsLogId || null]),
      replied_message_sid: conn.raw('COALESCE(replied_message_sid, ?)', [messageSid || null]),
      updated_at: now,
    }).returning('id');
  if (!claimed.length) return { sent: false, alreadyNotified: true, markRead: offer.closed_reason === 'slot_taken_notified' };
  const body = await buildLiveSlotTakenBody(conn, offer, customer, expired);
  let outcome = null;
  try {
    outcome = await (deps.sendCustomerMessage || sendCustomerMessage)({
      channel: 'sms', audience: 'customer', purpose: 'appointment', conversationalContext: true,
      to: toE164(fromPhone) || `+1${offer.phone_last10}`, customerId: offer.customer_id,
      appointmentId: offer.scheduled_service_id, identityTrustLevel: 'service_contact_authorized',
      entryPoint: 'cancel_autofill_slot_taken', body,
      metadata: { original_message_type: 'cancel_autofill_slot_taken', cancelAutofillCampaignId: offer.campaign_id, cancelAutofillOfferId: offer.id },
    });
  } catch (err) {
    logger.warn(`[cancel-autofill] slot-taken reply failed for ${offer.id}: ${errorCode(err)}`);
    outcome = err?.providerOutcome || { deliveryOutcome: 'not_sent' };
  }
  const certainty = classifyDeliveryCertainty(outcome);
  if (certainty === 'sent') {
    try { await conn('cancel_autofill_offers').where({ id: offer.id }).update({ closed_reason: 'slot_taken_notified', updated_at: now }); } catch { /* best-effort */ }
    return { sent: true, alreadyNotified: false, markRead: true };
  }
  if (certainty === 'not_sent') {
    try { await conn('cancel_autofill_offers').where({ id: offer.id }).update({ slot_taken_notified_at: null, updated_at: now }); } catch { /* best-effort release */ }
  }
  return { sent: false, alreadyNotified: false, markRead: false };
}

function assertLockedRowMovable(row, snap, customerId, technicianId) {
  if (!visitMatchesOfferSnapshot(row, snap, customerId) || !rowEligibleForMove(row)
    || row.is_recurring !== true || row.is_callback || String(row.technician_id || '') !== String(technicianId)) {
    throw guardError('VISIT_CHANGED');
  }
}

async function assertNoCompetingActivityUnderLock(trx, { offer, row, lockedOffer, phoneKey, smsLogId, repliedAt, now, deps }) {
  const coVisit = await trx('scheduled_services').where({ customer_id: offer.customer_id, scheduled_date: dateOnlyString(row.scheduled_date) })
    .whereNot({ id: offer.scheduled_service_id }).where((q) => q.whereNull('status').orWhereNotIn('status', NOT_A_ROUTE_STOP_STATUSES))
    .where(bookedVisitOrLiveHold).first('id');
  if (coVisit) throw guardError('VISIT_CHANGED');
  if (await hasNewerOutboundOnLine(trx, { phoneKey, wavesLine: lockedOffer.waves_line, sentAt: lockedOffer.sent_at, providerMessageId: lockedOffer.provider_message_id })) {
    throw guardError('NEWER_OUTBOUND');
  }
  if (await hasNewerConversationMessage(trx, { phoneKey, wavesLine: lockedOffer.waves_line, repliedAt, smsLogId })) {
    throw guardError('NEWER_OUTBOUND');
  }
  const moved = await trx('reschedule_log').where({ scheduled_service_id: offer.scheduled_service_id }).where('created_at', '>', lockedOffer.sent_at).first('id');
  if (moved) throw guardError('VISIT_CHANGED');
  const fences = deps.fences || require('./call-reschedule-apply');
  if (await fences.openPortalRequest(trx, offer.customer_id, offer.scheduled_service_id)) throw guardError('VISIT_CHANGED');
  if (await fences.pendingSmsOffer(trx, offer.customer_id, offer.scheduled_service_id, now)) throw guardError('VISIT_CHANGED');
}

function buildAutofillMoveGuard({ campaign, offer, snap, phoneKey, smsLogId, messageSid, repliedAt, now, deps = {} }) {
  return async ({ trx }) => {
    const camp = await trx('cancel_autofill_campaigns').where({ id: campaign.id }).forUpdate().first('id', 'status', 'expires_at', 'cancelled_service_id', 'cancel_generation');
    if (!camp || camp.status !== 'open' || new Date(camp.expires_at) <= now) throw guardError('SLOT_TAKEN');
    const cancelled = await trx('scheduled_services').where({ id: camp.cancelled_service_id }).forUpdate().first('status');
    if (!cancelled || cancelled.status !== 'cancelled') throw guardError('SLOT_TAKEN');
    if ((await (deps.countRestorations || countRestorations)(trx, camp.cancelled_service_id)) !== Number(camp.cancel_generation || 0)) throw guardError('SLOT_TAKEN');
    const lockedOffer = await trx('cancel_autofill_offers').where({ id: offer.id }).forUpdate().first('id', 'status', 'sent_at', 'waves_line', 'provider_message_id');
    if (!lockedOffer || lockedOffer.status !== 'sent') throw guardError('OFFER_CLOSED');

    const svcCols = [
      'scheduled_date', 'window_start', 'window_end', 'status', 'customer_id', 'visit_id', 'technician_id',
      'service_type', 'recurring_pattern', 'is_recurring', 'is_callback',
      'auto_dispatch_locked', 'auto_dispatch_excluded', 'source_action', 'customer_confirmed', ...heldColumn(),
    ];
    const row = await trx('scheduled_services').where({ id: offer.scheduled_service_id }).forUpdate().first(...svcCols);
    assertLockedRowMovable(row, snap, offer.customer_id, campaign.technician_id);
    if (!(await loadAuthorizedCustomer(trx, offer.customer_id, phoneKey))) throw guardError('VISIT_CHANGED');
    await assertNoCompetingActivityUnderLock(trx, { offer, row, lockedOffer, phoneKey, smsLogId, repliedAt, now, deps });

    await trx('cancel_autofill_campaigns').where({ id: campaign.id })
      .update({ status: 'claimed', claimed_by_offer_id: offer.id, claimed_at: now, updated_at: now });
    await trx('cancel_autofill_offers').where({ id: offer.id })
      .update({ status: 'accepted', replied_sms_log_id: smsLogId || null, replied_message_sid: messageSid || null, closed_at: now, closed_reason: 'accepted_effects_pending', updated_at: now });
    await trx('cancel_autofill_offers').where({ campaign_id: campaign.id }).whereNot({ id: offer.id })
      .whereIn('status', ['pending_send', 'sending', 'sent'])
      .update({ status: 'slot_taken', closed_at: now, closed_reason: 'claimed_by_other', updated_at: now });
  };
}

function buildReminderSyncOptions({ offeredDate, offeredStart, previousDate, fromPhone, customer, svc, notify }) {
  const expectSchedule = { date: offeredDate, windowStart: offeredStart };
  if (!notify) return { expectSchedule, sendNotification: false, keepPendingConfirmation: true };
  const holderE164 = liveAccountHolderPhoneE164(fromPhone, customer?.phone ?? svc.customer_phone);
  return {
    expectSchedule, timePromise: 'set_time', previousDate,
    customerInitiated: Boolean(holderE164), customerInitiatedPhone: holderE164,
  };
}

async function runPostMoveEffects({ dbh, offerId, svc, offeredDate, offeredStart, offeredEnd, previousDate, fromPhone, customer, notify = true, now = new Date(), deps = {} }) {
  let selfBookingOk = true;
  try {
    await dbh.raw(
      `UPDATE self_booked_appointments sb SET date = ?::date, start_time = ?, end_time = ?, technician_id = s.technician_id, updated_at = now()
         FROM scheduled_services s
        WHERE s.id = ? AND sb.id = s.self_booking_id AND s.scheduled_date = ?::date AND to_char(s.window_start, 'HH24:MI') = ?`,
      [offeredDate, offeredStart, offeredEnd, svc.id, offeredDate, offeredStart],
    );
  } catch (err) {
    selfBookingOk = false;
    logger.warn(`[cancel-autofill] self-booking sync failed for ${svc.id}: ${errorCode(err)}`);
  }

  let reminderSynced = false;
  const reminderOpts = buildReminderSyncOptions({ offeredDate, offeredStart, previousDate, fromPhone, customer, svc, notify });
  try {
    reminderSynced = Boolean(await (deps.reminders || require('./appointment-reminders')).handleReschedule(svc.id, `${offeredDate}T${offeredStart}`, reminderOpts));
  } catch (err) { logger.warn(`[cancel-autofill] reminder sync failed for ${svc.id}: ${errorCode(err)}`); }

  try {
    await (deps.emitDispatchJobUpdate || require('./dispatch-assignment').emitDispatchJobUpdate)({ jobId: svc.id, actorId: null });
  } catch (err) { logger.warn(`[cancel-autofill] board broadcast failed for ${svc.id}: ${errorCode(err)}`); }

  const done = selfBookingOk && reminderSynced;
  if (done && offerId) {
    try { await dbh('cancel_autofill_offers').where({ id: offerId, status: 'accepted' }).update({ closed_reason: 'accepted', updated_at: now }); } catch { /* retried on next sweep */ }
  }
  return done;
}

async function finishPendingAutofillMoveEffects({ now = new Date(), dbh = db, deps = {} } = {}) {
  let finished = 0;
  try {
    const minCutoff = new Date(now.getTime() - EFFECTS_MIN_AGE_MS);
    const maxCutoff = new Date(now.getTime() - EFFECTS_LOOKBACK_MS);
    const rows = await dbh('cancel_autofill_offers')
      .where({ status: 'accepted', closed_reason: 'accepted_effects_pending' })
      .where('updated_at', '<=', minCutoff).where('updated_at', '>=', maxCutoff)
      .orderBy('updated_at', 'asc').limit(20)
      .select('id', 'scheduled_service_id', 'offered_date', 'offered_start', 'offered_end', 'from_date');
    for (const row of rows) {
      const ok = await runPostMoveEffects({
        dbh, offerId: row.id, svc: { id: row.scheduled_service_id },
        offeredDate: dateOnlyString(row.offered_date), offeredStart: hhmm(row.offered_start), offeredEnd: hhmm(row.offered_end),
        previousDate: dateOnlyString(row.from_date), fromPhone: null, customer: null, notify: false, now, deps,
      });
      if (ok) finished += 1;
    }
  } catch (err) { logger.warn(`[cancel-autofill] move-effects sweep failed: ${errorCode(err)}`); }
  return finished;
}

function slotMatchesOffer(slot, { offeredStart, maxEndMin, technicianId }) {
  if (!slot || hhmm(slot.start_time) !== offeredStart) return false;
  const endMin = parseHHMM(hhmm(slot.end_time));
  if (endMin == null || (maxEndMin != null && endMin > maxEndMin)) return false;
  if (slot.technician_id != null && String(slot.technician_id) !== String(technicianId)) return false;
  return true;
}

async function verifyClaimAvailability({ dbh, page, svc, campaign, offer, now, deps }) {
  const offeredDate = dateOnlyString(offer.offered_date);
  const offeredStart = hhmm(offer.offered_start);
  const offeredEnd = hhmm(offer.offered_end);
  const maxEndMin = parseHHMM(hhmm(campaign.slot_end) || offeredEnd);
  const config = await (deps.loadBookingConfig || require('../routes/booking')._internals.loadBookingConfig)();
  const range = page.bookingRange(config, now);
  if (offeredDate < range.rangeFrom || offeredDate > range.rangeTo) return { open: false, offeredDate, offeredStart, offeredEnd };
  const availability = await page.buildAvailabilityForService(svc, { rangeFrom: offeredDate, rangeTo: offeredDate, config, singleMove: true });
  const day = availability?.days?.find((d) => d.date === offeredDate);
  const matchedSlot = day?.slots?.find((s) => slotMatchesOffer(s, { offeredStart, maxEndMin, technicianId: campaign.technician_id }));
  if (!matchedSlot) return { open: false, offeredDate, offeredStart, offeredEnd };
  const resolvedEnd = hhmm(matchedSlot.end_time) || offeredEnd;
  const workable = await (deps.isSlotWorkableAndOpen || isSlotWorkableAndOpen)(dbh, {
    technicianId: campaign.technician_id, slotDate: offeredDate, startMin: parseHHMM(offeredStart), endMin: parseHHMM(resolvedEnd), now, deps,
  });
  return { open: Boolean(workable?.ok), offeredDate, offeredStart, offeredEnd: resolvedEnd };
}

async function handleClaimError(err, { dbh, offer, fromPhone, customer, smsLogId, messageSid, now, deps }) {
  const e = err || {};
  const reason = e.code === 'CANCEL_AUTOFILL_REFUSED' ? e.refusal : e.code;
  if (reason === 'OFFER_CLOSED') {
    const latest = await dbh('cancel_autofill_offers').where({ id: offer.id }).first('status').catch(() => null);
    if (latest && latest.status === 'accepted') return { handled: true, outcome: 'duplicate', markRead: true };
  }
  if (SLOT_TAKEN_ERROR_CODES.has(reason)) {
    await dbh('cancel_autofill_offers').where({ id: offer.id, status: 'sent' })
      .update({ status: 'slot_taken', closed_at: now, closed_reason: reason, updated_at: now }).catch(() => {});
    const replyRes = await sendSlotTakenReplyOnce(dbh, offer, { fromPhone, customer, smsLogId, messageSid, now, deps });
    return { handled: true, outcome: 'slot_taken', markRead: replyRes.markRead };
  }
  if (e.code === 'CANCEL_AUTOFILL_REFUSED' || e.statusCode === 409 || e.isOperational) return { handled: false, reason: reason || 'refused' };
  throw err;
}

function buildRebookOptions({ campaign, offer, svc, snap, slotCheck, eligible, phoneKey, smsLogId, messageSid, repliedAt, now, deps }) {
  const notice = deps.notice || require('./scheduling/self-serve-notice');
  const beforeMove = async () => {
    if (!eligible.missed && notice.visitInsideMoveNoticeWindow(svc)) throw guardError('VISIT_CHANGED');
    if (notice.violatesSelfServeNotice({ date: slotCheck.offeredDate, startTime: slotCheck.offeredStart })) throw guardError('SLOT_TAKEN');
  };
  return {
    technicianId: campaign.technician_id, seriesPolicy: 'single', capacityPlacement: true, travelGap: true,
    sourceSurface: 'sms_reply', operationKey: `cancel_autofill:${offer.id}`, beforeMove,
    moveGuard: buildAutofillMoveGuard({ campaign, offer, snap, phoneKey, smsLogId, messageSid, repliedAt, now, deps }),
    expect: {
      scheduled_date: snap.date, window_start: svc.window_start || null, window_end: svc.window_end || null,
      status: svc.status, customer_id: svc.customer_id, visit_id: svc.visit_id || null,
    },
  };
}

async function executeAutofillClaim({ dbh, campaign, offer, customer, fromPhone, phoneKey, smsLogId, messageSid, repliedAt, now, deps }) {
  const snap = parseOfferSnapshot(offer.visit_snapshot);
  const page = deps.reschedulePublic || require('../routes/reschedule-public')._internals;
  const svc = await page.loadById(offer.scheduled_service_id, dbh);
  const sameTech = svc && String(svc.technician_id || '') === String(campaign.technician_id);
  if (!sameTech || svc.customer_deleted_at || !visitMatchesOfferSnapshot(svc, snap, offer.customer_id)) return { handled: false, reason: 'visit_changed' };
  const eligible = await page.pageEligibility(svc, now, dbh);
  if (!eligible.ok) return { handled: false, reason: 'not_eligible' };

  const slotCheck = await verifyClaimAvailability({ dbh, page, svc, campaign, offer, now, deps });
  if (!slotCheck.open) {
    await dbh('cancel_autofill_offers').where({ id: offer.id, status: 'sent' })
      .update({ status: 'slot_taken', closed_at: now, closed_reason: 'slot_gone', updated_at: now });
    const replyRes = await sendSlotTakenReplyOnce(dbh, offer, { fromPhone, customer, smsLogId, messageSid, now, deps });
    return { handled: true, outcome: 'slot_taken', markRead: replyRes.markRead };
  }

  const rebookOpts = buildRebookOptions({ campaign, offer, svc, snap, slotCheck, eligible, phoneKey, smsLogId, messageSid, repliedAt, now, deps });
  try {
    await (deps.rebooker || require('./rebooker')).reschedule(
      svc.id, slotCheck.offeredDate, { start: slotCheck.offeredStart, end: slotCheck.offeredEnd }, 'customer_request', 'customer_sms', rebookOpts,
    );
  } catch (err) {
    return handleClaimError(err, { dbh, offer, fromPhone, customer, smsLogId, messageSid, now, deps });
  }

  const confirmed = await dbh('cancel_autofill_offers').where({ id: offer.id, status: 'accepted' }).first('id');
  if (!confirmed) return { handled: false, reason: 'guard_not_run' };
  await runPostMoveEffects({ dbh, offerId: offer.id, svc, ...slotCheck, previousDate: snap.date, fromPhone, customer, notify: true, now, deps });
  return { handled: true, outcome: 'moved', campaignId: campaign.id, offerId: offer.id };
}

function classifyClosedOffer(offer, campaign, now) {
  const campOpen = Boolean(campaign && campaign.status === 'open' && new Date(campaign.expires_at) > now);
  if (offer.status === 'sent' && campOpen) return null;
  const expired = !campaign || (campaign.status !== 'claimed' && (offer.status === 'expired' || offer.status === 'cancelled' || !campOpen));
  return { expired };
}

async function resolveEligibleReplyContext({ dbh, phoneKey, toLine, messageSid, repliedAt, now }) {
  const cutoff = new Date(now.getTime() - REPLY_LOOKBACK_HOURS * 3600000);
  const replyTs = repliedAt || now;
  const offer = await dbh('cancel_autofill_offers as o').join('cancel_autofill_campaigns as c', 'c.id', 'o.campaign_id')
    .where({ 'o.phone_last10': phoneKey, 'o.waves_line': toLine })
    .where('o.sent_at', '<=', replyTs)
    .where((q) => q
      .where((openQ) => openQ.where('o.status', 'sent').where('c.status', 'open').where('c.expires_at', '>', now))
      .orWhere((closedQ) => closedQ.whereIn('o.status', ['sent', 'accepted', 'slot_taken', 'expired', 'cancelled']).where('o.sent_at', '>=', cutoff)))
    .orderBy('o.sent_at', 'desc').first('o.*');
  if (!offer) return { status: 'ignore' };
  if (messageSid && offer.replied_message_sid === messageSid) return { status: 'duplicate' };
  if (offer.status === 'accepted') return { status: 'ignore' };
  const customer = await loadAuthorizedCustomer(dbh, offer.customer_id, phoneKey);
  if (!customer) return { status: 'ignore' };
  const newer = await hasNewerOutboundOnLine(dbh, {
    phoneKey, wavesLine: offer.waves_line, sentAt: offer.sent_at, providerMessageId: offer.provider_message_id,
  });
  return newer ? { status: 'ignore' } : { status: 'ok', offer, customer };
}

async function reserveCancelAutofillReply(opts) {
  const { fromPhone, toPhone, body, messageSid, smsLogId, repliedAt, now = new Date(), dbh = db } = opts || {};
  if (!featureGates.cancelAutofillSmsLive?.() || parseCancelAutofillIntent(body) !== 'accept') return { matched: false };
  const phoneKey = phoneLast10(fromPhone);
  const toLine = phoneLast10(toPhone);
  if (!phoneKey || !toLine) return { matched: false };
  try {
    const ctx = await resolveEligibleReplyContext({ dbh, phoneKey, toLine, messageSid, repliedAt, now });
    if (ctx.status === 'duplicate') return { matched: true, duplicate: true };
    if (ctx.status !== 'ok') return { matched: false };
    return {
      matched: true, duplicate: false,
      context: { offer: ctx.offer, customer: ctx.customer, phoneKey, smsLogId, messageSid, repliedAt: repliedAt || now, now, dbh },
    };
  } catch (err) {
    logger.warn(`[cancel-autofill] reply reservation failed: ${errorCode(err)}`);
    return { matched: false };
  }
}

async function processReservedAutofillReply({ offer, customer, fromPhone, phoneKey, smsLogId, messageSid, repliedAt, now = new Date(), dbh = db, deps = {} }) {
  try {
    const campaign = await dbh('cancel_autofill_campaigns').where({ id: offer.campaign_id }).first();
    const closed = classifyClosedOffer(offer, campaign, now);
    if (closed) {
      if (offer.status === 'sent') {
        const nextStatus = closed.expired ? 'expired' : 'slot_taken';
        await dbh('cancel_autofill_offers').where({ id: offer.id, status: 'sent' })
          .update({ status: nextStatus, closed_at: now, closed_reason: nextStatus, updated_at: now });
      }
      const replyRes = await sendSlotTakenReplyOnce(dbh, offer, { fromPhone, customer, smsLogId, messageSid, expired: closed.expired, now, deps });
      return { handled: true, outcome: 'slot_taken', markRead: replyRes.markRead };
    }
    return await executeAutofillClaim({ dbh, campaign, offer, customer, fromPhone, phoneKey, smsLogId, messageSid, repliedAt: repliedAt || now, now, deps });
  } catch (err) {
    logger.warn(`[cancel-autofill] reply handler failed: ${errorCode(err)}`);
    return { handled: false };
  }
}

async function handleCancelAutofillReply(opts) {
  const reserved = await reserveCancelAutofillReply(opts);
  if (!reserved.matched) return { handled: false };
  if (reserved.duplicate) return { handled: true, outcome: 'duplicate' };
  return processReservedAutofillReply({ ...reserved.context, fromPhone: opts.fromPhone, deps: opts.deps || {} });
}

module.exports = {
  parseCancelAutofillIntent, buildSlotTakenMessage, reserveCancelAutofillReply,
  processReservedAutofillReply, handleCancelAutofillReply, finishPendingAutofillMoveEffects,
};
