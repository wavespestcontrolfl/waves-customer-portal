'use strict';
/**
 * Cancellation autofill live SMS delivery & 8 AM–8 PM ET drain (PR 2b,
 * GATE_CANCEL_AUTOFILL_SMS='live'). PII: never logs phones, names, or bodies.
 */
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { etDateString, dateOnlyString, parseETDateTime } = require('../utils/datetime-et');
const { toE164 } = require('../utils/phone');
const { parseHHMM } = require('./scheduling/window-rules');
const { isWithinSendWindowET } = require('./messaging/send-window');
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { heldColumn } = require('./visit-hold');
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const { bookedVisitOrLiveHold } = require('./scheduling/reservation-occupancy');
const { countRestorations } = require('./cancel-generation-fence');
const { getAppointmentContacts } = require('./customer-contact');
const { propertyTextsEnforced, loadVisitProperties, overlayPropertyPrefs } = require('./property-notification-prefs');
const {
  MAX_AUTOFILL_SMS_PER_DAY, MASS_CANCEL_WINDOW_MINUTES, errorCode, phoneLast10, rowEligibleForMove,
  visitMatchesOfferSnapshot, isMassOrSeriesCancel, buildOfferMessage, lockAutofillKeys, isSlotWorkableAndOpen,
} = require('./cancel-autofill');

const ABANDONED_SENDING_MS = 15 * 60000;

function visitMatchesSnapshot(visit, offer, technicianId) {
  if (!rowEligibleForMove(visit) || visit.is_recurring !== true || visit.is_callback) return false;
  return String(visit.technician_id || '') === String(technicianId)
    && visitMatchesOfferSnapshot(visit, offer.visit_snapshot, offer.customer_id);
}

async function resolveWavesLine(conn, sendResult) {
  if (sendResult?.channel === 'push' || sendResult?.provider === 'push') return null;
  const direct = sendResult?.from || sendResult?.fromNumber;
  if (direct) {
    const key = phoneLast10(direct);
    if (key) return key;
  }
  if (sendResult?.providerMessageId) {
    const row = await excludeUnresolvedSendReservations(conn('sms_log').where({ twilio_sid: sendResult.providerMessageId })).first('from_phone').catch(() => null);
    return phoneLast10(row?.from_phone);
  }
  return null;
}

async function markOfferClosed(conn, offerId, status, reason, now) {
  await conn('cancel_autofill_offers').where({ id: offerId }).whereIn('status', ['pending_send', 'sending'])
    .update({ status, closed_at: now, closed_reason: String(reason || status).slice(0, 60), updated_at: now });
}

async function expireCampaignAndPendingOffers(conn, campaignId, reason, now) {
  const tag = String(reason || 'expired').slice(0, 60);
  await conn('cancel_autofill_campaigns').where({ id: campaignId, status: 'open' }).update({ status: 'expired', skip_reason: tag, updated_at: now });
  await conn('cancel_autofill_offers').where({ campaign_id: campaignId }).whereIn('status', ['pending_send', 'sending', 'sent', 'shadow'])
    .update({ status: 'expired', closed_at: now, closed_reason: tag, updated_at: now });
}

async function expireStaleCampaigns(conn, now = new Date()) {
  const abandonedCutoff = new Date(now.getTime() - ABANDONED_SENDING_MS);
  await conn('cancel_autofill_offers').where({ status: 'sending' }).where('updated_at', '<=', abandonedCutoff)
    .update({ status: 'uncertain', sent_at: conn.raw('COALESCE(sent_at, updated_at)'), closed_at: now, closed_reason: 'abandoned_send', updated_at: now });
  const stale = await conn('cancel_autofill_campaigns as c')
    .leftJoin('scheduled_services as s', 's.id', 'c.cancelled_service_id')
    .where('c.status', 'open')
    .where((q) => q.where('c.expires_at', '<=', now).orWhereRaw("COALESCE(s.status, '') <> 'cancelled'"))
    .select('c.id');
  const ids = stale.map((r) => r.id).filter(Boolean);
  if (ids.length) {
    await conn('cancel_autofill_campaigns').whereIn('id', ids).where('status', 'open').update({ status: 'expired', updated_at: now });
    await conn('cancel_autofill_offers').whereIn('campaign_id', ids).whereIn('status', ['pending_send', 'sending', 'sent', 'shadow'])
      .update({ status: 'expired', closed_at: now, closed_reason: 'expired', updated_at: now });
  }
  await conn('cancel_autofill_offers').whereIn('status', ['pending_send', 'sending', 'sent', 'shadow'])
    .whereIn('campaign_id', conn('cancel_autofill_campaigns').whereNot('status', 'open').select('id'))
    .update({ status: 'expired', closed_at: now, closed_reason: 'campaign_closed', updated_at: now });
  return ids.length;
}

async function claimOfferForSend(conn, offer, campaign, now) {
  const today = etDateString(now);
  const todayStartET = parseETDateTime(`${today}T00:00`);
  return conn.transaction(async (trx) => {
    await lockAutofillKeys(trx, [`camp:${campaign.id}`, `daily_cap:${today}`, `offer:${offer.id}`]);
    const freshCamp = await trx('cancel_autofill_campaigns').where({ id: campaign.id }).first('id', 'status', 'expires_at');
    if (!freshCamp || freshCamp.status !== 'open' || new Date(freshCamp.expires_at) <= now) return { claimed: false, reason: 'campaign_closed' };
    const countRow = await trx('cancel_autofill_offers')
      .where((q) => q.where('sent_at', '>=', todayStartET).orWhere((s) => s.where('status', 'sending').where('updated_at', '>=', todayStartET)))
      .count('id as cnt').first();
    if (Number(countRow?.cnt) >= MAX_AUTOFILL_SMS_PER_DAY) return { claimed: false, reason: 'daily_cap_reached' };
    const updated = await trx('cancel_autofill_offers').where({ id: offer.id, status: 'pending_send' })
      .update({ status: 'sending', updated_at: now }).returning('id');
    return updated.length ? { claimed: true } : { claimed: false, reason: 'already_claimed' };
  });
}

async function hasOvernightBlocker(conn, offer, visit, now) {
  const coVisit = await conn('scheduled_services').where({ customer_id: offer.customer_id, scheduled_date: dateOnlyString(visit.scheduled_date) })
    .whereNot({ id: offer.scheduled_service_id }).where((q) => q.whereNull('status').orWhereNotIn('status', NOT_A_ROUTE_STOP_STATUSES))
    .where(bookedVisitOrLiveHold).first('id');
  if (coVisit) return 'visit_changed';
  const competing = await conn('sms_offers').where({ phone_last10: offer.phone_last10, status: 'open' }).where('expires_at', '>', now).first('id');
  return competing ? 'competing_offer' : null;
}

async function hasLiveContactPermission(conn, offer, visit, deps) {
  const prefRow = await conn('notification_prefs').where({ customer_id: offer.customer_id }).first('sms_enabled', 'appointment_notify_primary', 'service_reminder_24h');
  const propMap = propertyTextsEnforced()
    ? await (deps.loadVisitProperties || loadVisitProperties)(conn, [{ id: visit.id, customer_id: visit.customer_id, property_id: visit.property_id }])
    : new Map();
  const bundle = propMap.get(visit.id);
  const effectivePrefs = bundle ? overlayPropertyPrefs(bundle.property, bundle.row, prefRow || {}) : (prefRow || {});
  if (effectivePrefs.sms_enabled === false || effectivePrefs.service_reminder_24h === false) return false;
  return getAppointmentContacts(visit, effectivePrefs).some((c) => c.role === 'primary');
}

async function cancelledVisitStillValidForCampaign(conn, campaign, now, deps) {
  const cancelled = await conn('scheduled_services').where({ id: campaign.cancelled_service_id })
    .first('id', 'status', 'customer_id', 'technician_id', 'scheduled_date');
  if (!cancelled || cancelled.status !== 'cancelled') return { ok: false, reason: 'cancelled_visit_restored' };
  const expectedGen = Number(campaign.cancel_generation || 0);
  if ((await (deps.countRestorations || countRestorations)(conn, campaign.cancelled_service_id)) !== expectedGen) {
    return { ok: false, reason: 'cancelled_visit_restored' };
  }
  if (await (deps.isMassOrSeriesCancel || isMassOrSeriesCancel)(conn, cancelled, now, { expectedGeneration: expectedGen, deps })) {
    return { ok: false, reason: 'mass_or_series_cancel' };
  }
  return { ok: true };
}

async function validateOfferBeforeSend(conn, offer, campaign, { now, deps }) {
  const cancelCheck = await cancelledVisitStillValidForCampaign(conn, campaign, now, deps);
  if (!cancelCheck.ok) {
    await expireCampaignAndPendingOffers(conn, campaign.id, cancelCheck.reason, now);
    return cancelCheck;
  }
  const visit = await conn('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id')
    .where('s.id', offer.scheduled_service_id)
    .first('s.id', 's.customer_id', 's.property_id', 's.technician_id', 's.scheduled_date', 's.window_start', 's.window_end',
      's.status', 's.visit_id', 's.service_type', 's.recurring_pattern', 's.is_recurring', 's.is_callback',
      's.auto_dispatch_locked', 's.auto_dispatch_excluded', 's.source_action', 's.customer_confirmed',
      'c.first_name', 'c.last_name', 'c.phone', 'c.active as customer_active', 'c.deleted_at as customer_deleted_at', ...heldColumn('s.'));
  if (!visitMatchesSnapshot(visit, offer, campaign.technician_id) || phoneLast10(visit.phone) !== offer.phone_last10) {
    await markOfferClosed(conn, offer.id, 'expired', 'visit_changed', now);
    return { ok: false, reason: 'visit_changed' };
  }
  const overnight = await hasOvernightBlocker(conn, offer, visit, now);
  if (overnight) {
    await markOfferClosed(conn, offer.id, 'expired', overnight, now);
    return { ok: false, reason: overnight };
  }
  if (!(await hasLiveContactPermission(conn, offer, visit, deps))) {
    await markOfferClosed(conn, offer.id, 'blocked', 'prefs_opted_out', now);
    return { ok: false, reason: 'prefs_opted_out' };
  }
  const slotDate = dateOnlyString(campaign.slot_date);
  const workable = await (deps.isSlotWorkableAndOpen || isSlotWorkableAndOpen)(conn, {
    technicianId: campaign.technician_id, slotDate, startMin: parseHHMM(campaign.slot_start), endMin: parseHHMM(campaign.slot_end), now, deps,
  });
  if (!workable.ok) {
    await expireCampaignAndPendingOffers(conn, campaign.id, workable.reason, now);
    return { ok: false, reason: workable.reason };
  }
  const stillOwned = await conn('cancel_autofill_offers as o').join('cancel_autofill_campaigns as c', 'c.id', 'o.campaign_id')
    .where({ 'o.id': offer.id, 'o.status': 'sending', 'c.status': 'open' }).where('c.expires_at', '>', now).first('o.id');
  if (!stillOwned) return { ok: false, reason: 'campaign_closed' };
  return { ok: true, visit, slotDate };
}

async function verifyOfferStillOwnedAtDispatch(conn, offer, campaign, deps) {
  const checkNow = new Date();
  const owned = await conn('cancel_autofill_offers as o').join('cancel_autofill_campaigns as c', 'c.id', 'o.campaign_id')
    .where({ 'o.id': offer.id, 'o.status': 'sending', 'c.status': 'open' }).where('c.expires_at', '>', checkNow).first('o.id');
  if (!owned) return { ok: false, code: 'CAMPAIGN_CLOSED', reason: 'Campaign or offer no longer owned before dispatch' };
  const cancelled = await conn('scheduled_services').where({ id: campaign.cancelled_service_id }).first('status');
  if (!cancelled || cancelled.status !== 'cancelled') return { ok: false, code: 'CANCELLED_VISIT_RESTORED', reason: 'Cancelled visit was restored before dispatch' };
  const gen = await (deps.countRestorations || countRestorations)(conn, campaign.cancelled_service_id);
  if (gen !== Number(campaign.cancel_generation || 0)) return { ok: false, code: 'CANCELLED_VISIT_RESTORED', reason: 'Cancellation generation changed before dispatch' };
  const visit = await conn('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id')
    .where('s.id', offer.scheduled_service_id)
    .first('s.id', 's.customer_id', 's.property_id', 's.technician_id', 's.scheduled_date', 's.window_start', 's.window_end',
      's.status', 's.visit_id', 's.service_type', 's.recurring_pattern', 's.is_recurring', 's.is_callback',
      's.auto_dispatch_locked', 's.auto_dispatch_excluded', 's.source_action', 's.customer_confirmed',
      'c.first_name', 'c.last_name', 'c.phone', 'c.active as customer_active', 'c.deleted_at as customer_deleted_at', ...heldColumn('s.'));
  if (!visitMatchesSnapshot(visit, offer, campaign.technician_id) || phoneLast10(visit.phone) !== offer.phone_last10) {
    return { ok: false, code: 'VISIT_CHANGED', reason: 'Offered visit or phone changed before dispatch' };
  }
  if (!(await hasLiveContactPermission(conn, offer, visit, deps))) {
    return { ok: false, code: 'PREFS_OPTED_OUT', reason: 'Customer opted out before dispatch' };
  }
  return { ok: true };
}

async function recordSendOutcome(conn, offer, res, now) {
  const outcome = res || {};
  const code = outcome.code || 'send_failed';
  const certainty = classifyDeliveryCertainty(outcome);
  if (certainty === 'sent') {
    const wavesLine = await resolveWavesLine(conn, outcome);
    const sentAt = outcome.sentAt ? new Date(outcome.sentAt) : now;
    if (!wavesLine) {
      const isPush = outcome.channel === 'push' || outcome.provider === 'push';
      if (isPush) {
        await markOfferClosed(conn, offer.id, 'blocked', 'non_sms_channel', now);
        return { sent: false, status: 'blocked', reason: 'non_sms_channel' };
      }
      await conn('cancel_autofill_offers').where({ id: offer.id }).update({
        status: conn.raw("CASE WHEN status = 'sending' THEN 'uncertain' ELSE status END"),
        sent_at: sentAt, provider_message_id: outcome.providerMessageId || null,
        closed_at: conn.raw('COALESCE(closed_at, ?)', [now]), closed_reason: 'sender_line_unknown', updated_at: now,
      });
      return { sent: false, status: 'uncertain', reason: 'sender_line_unknown' };
    }
    await conn('cancel_autofill_offers').where({ id: offer.id }).update({
      status: conn.raw("CASE WHEN status = 'sending' THEN 'sent' ELSE status END"),
      sent_at: sentAt, provider_message_id: outcome.providerMessageId || null, waves_line: wavesLine, updated_at: now,
    });
    return { sent: true, status: 'sent', wavesLine };
  }
  if (certainty === 'not_sent' && code === 'QUIET_HOURS_HOLD' && outcome.deferred === true) {
    await conn('cancel_autofill_offers').where({ id: offer.id, status: 'sending' }).update({ status: 'pending_send', updated_at: now });
    return { sent: false, status: 'pending_send', reason: code };
  }
  if (certainty === 'unknown') {
    await conn('cancel_autofill_offers').where({ id: offer.id }).update({
      status: conn.raw("CASE WHEN status = 'sending' THEN 'uncertain' ELSE status END"),
      sent_at: conn.raw('COALESCE(sent_at, ?)', [now]), closed_at: conn.raw('COALESCE(closed_at, ?)', [now]),
      closed_reason: conn.raw('COALESCE(closed_reason, ?)', [String(code).slice(0, 60)]), updated_at: now,
    });
    return { sent: false, status: 'uncertain', reason: code };
  }
  const nextStatus = outcome.blocked ? 'blocked' : 'failed';
  await markOfferClosed(conn, offer.id, nextStatus, code, now);
  return { sent: false, status: nextStatus, reason: code };
}

async function sendOneAutofillOffer(conn, offer, campaign, { now = new Date(), deps = {} } = {}) {
  if (!featureGates.cancelAutofillSmsLive?.()) return { sent: false, reason: 'gate_not_live' };
  if (!(deps.isWithinSendWindowET || isWithinSendWindowET)(now)) return { sent: false, reason: 'outside_send_window' };
  const claim = await claimOfferForSend(conn, offer, campaign, now);
  if (!claim.claimed) return { sent: false, reason: claim.reason };
  try {
    const check = await validateOfferBeforeSend(conn, offer, campaign, { now, deps });
    if (!check.ok) return { sent: false, reason: check.reason };
    const body = buildOfferMessage({
      firstName: check.visit.first_name, serviceType: check.visit.service_type,
      slotDate: check.slotDate, slotStart: campaign.slot_start, fromDate: dateOnlyString(offer.from_date),
    });
    const res = await (deps.sendCustomerMessage || sendCustomerMessage)({
      channel: 'sms', audience: 'customer', purpose: 'appointment',
      to: toE164(check.visit.phone) || `+1${offer.phone_last10}`, customerId: offer.customer_id,
      appointmentId: offer.scheduled_service_id, identityTrustLevel: 'service_contact_authorized',
      entryPoint: 'cancel_autofill_offer', body, enforceMoveHold: true,
      providerPreSendCheck: ({ dbi, database } = {}) => verifyOfferStillOwnedAtDispatch(dbi || database || conn, offer, campaign, deps),
      metadata: { original_message_type: 'cancel_autofill_offer', cancelAutofillCampaignId: campaign.id, cancelAutofillOfferId: offer.id },
    });
    return recordSendOutcome(conn, offer, res, now);
  } catch (err) {
    if (err?.providerOutcome) return recordSendOutcome(conn, offer, err.providerOutcome, now);
    logger.warn(`[cancel-autofill] send failed for offer ${offer.id}: ${errorCode(err)}`);
    await markOfferClosed(conn, offer.id, 'failed', errorCode(err), now).catch(() => {});
    return { sent: false, status: 'failed', reason: errorCode(err) };
  }
}

async function dispatchLiveCampaignOffers(conn, campaign, offers, { now = new Date(), deps = {} } = {}) {
  if (!featureGates.cancelAutofillSmsLive?.() || !(deps.isWithinSendWindowET || isWithinSendWindowET)(now)) return { sent: 0, deferred: offers.length };
  let sent = 0;
  let deferred = 0;
  for (const offer of offers) {
    const out = await sendOneAutofillOffer(conn, offer, campaign, { now, deps });
    if (out.sent) sent += 1;
    else if (out.status === 'pending_send' || out.reason === 'outside_send_window') deferred += 1;
    if (out.reason === 'daily_cap_reached' || out.reason === 'cancelled_visit_restored' || out.reason === 'campaign_closed') break;
  }
  return { sent, deferred };
}

async function drainPendingCancelAutofillOffers({ conn = db, now = new Date(), deps = {} } = {}) {
  try {
    const expired = await expireStaleCampaigns(conn, now);
    if (!featureGates.cancelAutofillSmsLive?.()) return { expired, sent: 0, skipped: 'not_live' };
    if (!(deps.isWithinSendWindowET || isWithinSendWindowET)(now)) return { expired, sent: 0, skipped: 'outside_send_window' };
    const burstCutoff = new Date(now.getTime() - MASS_CANCEL_WINDOW_MINUTES * 60000);
    const pending = await conn('cancel_autofill_offers as o').join('cancel_autofill_campaigns as c', 'c.id', 'o.campaign_id')
      .where({ 'o.status': 'pending_send', 'c.status': 'open', 'c.mode': 'live' }).where('c.expires_at', '>', now)
      .where('c.created_at', '<=', burstCutoff)
      .orderBy('o.created_at', 'asc').limit(MAX_AUTOFILL_SMS_PER_DAY * 2)
      .select('o.*', 'c.cancelled_service_id', 'c.cancel_generation', 'c.technician_id', 'c.slot_date', 'c.slot_start', 'c.slot_end', 'c.slot_duration_min', 'c.status as campaign_status', 'c.expires_at');
    let sent = 0;
    for (const row of pending) {
      const campaign = {
        id: row.campaign_id, cancelled_service_id: row.cancelled_service_id, cancel_generation: row.cancel_generation,
        technician_id: row.technician_id, slot_date: row.slot_date, slot_start: row.slot_start, slot_end: row.slot_end,
        slot_duration_min: row.slot_duration_min, status: row.campaign_status, expires_at: row.expires_at,
      };
      const out = await sendOneAutofillOffer(conn, row, campaign, { now, deps });
      if (out.sent) sent += 1;
      if (out.reason === 'daily_cap_reached' || out.reason === 'outside_send_window') break;
    }
    return { expired, sent, scanned: pending.length };
  } catch (err) {
    logger.warn(`[cancel-autofill] drain failed: ${errorCode(err)}`);
    return { expired: 0, sent: 0, error: errorCode(err) };
  }
}

async function runScheduledAutofillDrain() {
  if (!featureGates.cancelAutofillSmsEnabled?.()) return { expired: 0, sent: 0, recovered: 0, skipped: 'gate_off' };
  const recovered = await require('./cancel-autofill-reply').finishPendingAutofillMoveEffects();
  const out = await drainPendingCancelAutofillOffers();
  if (out.sent > 0) logger.info(`[sms-offer-ledger-backfill] sent ${out.sent} cancel autofill offer(s)`);
  return { ...out, recovered };
}

module.exports = { expireStaleCampaigns, sendOneAutofillOffer, dispatchLiveCampaignOffers, drainPendingCancelAutofillOffers, runScheduledAutofillDrain };
