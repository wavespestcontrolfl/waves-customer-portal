'use strict';

/**
 * Returning cardless self-pay one-time card-on-file ask policy (owner 2026-12-15,
 * dark behind GATE_CARD_ASK_RETURNING_ONETIME + GATE_CARD_ASK_RETURNING_ONETIME_SINCE).
 * Single authority shared by appointment-card-request.js, previsit-card-request-sweep.js,
 * and unified-card-add-sweep.js so direct triggers and sweeps never drift.
 */

const logger = require('./logger');
const { isRecurringLineageVisit } = require('../utils/recurring-lineage');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { isAlwaysFreeServiceType } = require('./no-cost-visit-types');
const { TERMINAL_STATUSES, isMembershipCustomerRow } = require('./waveguard-existing-services');
const {
  cardAskReturningOneTimeMode,
  cardAskReturningOneTimeLive,
  cardAskReturningOneTimeSinceDate,
} = require('../config/feature-gates');

const RETURNING_ONETIME_COOLDOWN_DAYS = 30;
const COOLDOWN_MS = RETURNING_ONETIME_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

function readReturningOneTimeGate() {
  return { mode: cardAskReturningOneTimeMode(), sinceDate: cardAskReturningOneTimeSinceDate() };
}

// Sweeps only widen queries and relax dedupe when GATE_CARD_ASK_RETURNING_ONETIME=live.
// Keeping shadow out of the sweeps prevents accidental saved-card auto-secure enrollment.
function returningCardInviteWindow(now = new Date()) {
  const sinceDate = cardAskReturningOneTimeSinceDate();
  if (!sinceDate || !cardAskReturningOneTimeLive()) return null;
  return { sinceDate, cooldownCutoff: new Date(now.getTime() - COOLDOWN_MS) };
}

function returningOneTimeVisitEligible(visit, sinceDate) {
  if (!visit || !sinceDate) return false;
  if (isRecurringLineageVisit(visit) || visit.is_callback === true) return false;
  if (isAlwaysFreeServiceType(visit.service_type)) return false;
  const createdMs = visit.created_at ? new Date(visit.created_at).getTime() : Number.NaN;
  return Number.isFinite(createdMs) && createdMs >= sinceDate.getTime();
}

async function probeReturningOneTimeBlockReason(dbh, visit, now = new Date()) {
  const cooldownCutoff = new Date(now.getTime() - COOLDOWN_MS);
  const [cust, liveRecurring, recentReq, recentStamp] = await Promise.all([
    dbh('customers').where({ id: visit.customer_id }).whereNull('deleted_at').first('id', 'waveguard_tier', 'monthly_rate'),
    dbh('scheduled_services as rec')
      .where('rec.customer_id', visit.customer_id)
      .whereNotIn('rec.status', TERMINAL_STATUSES)
      .where((qb) => qb.where('rec.is_recurring', true).orWhereNotNull('rec.recurring_parent_id').orWhereNotNull('rec.recurring_pattern'))
      .first('rec.id'),
    // Include standalone customer-scoped setup links (scheduled_service_id IS NULL) and recent sent_at stamps.
    dbh('appointment_card_requests as r')
      .leftJoin('scheduled_services as v', 'r.scheduled_service_id', 'v.id')
      .where((w) => w.where('r.customer_id', visit.customer_id).orWhere('v.customer_id', visit.customer_id))
      .where((w) => w.whereNull('r.scheduled_service_id').orWhereRaw('r.scheduled_service_id <> ?', [visit.id]))
      .whereRaw('COALESCE(r.sent_at, r.created_at) >= ?', [cooldownCutoff])
      .first('r.id'),
    dbh('scheduled_services')
      .where({ customer_id: visit.customer_id })
      .whereRaw('id <> ?', [visit.id])
      .where('card_link_sent_at', '>=', cooldownCutoff)
      .first('id'),
  ]);
  if (!cust || isMembershipCustomerRow(cust)) return 'existing_plan_member';
  if (liveRecurring) return 'existing_recurring_customer';
  if (recentReq || recentStamp) return 'returning_recent_card_ask';
  return null;
}

async function returningSweepCardlessCheck(customerId) {
  try {
    const saved = await require('./payment-method-consents').findConsentedChargeableCard(customerId);
    return !saved;
  } catch (err) {
    logger.warn(`[appt-card-request] returning sweep saved-card check failed closed for customer ${customerId}: ${err.message}`);
    return false;
  }
}

async function evaluateReturningOneTimeCardAsk(dbh, { visit, savedMethodLookupFailed = false, now = new Date() } = {}) {
  const { mode, sinceDate } = readReturningOneTimeGate();
  if (mode === 'off' || !sinceDate) return { allow: false, reason: 'existing_customer' };
  if (!returningOneTimeVisitEligible(visit, sinceDate)) return { allow: false, reason: 'existing_customer' };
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

// Revalidates full live returning-customer eligibility (kill switch, cutoff, plan/recurring
// conversion, 30-day cooldown, and confirmed cardless state) at dispatch / deferred replay.
async function recheckReturningOneTimeLive(dbh, visit, now = new Date()) {
  const sinceDate = cardAskReturningOneTimeSinceDate();
  if (!cardAskReturningOneTimeLive() || !sinceDate) return 'returning_gate_off';
  if (!returningOneTimeVisitEligible(visit, sinceDate)) return 'returning_visit_ineligible';
  try {
    const blocked = await probeReturningOneTimeBlockReason(dbh, visit, now);
    if (blocked) return blocked;
  } catch (err) {
    logger.warn(`[appt-card-request] returning dispatch recheck failed closed for visit ${visit.id}: ${err.message}`);
    return 'returning_check_failed';
  }
  if (!(await returningSweepCardlessCheck(visit.customer_id))) return 'saved_card_on_file';
  return null;
}

// Serializes direct booking triggers against concurrent direct triggers and sweeps using
// the exact same customer lock pair (customer-comms + previsit-card-invite).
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
      const ok = await claimFn(visit.id, stamp, token, trx);
      return ok ? { claimed: true, reason: null } : { claimed: false, reason: 'link_already_sent' };
    });
  } catch (err) {
    logger.warn(`[appt-card-request] returning locked cooldown claim failed closed for visit ${visit.id}: ${err.message}`);
    return { claimed: false, reason: 'returning_check_failed' };
  }
}

async function dispatchReturningWithCustomerLock(dbh, visit, dispatchFn, now = new Date()) {
  return dbh.transaction(async (trx) => {
    await lockCustomerComms(trx, visit.customer_id);
    const blocked = await recheckReturningOneTimeLive(trx, visit, now);
    if (blocked) return { blockedReason: blocked, result: null };
    return { blockedReason: null, result: await dispatchFn() };
  });
}

function applyReturningCardHistoryFilters(query, dbh, window) {
  if (window) {
    query.where((qb) => qb
      .whereNotExists(function pc() { this.select(dbh.raw('1')).from('scheduled_services as done').whereRaw('done.customer_id = s.customer_id').where('done.status', 'completed'); })
      .orWhere('s.created_at', '>=', window.sinceDate));
  } else {
    query.whereNotExists(function pc() { this.select(dbh.raw('1')).from('scheduled_services as done').whereRaw('done.customer_id = s.customer_id').where('done.status', 'completed'); });
  }
  return query;
}

// First-time customers keep lifetime once-ever dedupe; only live returning customers
// (completed history AND booking created at/after cutoff) relax to the 30-day cooldown.
function applyReturningInviteDedupeFilters(query, dbh, window) {
  const noPriorCompleted = function noPrior() {
    this.select(dbh.raw('1')).from('scheduled_services as done')
      .whereRaw('done.customer_id = s.customer_id').where('done.status', 'completed').whereRaw('done.id <> s.id');
  };
  return query
    .whereNotExists(function hr() {
      this.select(dbh.raw('1')).from('appointment_card_requests as r').leftJoin('scheduled_services as v', 'r.scheduled_service_id', 'v.id')
        .where((c) => c.whereRaw('r.customer_id = s.customer_id').orWhereRaw('v.customer_id = s.customer_id'));
      if (window) {
        this.where((w) => w.whereRaw('s.created_at < ?', [window.sinceDate]).orWhereNotExists(noPriorCompleted)
          .orWhereRaw('COALESCE(r.sent_at, r.created_at) >= ?', [window.cooldownCutoff]).orWhereRaw('r.scheduled_service_id = s.id'));
      }
    })
    .whereNotExists(function hs() {
      this.select(dbh.raw('1')).from('scheduled_services as v2').whereRaw('v2.customer_id = s.customer_id').whereNotNull('v2.card_link_sent_at');
      if (window) {
        this.where((w) => w.whereRaw('s.created_at < ?', [window.sinceDate]).orWhereNotExists(noPriorCompleted)
          .orWhere('v2.card_link_sent_at', '>=', window.cooldownCutoff).orWhereRaw('v2.id = s.id'));
      }
    });
}

async function loadLockedCardInviteHistory(trx, visit, now = new Date()) {
  const window = returningCardInviteWindow(now);
  const afterCutoff = Boolean(window && visit.created_at && new Date(visit.created_at).getTime() >= window.sinceDate.getTime());
  let isReturning = false;
  if (afterCutoff) {
    const priorCompleted = await trx('scheduled_services as done')
      .where({ customer_id: visit.customer_id, status: 'completed' })
      .whereRaw('done.id <> ?', [visit.id])
      .first('done.id');
    isReturning = Boolean(priorCompleted);
  }
  const reqQ = trx('appointment_card_requests as r')
    .leftJoin('scheduled_services as v', 'r.scheduled_service_id', 'v.id')
    .where((w) => w.where('r.customer_id', visit.customer_id).orWhere('v.customer_id', visit.customer_id));
  const stampQ = trx('scheduled_services').where({ customer_id: visit.customer_id }).whereNotNull('card_link_sent_at');
  if (isReturning) {
    reqQ.where((w) => w.whereRaw('COALESCE(r.sent_at, r.created_at) >= ?', [window.cooldownCutoff]).orWhere('r.scheduled_service_id', visit.id));
    stampQ.where((w) => w.where('card_link_sent_at', '>=', window.cooldownCutoff).orWhere('id', visit.id));
  }
  const [reqRow, stampRow, cardless] = await Promise.all([
    reqQ.first('r.id'),
    stampQ.first('id'),
    isReturning ? returningSweepCardlessCheck(visit.customer_id) : Promise.resolve(true),
  ]);
  // Returning sweep candidates must be confirmed cardless so sweeps never enroll them in Auto Pay.
  if (isReturning && !cardless) return { reqRow: reqRow || { id: 'returning_saved_card_skip' }, stampRow, isReturning };
  return { reqRow, stampRow, isReturning };
}

module.exports = {
  RETURNING_ONETIME_COOLDOWN_DAYS,
  returningCardInviteWindow,
  returningSweepCardlessCheck,
  evaluateReturningOneTimeCardAsk,
  recheckReturningOneTimeLive,
  lockAndRecheckReturningCooldown,
  claimReturningCardLinkSerialized,
  dispatchReturningWithCustomerLock,
  applyReturningCardHistoryFilters,
  applyReturningInviteDedupeFilters,
  loadLockedCardInviteHistory,
};
