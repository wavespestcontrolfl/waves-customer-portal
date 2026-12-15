'use strict';

/** Returning cardless one-time card-on-file ask policy (owner 2026-12-15, dark behind GATE_CARD_ASK_RETURNING_ONETIME + SINCE). */

const logger = require('./logger');
const { isRecurringLineageVisit } = require('../utils/recurring-lineage');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { isAlwaysFreeServiceType } = require('./no-cost-visit-types');
const { TERMINAL_STATUSES, isMembershipCustomerRow } = require('./waveguard-existing-services');
const { cardAskReturningOneTimeMode, cardAskReturningOneTimeLive, cardAskReturningOneTimeSinceDate } = require('../config/feature-gates');

const RETURNING_ONETIME_COOLDOWN_DAYS = 30;
const COOLDOWN_MS = RETURNING_ONETIME_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

function returningCardInviteWindow(now = new Date()) {
  const sinceDate = cardAskReturningOneTimeSinceDate();
  return sinceDate && cardAskReturningOneTimeLive() ? { sinceDate, cooldownCutoff: new Date(now.getTime() - COOLDOWN_MS) } : null;
}
function returningOneTimeVisitEligible(visit, sinceDate) {
  if (!visit || !sinceDate) return false;
  if (isRecurringLineageVisit(visit) || visit.is_callback === true || visit.followup_included === true) return false;
  if (isAlwaysFreeServiceType(visit.service_type) || !(Number(visit.estimated_price) > 0)) return false;
  const createdMs = visit.created_at ? new Date(visit.created_at).getTime() : Number.NaN;
  return Number.isFinite(createdMs) && createdMs >= sinceDate.getTime();
}
async function probeReturningOneTimeBlockReason(dbh, visit, now = new Date()) {
  const cooldownCutoff = new Date(now.getTime() - COOLDOWN_MS);
  const [cust, liveRecurring, recentReq, recentStamp] = await Promise.all([
    dbh('customers').where({ id: visit.customer_id }).whereNull('deleted_at').first('id', 'waveguard_tier', 'monthly_rate'),
    dbh('scheduled_services as rec').where('rec.customer_id', visit.customer_id).whereNotIn('rec.status', TERMINAL_STATUSES)
      .where((qb) => qb.where('rec.is_recurring', true).orWhereNotNull('rec.recurring_parent_id').orWhereNotNull('rec.recurring_pattern')).first('rec.id'),
    dbh('appointment_card_requests as r').where('r.customer_id', visit.customer_id)
      .where((w) => w.whereNull('r.scheduled_service_id').orWhereRaw('r.scheduled_service_id <> ?', [visit.id]))
      .where('r.sent_at', '>=', cooldownCutoff).first('r.id'),
    dbh('scheduled_services').where({ customer_id: visit.customer_id }).whereRaw('id <> ?', [visit.id])
      .where('card_link_sent_at', '>=', cooldownCutoff).first('id'),
  ]);
  if (!cust || isMembershipCustomerRow(cust)) return 'existing_plan_member';
  if (liveRecurring) return 'existing_recurring_customer';
  return recentReq || recentStamp ? 'returning_recent_card_ask' : null;
}
async function returningSweepCardlessCheck(customerId, cache = null, dbh = null) {
  if (cache && cache.has(customerId)) return cache.get(customerId);
  try {
    const cardless = !(await require('./payment-method-consents').findConsentedChargeableCard(customerId, dbh ? { dbh } : undefined));
    if (cache) cache.set(customerId, cardless);
    return cardless;
  } catch (err) {
    logger.warn(`[appt-card-request] returning sweep saved-card check failed closed for customer ${customerId}: ${err.message}`);
    return false;
  }
}
async function preBudgetReturningCardlessOk(visit, cache = null) {
  return visit && visit.is_returning_customer ? returningSweepCardlessCheck(visit.customer_id, cache) : true;
}
function returningCustomerFlagSql(dbh, window) {
  return window
    ? dbh.raw("EXISTS (SELECT 1 FROM scheduled_services done WHERE done.customer_id = s.customer_id AND done.status = 'completed' AND done.id <> s.id) as is_returning_customer")
    : dbh.raw('false as is_returning_customer');
}
async function evaluateReturningOneTimeCardAsk(dbh, { visit, savedMethodLookupFailed = false, now = new Date() } = {}) {
  const mode = cardAskReturningOneTimeMode();
  const sinceDate = cardAskReturningOneTimeSinceDate();
  if (mode === 'off' || !sinceDate || !returningOneTimeVisitEligible(visit, sinceDate)) return { allow: false, reason: 'existing_customer' };
  if (savedMethodLookupFailed) {
    logger.warn(`[appt-card-request] returning cardless check failed closed for visit ${visit.id} — saved-card lookup errored`);
    return { allow: false, reason: 'saved_method_lookup_failed' };
  }
  try {
    const blocked = await probeReturningOneTimeBlockReason(dbh, visit, now);
    if (blocked) return { allow: false, reason: blocked };
  } catch (err) {
    logger.warn(`[appt-card-request] returning cardless probe failed closed for visit ${visit.id}: ${err.message}`);
    return { allow: false, reason: 'returning_check_failed' };
  }
  if (mode === 'shadow') {
    logger.info(`[appt-card-request] shadow would_send_returning_onetime visit=${visit.id} customer=${visit.customer_id}`);
    return { allow: false, reason: 'returning_onetime_shadow' };
  }
  logger.info(`[appt-card-request] existing-customer gate bypassed for cardless one-time visit ${visit.id} (owner ruling 2026-12-15)`);
  return { allow: true, reason: 'returning_onetime_allowed' };
}
async function recheckReturningOneTimeLive(dbh, visit, now = new Date()) {
  const sinceDate = cardAskReturningOneTimeSinceDate();
  if (!cardAskReturningOneTimeLive() || !sinceDate) return 'returning_gate_off';
  if (visit?.status && !['pending', 'confirmed'].includes(String(visit.status).toLowerCase())) return 'visit_not_live';
  if (!returningOneTimeVisitEligible(visit, sinceDate)) return 'returning_visit_ineligible';
  try {
    const blocked = await probeReturningOneTimeBlockReason(dbh, visit, now);
    if (blocked) return blocked;
  } catch (err) {
    logger.warn(`[appt-card-request] returning dispatch recheck failed closed for visit ${visit.id}: ${err.message}`);
    return 'returning_check_failed';
  }
  return (await returningSweepCardlessCheck(visit.customer_id, null, dbh)) ? null : 'saved_card_on_file';
}
async function lockAndRecheckReturningCooldown(trx, visit, now = new Date()) {
  await lockCustomerComms(trx, visit.customer_id);
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['previsit-card-invite', String(visit.customer_id)]);
  return probeReturningOneTimeBlockReason(trx, visit, now);
}
async function claimReturningCardLinkSerialized(dbh, { visit, stamp, token, claimFn, now = new Date() }) {
  try {
    return await dbh.transaction(async (trx) => {
      const blocked = await lockAndRecheckReturningCooldown(trx, visit, now);
      if (blocked) return { claimed: false, reason: blocked };
      return (await claimFn(visit.id, stamp, token, trx)) ? { claimed: true, reason: null } : { claimed: false, reason: 'link_already_sent' };
    });
  } catch (err) {
    logger.warn(`[appt-card-request] returning locked cooldown claim failed closed for visit ${visit.id}: ${err.message}`);
    return { claimed: false, reason: 'returning_check_failed' };
  }
}
async function claimExternalCardLinkWithReturningGuard(dbh, { visitId, stamp, token, rawClaimFn }) {
  if (!cardAskReturningOneTimeLive()) return rawClaimFn(visitId, stamp, token, dbh);
  try {
    const visit = await dbh('scheduled_services').where({ id: visitId }).first('id', 'customer_id');
    if (!visit?.customer_id) return false;
    const prior = await dbh('scheduled_services').where({ customer_id: visit.customer_id, status: 'completed' }).whereRaw('id <> ?', [visitId]).first('id');
    if (!prior) return rawClaimFn(visitId, stamp, token, dbh);
    if ((await require('./secure-appointment-plans').resolveDirectRodentSetupObligation(dbh, { id: visitId })) > 0) {
      return rawClaimFn(visitId, stamp, token, dbh);
    }
    return (await claimReturningCardLinkSerialized(dbh, { visit, stamp, token, claimFn: rawClaimFn })).claimed;
  } catch (err) {
    logger.warn(`[appt-card-request] external returning claim failed closed for visit ${visitId}: ${err.message}`);
    return false;
  }
}
async function dispatchReturningWithCustomerLock(dbh, visit, dispatchFn, now = new Date()) {
  return dbh.transaction(async (trx) => {
    await lockCustomerComms(trx, visit.customer_id);
    const liveVisit = await trx('scheduled_services').where({ id: visit.id })
      .first('id', 'status', 'customer_id', 'created_at', 'is_recurring', 'recurring_parent_id', 'recurring_pattern', 'is_callback', 'followup_included', 'estimated_price', 'service_type');
    if (!liveVisit || String(liveVisit.customer_id) !== String(visit.customer_id)) return { blockedReason: 'visit_missing_or_reassigned', result: null };
    const blocked = await recheckReturningOneTimeLive(trx, liveVisit, now);
    return blocked ? { blockedReason: blocked, result: null } : { blockedReason: null, result: await dispatchFn() };
  });
}

function applyReturningCardHistoryFilters(query, dbh, window) {
  const noPrior = function pc() { this.select(dbh.raw('1')).from('scheduled_services as done').whereRaw('done.customer_id = s.customer_id').where('done.status', 'completed'); };
  if (window) query.where((qb) => qb.whereNotExists(noPrior).orWhere('s.created_at', '>=', window.sinceDate));
  else query.whereNotExists(noPrior);
  return query;
}

// First-timers & gate off/shadow keep legacy visit-linked once-ever dedupe; live returning customers
// relax to 30-day delivered-invitation cooldown (sent_at + standalone customer-scoped setup links).
function applyReturningInviteDedupeFilters(query, dbh, window) {
  const noPrior = function np() {
    this.select(dbh.raw('1')).from('scheduled_services as done').whereRaw('done.customer_id = s.customer_id').where('done.status', 'completed').whereRaw('done.id <> s.id');
  };
  query.whereNotExists(function hr() {
    this.select(dbh.raw('1')).from('appointment_card_requests as r').join('scheduled_services as v', 'r.scheduled_service_id', 'v.id').whereRaw('v.customer_id = s.customer_id');
    if (window) {
      this.where((w) => w.whereRaw('s.created_at < ?', [window.sinceDate]).orWhereNotExists(noPrior)
        .orWhere('r.sent_at', '>=', window.cooldownCutoff).orWhereRaw('r.scheduled_service_id = s.id'));
    }
  });
  if (window) {
    query.whereNotExists(function hrStandalone() {
      this.select(dbh.raw('1')).from('appointment_card_requests as rs').whereRaw('rs.customer_id = s.customer_id').whereNull('rs.scheduled_service_id')
        .where('rs.sent_at', '>=', window.cooldownCutoff).where('s.created_at', '>=', window.sinceDate).whereExists(noPrior);
    });
  }
  return query.whereNotExists(function hs() {
    this.select(dbh.raw('1')).from('scheduled_services as v2').whereRaw('v2.customer_id = s.customer_id').whereNotNull('v2.card_link_sent_at');
    if (window) {
      this.where((w) => w.whereRaw('s.created_at < ?', [window.sinceDate]).orWhereNotExists(noPrior)
        .orWhere('v2.card_link_sent_at', '>=', window.cooldownCutoff).orWhereRaw('v2.id = s.id'));
    }
  });
}

async function loadLockedCardInviteHistory(trx, visit, now = new Date()) {
  const window = returningCardInviteWindow(now);
  const afterCutoff = Boolean(window && visit.created_at && new Date(visit.created_at).getTime() >= window.sinceDate.getTime());
  const isReturning = afterCutoff
    ? Boolean(await trx('scheduled_services as done').where({ customer_id: visit.customer_id, status: 'completed' }).whereRaw('done.id <> ?', [visit.id]).first('done.id'))
    : false;
  const reqQ = isReturning
    ? trx('appointment_card_requests as r').where('r.customer_id', visit.customer_id)
      .where((w) => w.where('r.sent_at', '>=', window.cooldownCutoff).orWhere('r.scheduled_service_id', visit.id))
    : trx('appointment_card_requests as r').join('scheduled_services as v', 'r.scheduled_service_id', 'v.id').where('v.customer_id', visit.customer_id);
  const stampQ = trx('scheduled_services').where({ customer_id: visit.customer_id }).whereNotNull('card_link_sent_at');
  if (isReturning) stampQ.where((w) => w.where('card_link_sent_at', '>=', window.cooldownCutoff).orWhere('id', visit.id));
  const [reqRow, stampRow, cardless] = await Promise.all([
    reqQ.first('r.id'), stampQ.first('id'), isReturning ? returningSweepCardlessCheck(visit.customer_id, null, trx) : Promise.resolve(true),
  ]);
  if (isReturning && !cardless) return { reqRow: reqRow || { id: 'returning_saved_card_skip' }, stampRow, isReturning };
  return { reqRow, stampRow, isReturning };
}

module.exports = {
  RETURNING_ONETIME_COOLDOWN_DAYS, returningCardInviteWindow, returningSweepCardlessCheck,
  preBudgetReturningCardlessOk, returningCustomerFlagSql, evaluateReturningOneTimeCardAsk,
  recheckReturningOneTimeLive, lockAndRecheckReturningCooldown, claimReturningCardLinkSerialized,
  claimExternalCardLinkWithReturningGuard, dispatchReturningWithCustomerLock,
  applyReturningCardHistoryFilters, applyReturningInviteDedupeFilters, loadLockedCardInviteHistory,
};
