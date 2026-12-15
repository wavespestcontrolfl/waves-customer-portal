'use strict';

/** Unified card-add sweep (8 AM–7:50 PM ET every 10m) & daily 8:17 AM 48h monitor (owner 2026-12-04). */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { ALWAYS_FREE_SERVICE_TYPE_SQL_REGEX, isAlwaysFreeServiceType } = require('./no-cost-visit-types');
const { TERMINAL_STATUSES, isMembershipCustomerRow, notMembershipCustomerSql } = require('./waveguard-existing-services');
const { excludeHeld, rowIsHeld, heldColumn } = require('./visit-hold');
const { SMS_ONLY_FLAGS } = require('./call-triage-flags');
const { previsitCardInviteEligible, BATCH_CAP } = require('./previsit-card-request-sweep');

const OFFICE_REVIEW_SOURCE_ACTIONS = require('./call-booking-source-actions').OFFICE_REVIEW_PENDING_SOURCE_ACTIONS;
const SETTLE_AGE_MINUTES = 3;
const UPDATE_SETTLE_MINUTES = 2;
const LIVE_VISIT_STATUSES = ['pending', 'confirmed'];
const UNDERWAY_VISIT_STATUSES = ['en_route', 'on_site'];
const TCPA_HOLD_REASON_CODES = Object.freeze([...SMS_ONLY_FLAGS, 'implied_consent_non_ani_recipient']);

function etHourOf(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (!Number.isFinite(d.getTime())) return null;
  const rawHour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit' })
    .formatToParts(d).find((p) => p.type === 'hour')?.value;
  return rawHour == null ? null : Number(rawHour) % 24;
}

function isOvernightCreatedVisit(createdAt) {
  const hr = etHourOf(createdAt);
  return hr !== null && (hr < 8 || hr >= 20);
}

function basicVisitSkipReason(visit, { allowUnderway = false } = {}) {
  if (!visit) return 'not_live';
  if (visit.followup_included === true) return 'followup_included';
  const price = visit.estimated_price != null ? Number(visit.estimated_price) : null;
  if (!(price > 0)) return price == null ? 'unpriced_visit' : 'zero_price_visit';
  const status = allowUnderway && UNDERWAY_VISIT_STATUSES.includes(visit.status) ? 'confirmed' : visit.status;
  const base = previsitCardInviteEligible({
    status,
    isCallback: visit.is_callback === true,
    reServiceLabel: isAlwaysFreeServiceType(visit.service_type),
    outboundReviewUncleared: OFFICE_REVIEW_SOURCE_ACTIONS.includes(visit.source_action) && !visit.call_sms_cleared_at,
    cardLinkSentAt: visit.card_link_sent_at || null,
    activePlanMember: isMembershipCustomerRow({
      waveguard_tier: visit.customer_waveguard_tier ?? visit.waveguard_tier,
      monthly_rate: visit.customer_monthly_rate ?? visit.monthly_rate,
    }),
  });
  return base.send ? null : base.reason;
}

function startedVisitVerdict(visit, apptTime, hasSavedCard) {
  if (hasSavedCard === null) return { action: 'skip', reason: 'saved_card_lookup_failed' };
  const apptHourEt = apptTime ? etHourOf(apptTime) : null;
  if (hasSavedCard === false && isOvernightCreatedVisit(visit.created_at) && apptHourEt !== null && apptHourEt < 8) {
    return { action: 'alert_pre8am', reason: 'overnight_visit_started_before_8am' };
  }
  return { action: 'skip', reason: 'visit_started' };
}

function evaluateUnifiedCardCandidate({
  visit, apptTime = null, now = new Date(), sinceDate = null, openConsentHold = false, hasSavedCard = false,
} = {}) {
  const sinceMs = sinceDate ? new Date(sinceDate).getTime() : Number.NaN;
  if (!Number.isFinite(sinceMs)) return { action: 'skip', reason: 'since_cutoff_missing' };
  const createdMs = visit && visit.created_at ? new Date(visit.created_at).getTime() : Number.NaN;
  if (!Number.isFinite(createdMs) || createdMs < sinceMs) return { action: 'skip', reason: 'before_flip_cutoff' };
  if (openConsentHold) return { action: 'skip', reason: 'consent_hold' };
  const isUnderway = Boolean(visit && UNDERWAY_VISIT_STATUSES.includes(visit.status));
  const skipReason = basicVisitSkipReason(visit, { allowUnderway: isUnderway });
  if (skipReason) return { action: 'skip', reason: skipReason };
  if (isUnderway || (apptTime && now.getTime() >= apptTime.getTime())) return startedVisitVerdict(visit, apptTime, hasSavedCard);
  return { action: 'send', reason: 'eligible' };
}

async function hasChargeableSavedCard(dbh, customerId, cache = null) {
  if (!customerId) return false;
  if (cache && cache.has(customerId)) return cache.get(customerId);
  try {
    const saved = await require('./payment-method-consents').findConsentedChargeableCard(customerId, { dbh });
    const hasCard = Boolean(saved);
    if (cache) cache.set(customerId, hasCard);
    return hasCard;
  } catch (err) {
    logger.warn(`[unified-card-add-sweep] saved-card lookup failed for customer ${customerId}: ${err.message}`);
    return null;
  }
}

async function hasOpenCrossCallConsentHold(dbh, { customerId, phone, throwOnError = false }) {
  try {
    if (phone && await require('./disclaimed-number-holds').disclaimedNumberHeld(phone, dbh, { strict: true })) return true;
    if (!customerId) return false;
    const triageRow = await dbh('triage_items as t')
      .join('call_log as cl', 'cl.id', 't.call_log_id')
      .where('cl.customer_id', customerId)
      .whereIn('t.reason_code', TCPA_HOLD_REASON_CODES)
      .whereIn('t.status', ['open', 'in_progress'])
      .first('t.id');
    return !!triageRow;
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[unified-card-add-sweep] consent-hold check failed closed for customer ${customerId}: ${err.message}`);
    return true;
  }
}

function queryUnifiedCardCandidates(dbh, { now = new Date(), sinceDate, todayEt, horizonEt = null, monitorBefore = null }) {
  const createCutoff = new Date(now.getTime() - SETTLE_AGE_MINUTES * 60 * 1000);
  const updateCutoff = new Date(now.getTime() - UPDATE_SETTLE_MINUTES * 60 * 1000);
  const candidateStatuses = monitorBefore ? LIVE_VISIT_STATUSES : [...LIVE_VISIT_STATUSES, ...UNDERWAY_VISIT_STATUSES];
  const {
    returningCardInviteWindow, returningCustomerFlagSql, applyReturningCardHistoryFilters, applyReturningInviteDedupeFilters,
  } = require('./appointment-card-request');
  const returningWindow = returningCardInviteWindow(now);
  const query = excludeHeld(
    dbh('scheduled_services as s').join('customers as c', 's.customer_id', 'c.id').whereNull('c.deleted_at').whereIn('s.status', candidateStatuses),
    's',
  )
    .whereNull('s.card_link_sent_at').where('s.estimated_price', '>', 0)
    .where('s.created_at', '>=', sinceDate).where('s.created_at', '<=', monitorBefore || createCutoff)
    .whereRaw('COALESCE(s.updated_at, s.created_at) <= ?', [updateCutoff])
    .leftJoin('payers as pj', 'pj.id', 's.payer_id').leftJoin('payers as pa', 'pa.id', 'c.payer_id')
    .where((qb) => qb
      .where((j) => j.whereNotNull('s.payer_id').whereRaw('pj.active IS DISTINCT FROM TRUE'))
      .orWhere((p) => p.whereNull('s.payer_id').where('s.self_pay_override', true))
      .orWhere((a) => a.whereNull('s.payer_id').where((a2) => a2.whereNull('c.payer_id').orWhereRaw('pa.active IS DISTINCT FROM TRUE'))))
    .where((qb) => qb.where('s.is_callback', false).orWhereNull('s.is_callback'))
    .where((qb) => qb.where('s.followup_included', false).orWhereNull('s.followup_included'))
    .whereNull('s.recurring_parent_id')
    .whereRaw("COALESCE(s.service_type, '') !~* ?", [ALWAYS_FREE_SERVICE_TYPE_SQL_REGEX])
    .where((qb) => qb
      .where((nc) => nc.whereRaw("s.booking_source IS DISTINCT FROM 'phone_call'").whereNull('s.source_call_log_id')
        .where((sa) => sa.whereNull('s.source_action').orWhereNotIn('s.source_action', OFFICE_REVIEW_SOURCE_ACTIONS)))
      .orWhereNotNull('s.call_sms_cleared_at'))
    .whereNotExists(function ch() { this.select(dbh.raw('1')).from('estimate_card_holds as h').whereRaw('h.scheduled_service_id = s.id'); });

  applyReturningCardHistoryFilters(query, dbh, returningWindow);
  query
    .whereNotExists(function rp() {
      this.select(dbh.raw('1')).from('scheduled_services as rec').whereRaw('rec.customer_id = s.customer_id').whereNotIn('rec.status', TERMINAL_STATUSES)
        .where((qb) => qb.where('rec.is_recurring', true).orWhereNotNull('rec.recurring_parent_id').orWhereNotNull('rec.recurring_pattern'));
    })
    .whereRaw(notMembershipCustomerSql('c'));
  applyReturningInviteDedupeFilters(query, dbh, returningWindow);

  if (horizonEt) query.whereBetween('s.scheduled_date', [todayEt, horizonEt]);
  else query.where('s.scheduled_date', '>=', todayEt);

  return query
    .orderBy([{ column: 's.scheduled_date', order: 'asc' }, { column: 's.window_start', order: 'asc' }, { column: 's.created_at', order: 'asc' }])
    .select(
      's.id', 's.customer_id', 's.scheduled_date', 's.status', 's.estimated_price', 's.is_callback',
      's.followup_included', 's.service_type', 's.booking_source', 's.source_call_log_id', 's.source_action',
      's.card_link_sent_at', 's.call_sms_cleared_at', 's.call_sms_cleared_recipient', 's.created_at',
      'c.phone as customer_phone', 'c.waveguard_tier as customer_waveguard_tier', 'c.monthly_rate as customer_monthly_rate',
      returningCustomerFlagSql(dbh, returningWindow),
    )
    .limit(500);
}

function liveVisitMatchesClearedLock(liveVisit, visit, liveCustomer) {
  if (!liveVisit || liveVisit.customer_id !== visit.customer_id) return false;
  if (basicVisitSkipReason({
    ...liveVisit, customer_waveguard_tier: liveCustomer.waveguard_tier, customer_monthly_rate: liveCustomer.monthly_rate,
  })) return false;
  const requiresCallClearance = liveVisit.booking_source === 'phone_call'
    || Boolean(liveVisit.source_call_log_id) || OFFICE_REVIEW_SOURCE_ACTIONS.includes(liveVisit.source_action);
  if (requiresCallClearance && !liveVisit.call_sms_cleared_at) return false;
  if (Boolean(liveVisit.call_sms_cleared_at) !== Boolean(visit.call_sms_cleared_at)) return false;
  return (liveVisit.call_sms_cleared_recipient || null) === (visit.call_sms_cleared_recipient || null);
}

async function alertOvernightPre8AmVisit(mode, visit) {
  if (mode === 'shadow') {
    logger.info(`[unified-card-add-sweep] shadow would_alert_pre8am visit=${visit.id} customer=${visit.customer_id}`);
    return 'shadow';
  }
  const amt = Number(visit.estimated_price).toFixed(2);
  await require('./admin-alert-compose').raiseAdminAlert('billing', {
    area: 'Billing',
    action: 'Collect payment at door for early visit',
    why: `Overnight booking ($${amt}) started before 8 AM so no card link went out.`,
    severity: 'needs-you',
    link: '/admin/dispatch',
    subject: { type: 'visit', id: String(visit.id) },
    doneWhen: 'payment_collected_at_door',
    who: 'person',
  }, { dedupeKey: `unified-card-add:pre8am:${visit.id}` });
  return 'live';
}

async function hasLockedPreSendBlocker({ trx, visit, liveVisit, liveCustomer, nowFn }) {
  if (!liveVisit || rowIsHeld(liveVisit) || !liveVisitMatchesClearedLock(liveVisit, visit, liveCustomer)) return true;
  const liveApptTime = await require('./appointment-reminders').scheduledServiceApptTime(visit.id, { throwOnError: true }).catch(() => 'lookup_error');
  if (liveApptTime === 'lookup_error') return true;
  if (liveApptTime && nowFn().getTime() >= liveApptTime.getTime()) return true;
  return hasOpenCrossCallConsentHold(trx, {
    customerId: visit.customer_id, phone: liveVisit.call_sms_cleared_recipient || liveCustomer.phone,
  });
}

const buildLiveCardReqArgs = (visit, liveVisit, isReturning) => ({
  scheduledServiceId: visit.id,
  trigger: 'unified_card_add_sweep',
  recipientPhone: liveVisit.call_sms_cleared_recipient || null,
  ...(isReturning ? { skipAutoSecure: true } : {}),
});

async function sendLiveUnderCustomerLock(dbh, visit, { nowFn = () => new Date() } = {}) {
  let outcome = 'skipped';
  await dbh.transaction(async (trx) => {
    await lockCustomerComms(trx, visit.customer_id);
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['previsit-card-invite', String(visit.customer_id)]);
    const { loadLockedCardInviteHistory, requestCardForAppointment } = require('./appointment-card-request');
    const [{ reqRow, stampRow, isReturning }, holdRow, liveVisit, liveCustomer, recurringRow] = await Promise.all([
      loadLockedCardInviteHistory(trx, visit, nowFn()),
      trx('estimate_card_holds').where({ scheduled_service_id: visit.id }).first('id'),
      trx('scheduled_services').where({ id: visit.id }).first(
        'id', 'customer_id', 'status', 'estimated_price', 'is_callback', 'followup_included',
        'service_type', 'booking_source', 'source_call_log_id', 'source_action',
        'card_link_sent_at', 'call_sms_cleared_at', 'call_sms_cleared_recipient', ...heldColumn(),
      ),
      trx('customers').where({ id: visit.customer_id }).whereNull('deleted_at').first('id', 'phone', 'waveguard_tier', 'monthly_rate'),
      trx('scheduled_services as rec').where('rec.customer_id', visit.customer_id).whereNotIn('rec.status', TERMINAL_STATUSES)
        .where((qb) => qb.where('rec.is_recurring', true).orWhereNotNull('rec.recurring_parent_id').orWhereNotNull('rec.recurring_pattern')).first('rec.id'),
    ]);
    if (reqRow || stampRow || holdRow || !liveCustomer || recurringRow || isMembershipCustomerRow(liveCustomer)) return;
    if (await hasLockedPreSendBlocker({ trx, visit, liveVisit, liveCustomer, nowFn })) return;

    const result = await requestCardForAppointment(buildLiveCardReqArgs(visit, liveVisit, isReturning));
    if (result?.action === 'sent' || result?.requested === true) outcome = 'sent';
    else if (result?.action === 'auto_secured') outcome = 'auto_secured';
  });
  return outcome;
}

function shouldCheckPre8AmSavedCard(visit, apptTime, now) {
  if (!isOvernightCreatedVisit(visit.created_at)) return false;
  const started = Boolean(apptTime && now.getTime() >= apptTime.getTime());
  if (!started && !UNDERWAY_VISIT_STATUSES.includes(visit.status)) return false;
  const hr = apptTime ? etHourOf(apptTime) : null;
  return hr !== null && hr < 8;
}

async function isVisitExemptBeforeBudget(visit) {
  try {
    const exemption = await require('./appointment-card-request').resolveExemption({ customerId: visit.customer_id, scheduledServiceId: visit.id });
    return Boolean(exemption && exemption.exempt);
  } catch (err) {
    logger.warn(`[unified-card-add-sweep] exemption check failed closed for visit ${visit.id}: ${err.message}`);
    return true;
  }
}

async function isUndeliverableNoPhone(dbh, visit, savedCardCache) {
  if (visit.is_returning_customer && (await hasChargeableSavedCard(dbh, visit.customer_id, savedCardCache)) !== false) return true;
  if (String(visit.call_sms_cleared_recipient || visit.customer_phone || '').trim()) return false;
  return (await hasChargeableSavedCard(dbh, visit.customer_id, savedCardCache)) === false;
}

async function dispatchShadowVisit({ dbh, visit, savedCardCache, seenCustomers, counts }) {
  const cardState = await hasChargeableSavedCard(dbh, visit.customer_id, savedCardCache);
  if (cardState === null) { counts.skipped += 1; return; }
  seenCustomers.add(visit.customer_id);
  if (cardState === true) {
    counts.wouldAutoSecure += 1;
    logger.info(`[unified-card-add-sweep] shadow would_auto_secure visit=${visit.id} customer=${visit.customer_id}`);
    return;
  }
  counts.attempts += 1;
  counts.wouldSend += 1;
  logger.info(`[unified-card-add-sweep] shadow would_send visit=${visit.id} customer=${visit.customer_id}`);
}

async function dispatchLiveVisit({ dbh, visit, seenCustomers, counts, nowFn }) {
  seenCustomers.add(visit.customer_id);
  counts.attempts += 1;
  try {
    const outcome = await sendLiveUnderCustomerLock(dbh, visit, { nowFn });
    if (outcome === 'sent') counts.sent += 1;
    else if (outcome === 'auto_secured') counts.autoSecured += 1;
    else counts.skipped += 1;
  } catch (err) {
    counts.skipped += 1;
    logger.warn(`[unified-card-add-sweep] funnel failed for visit ${visit.id}: ${err.message}`);
  }
}

async function handlePre8AmVisit({ mode, visit, counts }) {
  if (await isVisitExemptBeforeBudget(visit)) { counts.skipped += 1; return; }
  await alertOvernightPre8AmVisit(mode, visit).catch((e) => logger.warn(`[unified-card-add-sweep] pre8am alert failed: ${e.message}`));
  counts.alertedPre8am += 1;
}

async function runUnifiedCardAddSweep(dbh = db, { now = null } = {}) {
  const { unifiedCardAddTriggerMode, unifiedCardAddSinceDate } = require('../config/feature-gates');
  const mode = unifiedCardAddTriggerMode();
  if (mode === 'off') return { skipped: true, reason: 'gate_off' };
  const sinceDate = unifiedCardAddSinceDate();
  if (!sinceDate) {
    logger.warn('[unified-card-add-sweep] GATE_UNIFIED_CARD_ADD_SINCE missing or invalid — skipping fail-closed');
    return { skipped: true, reason: 'since_cutoff_missing' };
  }
  if (!(await require('./appointment-card-request').isSecureCardLaneReady())) return { skipped: true, reason: 'card_lane_dark' };

  const sweepNow = now || new Date();
  const nowFn = now ? () => now : () => new Date();
  const candidates = await queryUnifiedCardCandidates(dbh, { now: sweepNow, sinceDate, todayEt: etDateString(sweepNow) });
  const { scheduledServiceApptTime } = require('./appointment-reminders');
  const seenCustomers = new Set();
  const savedCardCache = new Map();
  const counts = {
    mode, considered: 0, attempts: 0, sent: 0, wouldSend: 0, wouldAutoSecure: 0, alertedPre8am: 0, autoSecured: 0, skipped: 0,
  };

  for (const visit of candidates) {
    if (counts.attempts >= BATCH_CAP) break;
    if (seenCustomers.has(visit.customer_id)) continue;
    let apptTime = null;
    try { apptTime = await scheduledServiceApptTime(visit.id, { throwOnError: true }); } catch (err) {
      counts.skipped += 1;
      logger.warn(`[unified-card-add-sweep] appt time lookup failed for ${visit.id}: ${err.message}`);
      continue;
    }
    const openConsentHold = await hasOpenCrossCallConsentHold(dbh, {
      customerId: visit.customer_id, phone: visit.call_sms_cleared_recipient || visit.customer_phone,
    });
    const hasSavedCard = shouldCheckPre8AmSavedCard(visit, apptTime, sweepNow)
      ? await hasChargeableSavedCard(dbh, visit.customer_id, savedCardCache)
      : false;
    const verdict = evaluateUnifiedCardCandidate({ visit, apptTime, now: sweepNow, sinceDate, openConsentHold, hasSavedCard });
    counts.considered += 1;
    if (verdict.action === 'alert_pre8am') { await handlePre8AmVisit({ mode, visit, counts }); continue; }
    if (verdict.action !== 'send' || (await isVisitExemptBeforeBudget(visit)) || (await isUndeliverableNoPhone(dbh, visit, savedCardCache))) {
      counts.skipped += 1;
      continue;
    }
    if (mode === 'shadow') await dispatchShadowVisit({ dbh, visit, savedCardCache, seenCustomers, counts });
    else await dispatchLiveVisit({ dbh, visit, seenCustomers, counts, nowFn });
  }
  return counts;
}

async function filterUncoveredMonitorVisits(dbh, rows, now) {
  const { scheduledServiceApptTime } = require('./appointment-reminders');
  const nowMs = now.getTime();
  const maxMs = nowMs + 48 * 60 * 60 * 1000;
  const savedCardCache = new Map();
  let uncovered = 0;

  for (const visit of rows || []) {
    let apptTime = null;
    try { apptTime = await scheduledServiceApptTime(visit.id, { throwOnError: true }); } catch (err) {
      logger.warn(`[unified-card-add-monitor] appt time lookup failed for ${visit.id}: ${err.message}`);
      continue;
    }
    const apptMs = apptTime ? apptTime.getTime() : Number.NaN;
    if (!Number.isFinite(apptMs) || apptMs <= nowMs || apptMs > maxMs) continue;
    if ((await hasChargeableSavedCard(dbh, visit.customer_id, savedCardCache)) !== false) continue;
    if (await hasOpenCrossCallConsentHold(dbh, { customerId: visit.customer_id, phone: visit.call_sms_cleared_recipient || visit.customer_phone })) continue;
    if (await isVisitExemptBeforeBudget(visit)) continue;
    uncovered += 1;
  }
  return uncovered;
}

async function runCardAddMissMonitor(dbh = db, { now = new Date() } = {}) {
  const { unifiedCardAddTriggerMode, unifiedCardAddSinceDate } = require('../config/feature-gates');
  const mode = unifiedCardAddTriggerMode();
  if (mode === 'off') return { skipped: true, reason: 'gate_off' };
  const sinceDate = unifiedCardAddSinceDate();
  if (!sinceDate) return { skipped: true, reason: 'since_cutoff_missing' };

  const todayEt = etDateString(now);
  const horizonEt = etDateString(addETDays(now, 2));
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const rows = await queryUnifiedCardCandidates(dbh, {
    now, sinceDate, todayEt, horizonEt, monitorBefore: oneHourAgo,
  });

  const uncovered = await filterUncoveredMonitorVisits(dbh, rows, now);
  logger.info(`[unified-card-add-monitor] mode=${mode} uncovered_48h=${uncovered}`);
  if (mode === 'live' && uncovered >= 2) {
    await require('./admin-alert-compose').raiseAdminAlert('system', {
      area: 'Billing',
      action: `${uncovered} stops in 48 hours lack a card link`,
      why: 'Upcoming priced first-time visits have no saved card, hold, or card link yet.',
      severity: 'fyi',
      link: '/admin/dispatch',
      subject: { type: 'check', id: `unified-card-add:${todayEt}` },
      doneWhen: 'missing_card_links_reviewed',
      who: 'either',
    }, { fyiRow: true, dedupeKey: `unified-card-add:miss-monitor:${todayEt}`, metadata: { feed: 'activity' } })
      .catch((e) => logger.warn(`[unified-card-add-monitor] alert failed: ${e.message}`));
  }
  return { mode, uncovered };
}

module.exports = {
  SETTLE_AGE_MINUTES,
  UPDATE_SETTLE_MINUTES,
  TCPA_HOLD_REASON_CODES,
  isOvernightCreatedVisit,
  liveVisitMatchesClearedLock,
  evaluateUnifiedCardCandidate,
  hasOpenCrossCallConsentHold,
  runUnifiedCardAddSweep,
  runCardAddMissMonitor,
};
