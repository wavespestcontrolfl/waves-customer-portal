'use strict';

/**
 * Always-on daily read-only live lesson check (owner 2026-12-15, $0 spend, 0 customer comms):
 * flags upcoming (0–48h) blank-price WDO / fixed-catalog one-time visits and uncovered
 * cardless first-time self-pay one-time visits. Retires via ops-digest fall-off ONLY after
 * a clean scan with zero lookup errors.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { ALWAYS_FREE_SERVICE_TYPE_SQL_REGEX } = require('./no-cost-visit-types');
const { TERMINAL_STATUSES, notMembershipCustomerSql } = require('./waveguard-existing-services');
const { excludeHeld } = require('./visit-hold');
const { hasOpenCrossCallConsentHold } = require('./unified-card-add-sweep');

const OFFICE_REVIEW_SOURCE_ACTIONS = require('./call-booking-source-actions').OFFICE_REVIEW_PENDING_SOURCE_ACTIONS;
const LIVE_VISIT_STATUSES = ['pending', 'confirmed'];
const WDO_ONETIME_COVERAGE_OPS_KEY = 'wdo-onetime-card-coverage';
const WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY = `${WDO_ONETIME_COVERAGE_OPS_KEY}:partial`;
const HELD_ROW_ORDER = 'held_at DESC NULLS LAST, created_at DESC';
const STALE_CLAIM_MS = 10 * 60 * 1000;
const QUERY_LIMIT = 500;
// Postgres ARE-compatible non-alphanumeric word boundary (matches no-cost-visit-types.js).
const WDO_LABEL_SQL_REGEX = '(^|[^a-z0-9])wdo($|[^a-z0-9])';

function applyPricedCardCoverageFilters(qb, dbh, { oneHourAgo, staleClaimCutoff, todayEt }) {
  return qb
    .where('s.estimated_price', '>', 0)
    .where('s.created_at', '<=', oneHourAgo)
    .where((claim) => claim.whereNull('s.card_link_sent_at').orWhere('s.card_link_sent_at', '<', staleClaimCutoff))
    .where((payer) => payer
      .where((j) => j.whereNotNull('s.payer_id').whereRaw('pj.active IS DISTINCT FROM TRUE'))
      .orWhere((p) => p.whereNull('s.payer_id').where('s.self_pay_override', true))
      .orWhere((a) => a.whereNull('s.payer_id').where((a2) => a2.whereNull('c.payer_id').orWhereRaw('pa.active IS DISTINCT FROM TRUE'))))
    .whereRaw(notMembershipCustomerSql('c'))
    .whereNotExists(function rp() {
      this.select(dbh.raw('1')).from('scheduled_services as rec').whereRaw('rec.customer_id = s.customer_id').whereNotIn('rec.status', TERMINAL_STATUSES)
        .where((recQb) => recQb.where('rec.is_recurring', true).orWhereNotNull('rec.recurring_parent_id').orWhereRaw("COALESCE(rec.recurring_pattern, '') NOT IN ('', 'one_time')"));
    })
    .whereNotExists(function hr() {
      this.select(dbh.raw('1')).from('appointment_card_requests as r')
        .whereRaw('r.scheduled_service_id = s.id').whereRaw('r.customer_id = s.customer_id')
        .where('r.status', 'pending').whereNotNull('r.sent_at').whereRaw('s.card_link_sent_at IS NOT NULL');
    })
    .whereNotExists(function pc() { this.select(dbh.raw('1')).from('scheduled_services as done').whereRaw('done.customer_id = s.customer_id').where('done.status', 'completed'); })
    .whereNotExists(function hrCust() {
      this.select(dbh.raw('1')).from('appointment_card_requests as r2').join('scheduled_services as v2', 'r2.scheduled_service_id', 'v2.id')
        .whereRaw('v2.customer_id = s.customer_id').whereRaw('r2.customer_id = s.customer_id')
        .whereIn('v2.status', LIVE_VISIT_STATUSES).where('v2.scheduled_date', '>=', todayEt).where('v2.estimated_price', '>', 0)
        .where('r2.status', 'pending').whereNotNull('r2.sent_at').whereNotNull('v2.card_link_sent_at');
    })
    .whereNotExists(function hsCust() {
      this.select(dbh.raw('1')).from('scheduled_services as v3')
        .whereRaw('v3.customer_id = s.customer_id')
        .whereIn('v3.status', LIVE_VISIT_STATUSES).where('v3.scheduled_date', '>=', todayEt).where('v3.estimated_price', '>', 0)
        .where('v3.card_link_sent_at', '>=', staleClaimCutoff);
    });
}

function queryWdoBlankPriceAndCoverageRows(dbh, { now = new Date(), todayEt, horizonEt }) {
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const staleClaimCutoff = new Date(now.getTime() - STALE_CLAIM_MS);
  return excludeHeld(
    dbh('scheduled_services as s').join('customers as c', 's.customer_id', 'c.id')
      .leftJoin('services as svc', 'svc.id', 's.service_id')
      .leftJoin('payers as pj', 'pj.id', 's.payer_id').leftJoin('payers as pa', 'pa.id', 'c.payer_id')
      .whereNull('c.deleted_at').whereIn('s.status', LIVE_VISIT_STATUSES),
    's',
  )
    .whereBetween('s.scheduled_date', [todayEt, horizonEt])
    .where((qb) => qb.where('s.is_callback', false).orWhereNull('s.is_callback'))
    .where((qb) => qb.where('s.followup_included', false).orWhereNull('s.followup_included'))
    .where((qb) => qb.where('s.is_recurring', false).orWhereNull('s.is_recurring'))
    .whereNull('s.recurring_parent_id').whereRaw("COALESCE(s.recurring_pattern, '') IN ('', 'one_time')")
    .whereRaw("COALESCE(s.service_type, '') !~* ?", [ALWAYS_FREE_SERVICE_TYPE_SQL_REGEX])
    .where((qb) => qb
      .where((priced) => applyPricedCardCoverageFilters(priced, dbh, { oneHourAgo, staleClaimCutoff, todayEt }))
      .orWhere((blank) => blank.whereNull('s.estimated_price').where((svcMatch) => svcMatch
        .where('svc.service_key', 'wdo_inspection')
        .orWhere((fixedOneTime) => fixedOneTime.where('svc.pricing_type', 'fixed').where('svc.billing_type', 'one_time').where('svc.base_price', '>', 0))
        .orWhereRaw("COALESCE(s.service_type, '') ~* ?", [WDO_LABEL_SQL_REGEX]))))
    .orderBy([{ column: 's.scheduled_date', order: 'asc' }, { column: 's.window_start', order: 'asc' }])
    .select(
      's.id', 's.customer_id', 's.scheduled_date', 's.service_type', 's.estimated_price', 's.booking_source',
      's.source_call_log_id', 's.source_action', 's.call_sms_cleared_at', 's.call_sms_cleared_recipient', 'c.phone as customer_phone',
    )
    .limit(QUERY_LIMIT + 1);
}

async function checkVisitWithin48h(visitId, { getApptTime, nowMs, maxMs }) {
  try {
    const apptTime = await getApptTime(visitId, { throwOnError: true });
    const apptMs = apptTime ? apptTime.getTime() : Number.NaN;
    if (!Number.isFinite(apptMs)) {
      logger.warn(`[wdo-onetime-coverage] appt time unresolved for ${visitId}`);
      return 'error';
    }
    return apptMs > nowMs && apptMs <= maxMs ? 'in' : 'out';
  } catch (err) {
    logger.warn(`[wdo-onetime-coverage] appt time lookup failed for ${visitId}: ${err.message}`);
    return 'error';
  }
}

async function lookupSavedCardState(dbh, customerId, cache) {
  if (!customerId) return false;
  if (cache.has(customerId)) return cache.get(customerId);
  try {
    const hasCard = Boolean(await require('./payment-method-consents').findConsentedChargeableCard(customerId, { dbh }));
    cache.set(customerId, hasCard);
    return hasCard;
  } catch (err) {
    logger.warn(`[wdo-onetime-coverage] saved-card lookup failed for ${customerId}: ${err.message}`);
    return null;
  }
}

function isCallClearancePending(visit) {
  const requiresClearance = visit.booking_source === 'phone_call'
    || Boolean(visit.source_call_log_id) || OFFICE_REVIEW_SOURCE_ACTIONS.includes(visit.source_action);
  return requiresClearance && !visit.call_sms_cleared_at;
}

async function isVisitExemptStrict(dbh, visit) {
  const hold = await dbh('estimate_card_holds')
    .where({ scheduled_service_id: visit.id, status: 'held' })
    .orderByRaw(HELD_ROW_ORDER)
    .first('customer_id', 'parked_at');
  if (hold && String(hold.customer_id) === String(visit.customer_id) && !hold.parked_at) return true;
  const resolved = await require('./payer').resolveForInvoice({
    database: dbh, customerId: String(visit.customer_id), scheduledServiceId: String(visit.id), throwOnError: true,
  });
  if (resolved?.payerId) return true;
  const billingHold = await require('./call-billing-payer-guard')
    .checkOpenUnresolvedBillingPartyHold(dbh, visit, logger, { throwOnError: true });
  if (billingHold) return true;
  const customer = await dbh('customers').where({ id: visit.customer_id }).first();
  if (customer && await require('./autopay-eligibility').customerOnAutopay(customer, { db: dbh, failClosed: true })) {
    return true;
  }
  return false;
}

// Tri-state: 'uncovered' | 'covered' | 'error' (errors prevent false retireIfClean).
async function classifyPricedCoverageVisit(dbh, visit, savedCardCache) {
  if (isCallClearancePending(visit)) return 'covered';
  const cardState = await lookupSavedCardState(dbh, visit.customer_id, savedCardCache);
  if (cardState === null) return 'error';
  if (cardState === true) return 'covered';
  try {
    const held = await hasOpenCrossCallConsentHold(dbh, {
      customerId: visit.customer_id, phone: visit.call_sms_cleared_recipient || visit.customer_phone, throwOnError: true,
    });
    if (held) return 'covered';
    return (await isVisitExemptStrict(dbh, visit)) ? 'covered' : 'uncovered';
  } catch (err) {
    logger.warn(`[wdo-onetime-coverage] consent/exemption lookup failed for ${visit.id}: ${err.message}`);
    return 'error';
  }
}

async function scanCoverageVisits(dbh, rows, { getApptTime, nowMs, maxMs }) {
  const savedCardCache = new Map();
  const blankPrice = [];
  const uncoveredPriced = [];
  let lookupErrors = 0;
  for (const visit of rows || []) {
    const windowState = await checkVisitWithin48h(visit.id, { getApptTime, nowMs, maxMs });
    if (windowState === 'error') { lookupErrors += 1; continue; }
    if (windowState === 'out') continue;
    if (visit.estimated_price == null) { blankPrice.push(visit); continue; }
    const pricedState = await classifyPricedCoverageVisit(dbh, visit, savedCardCache);
    if (pricedState === 'error') lookupErrors += 1;
    else if (pricedState === 'uncovered') uncoveredPriced.push(visit);
  }
  return { blankPrice, uncoveredPriced, lookupErrors };
}

async function retireCoverageKey(retire, key) {
  await (retire || require('./ops-digest-fall-off').retireIfClean)(key)
    .catch((e) => logger.warn(`[wdo-onetime-coverage] retire failed for ${key}: ${e.message}`));
}

async function deliverCoverageDigest({ blankPrice, uncoveredPriced, lookupErrors, truncated, deliver, retire }) {
  const total = blankPrice.length + uncoveredPriced.length;
  const incomplete = lookupErrors > 0 || truncated;
  const digestKey = incomplete ? WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY : WDO_ONETIME_COVERAGE_OPS_KEY;
  const itemKeys = [...blankPrice, ...uncoveredPriced].map((v) => String(v.id));
  const headline = `${total} upcoming WDO/one-time stop(s) missing price or card-on-file`;
  const partialNote = incomplete ? ` (partial scan: ${lookupErrors} lookup error(s), truncated=${truncated}; standing alert preserved)` : '';
  const summary = `${blankPrice.length} blank-price WDO/fixed booking(s), ${uncoveredPriced.length} priced cardless one-time booking(s) in the next 48h.${partialNote}`;
  const opsDigest = require('./ops-digest');
  if (!deliver && !opsDigest.inAppEnabled()) {
    throw new Error(`${digestKey} in-app ops digest disabled (${total} finding(s) undelivered)`);
  }
  const delivered = await (deliver || opsDigest.deliverOpsDigest)({
    key: digestKey,
    ...(incomplete ? {} : { dedupeKey: digestKey, refreshOnDedupe: true }),
    audience: 'engineering', fallOff: true, subject: headline, headline, summary,
    text: `${headline}\n${summary}\nVisits: ${itemKeys.join(', ')}`, link: '/admin/dispatch', count: total, itemKeys,
    sendEmail: async () => ({ ok: false, error: `${digestKey} has no email path` }),
  });
  if (delivered?.channel !== 'in_app' || delivered?.ok === false) {
    throw new Error(`${digestKey} digest row was not written (${delivered?.error || 'unknown'})`);
  }
  if (!incomplete) await retireCoverageKey(retire, WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY);
  return { total, blankPrice: blankPrice.length, uncoveredPriced: uncoveredPriced.length, lookupErrors, truncated, itemKeys, partial: incomplete };
}

async function runWdoOneTimeCardCoverageCheck(dbh = db, { now = new Date(), deliver = null, retire = null, apptTimeLookup = null } = {}) {
  const rawRows = await queryWdoBlankPriceAndCoverageRows(dbh, { now, todayEt: etDateString(now), horizonEt: etDateString(addETDays(now, 2)) });
  const truncated = Array.isArray(rawRows) && rawRows.length > QUERY_LIMIT;
  const rows = truncated ? rawRows.slice(0, QUERY_LIMIT) : rawRows;
  const getApptTime = apptTimeLookup || require('./appointment-reminders').scheduledServiceApptTime;
  const nowMs = now.getTime();
  const { blankPrice, uncoveredPriced, lookupErrors } = await scanCoverageVisits(dbh, rows, {
    getApptTime, nowMs, maxMs: nowMs + 48 * 60 * 60 * 1000,
  });
  const incomplete = lookupErrors > 0 || truncated;
  if (blankPrice.length + uncoveredPriced.length > 0) {
    const res = await deliverCoverageDigest({ blankPrice, uncoveredPriced, lookupErrors, truncated, deliver, retire });
    if (incomplete) throw new Error(`${WDO_ONETIME_COVERAGE_OPS_KEY} scan incomplete (${lookupErrors} lookup error(s), truncated=${truncated})`);
    return res;
  }
  if (incomplete) {
    logger.warn(`[wdo-onetime-coverage] preserving standing alert — ${lookupErrors} lookup error(s), truncated=${truncated}`);
    throw new Error(`${WDO_ONETIME_COVERAGE_OPS_KEY} scan incomplete (${lookupErrors} lookup error(s), truncated=${truncated})`);
  }
  await retireCoverageKey(retire, WDO_ONETIME_COVERAGE_OPS_KEY);
  await retireCoverageKey(retire, WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY);
  return { total: 0, blankPrice: 0, uncoveredPriced: 0, lookupErrors: 0, truncated: false, retired: true };
}

async function runDailyCardMonitors(runExclusive) {
  const mode = require('../config/feature-gates').unifiedCardAddTriggerMode();
  if (mode !== 'off') {
    try {
      await runExclusive('unified-card-add-monitor', () => require('./unified-card-add-sweep').runCardAddMissMonitor(), mode === 'shadow' ? { recordHealth: false } : undefined);
    } catch (err) {
      logger.error(`[unified-card-add-monitor] failed: ${err.message}`);
    }
  }
  try {
    await runExclusive('wdo-onetime-card-coverage', () => runWdoOneTimeCardCoverageCheck());
  } catch (err) {
    logger.error(`[wdo-onetime-card-coverage] failed: ${err.message}`);
  }
}

module.exports = {
  WDO_ONETIME_COVERAGE_OPS_KEY,
  WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY,
  WDO_LABEL_SQL_REGEX,
  QUERY_LIMIT,
  runWdoOneTimeCardCoverageCheck,
  runDailyCardMonitors,
};
