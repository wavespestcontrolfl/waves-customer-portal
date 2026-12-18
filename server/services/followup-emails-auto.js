'use strict';

// Autonomous Tue/Fri weekly runner for Expired-Quote Second-Look & 90-Day Lead Win-Back
// (owner 2026-12-18 "ok do your picks", $0/mo existing SendGrid, zero SMS, dark behind GATE_FOLLOWUP_EMAILS_AUTO).
const db = require('../models/db');
const logger = require('./logger');
const { runExclusive } = require('../utils/cron-lock');
const { etDateString } = require('../utils/datetime-et');
const { isClosedHoliday } = require('./scheduling/holidays');
const { followupEmailsAutoLive, estimateSecondLookLive, leadFollowupWinbackLive } = require('../config/feature-gates');
const { normalizeEmail } = require('../utils/internal-email-recipients');

const MAX_WEEKLY_AUTO_SECOND_LOOK = 20;
const WEEKLY_WINDOW_DAYS = 7;
const CROSS_QUEUE_COOLDOWN_DAYS = 14;
const AUTO_SECOND_LOOK_ACTOR = 'auto:weekly_second_look';
const AUTO_WINBACK_ACTOR = 'auto:weekly_winback';
const SCHEDULED_ET_WEEKDAYS = Object.freeze(new Set(['Tue', 'Fri']));
const CLOSED_HOLIDAY_KEYS = Object.freeze(new Set([
  'new_years_day', 'memorial_day', 'independence_day', 'labor_day', 'thanksgiving', 'christmas',
]));
const CROSS_QUEUE_EMAIL_TEMPLATES = Object.freeze([
  'estimate.second_look', 'lead.followup_winback', 'nurture.plan_offer', 'nurture.plan_offer_reminder',
]);
const ACTIVE_EMAIL_STATUSES = Object.freeze(['queued', 'pending', 'sent', 'delivered', 'opened', 'clicked']);
const SIBLING_TABLE_COL = Object.freeze({
  lead_followup_winback_sends: 'recipient_email',
  estimate_second_look_sends: 'customer_email',
});

function positiveNumber(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function resolveClock(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  const parsed = now ? new Date(now) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function isAutoFollowupWeekday(now = new Date()) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(resolveClock(now));
  return SCHEDULED_ET_WEEKDAYS.has(weekday);
}

// Skip Waves' Big 6 company holidays on their actual dates (owner 2026-12-15 actual-date-only rule;
// e.g. Fri Dec 25 Christmas Day, Fri Jan 1 New Year's Day, Tue Jul 4 Independence Day).
function isClosedCompanyHoliday(now = new Date()) {
  return isClosedHoliday(etDateString(resolveClock(now)), CLOSED_HOLIDAY_KEYS);
}

async function countWeeklySecondLookUsed(conn, now = new Date()) {
  const weekCutoff = new Date(resolveClock(now).getTime() - WEEKLY_WINDOW_DAYS * 86400000);
  const row = await conn('estimate_second_look_sends').whereIn('status', ['claimed', 'sent'])
    .where((q) => { q.where('created_at', '>=', weekCutoff).orWhere('sent_at', '>=', weekCutoff); })
    .count('* as cnt').first();
  return Number(row?.cnt || 0);
}

async function hasSiblingSendTableHit(conn, otherSendTable, email, cutoff) {
  const col = SIBLING_TABLE_COL[otherSendTable];
  if (!col) return false;
  const hit = await conn(otherSendTable).whereIn('status', ['claimed', 'sent']).whereRaw(`LOWER(${col}) = ?`, [email])
    .where((q) => { q.where('created_at', '>=', cutoff).orWhere('sent_at', '>=', cutoff); })
    .first('id');
  return Boolean(hit);
}

// Fail-closed 14-day cross-queue marketing cooldown across sibling send tables and email_messages.
async function hasRecentCrossQueueMarketingEmail(conn, rawEmail, now = new Date(), {
  ownTemplates = [], otherSendTable = null, otherSendTables = null, cooldownDays = CROSS_QUEUE_COOLDOWN_DAYS,
} = {}) {
  const days = positiveNumber(cooldownDays);
  const email = normalizeEmail(rawEmail);
  if (!days || !email) return false;
  const cutoff = new Date(resolveClock(now).getTime() - days * 86400000);
  const siblingTables = Array.isArray(otherSendTables) ? otherSendTables : (otherSendTable ? [otherSendTable] : []);
  for (const tbl of siblingTables) {
    if (await hasSiblingSendTableHit(conn, tbl, email, cutoff)) return true;
  }
  const ownSet = new Set(Array.isArray(ownTemplates) ? ownTemplates : []);
  const otherTemplates = CROSS_QUEUE_EMAIL_TEMPLATES.filter((key) => !ownSet.has(key));
  if (!otherTemplates.length) return false;
  // Pair each row class to its authoritative timestamp so open/click updated_at bumps never restart old accepted rows.
  const msgHit = await conn('email_messages').whereIn('template_key', otherTemplates)
    .whereRaw('LOWER(TRIM(recipient_email_snapshot)) = ?', [email])
    .where((q) => {
      q.where((a) => { a.whereNotNull('sent_at').where('sent_at', '>=', cutoff); })
        .orWhere((u) => {
          u.whereNull('sent_at').whereRaw("LOWER(COALESCE(provider_handoff_phase, '')) = ?", ['started'])
            .whereRaw('COALESCE(updated_at, created_at) >= ?', [cutoff]);
        })
        .orWhere((f) => { f.whereNull('sent_at').whereIn('status', ACTIVE_EMAIL_STATUSES).where('created_at', '>=', cutoff); });
    }).first('id');
  return Boolean(msgHit);
}

function parseEstimateDataObj(rawData) {
  if (typeof rawData === 'string') {
    try { return JSON.parse(rawData); } catch { return null; }
  }
  return rawData && typeof rawData === 'object' && !Array.isArray(rawData) ? rawData : null;
}

const firstDefined = (...vals) => vals.find((v) => v !== undefined && v !== null);

function hasQuoteDiscount(data) {
  const fvd = firstDefined(data.firstVisitDiscount, data.result?.firstVisitDiscount);
  if (fvd && (typeof fvd !== 'object' || (fvd.enabled !== false && Math.max(positiveNumber(fvd.amount), positiveNumber(fvd.percent)) > 0))) return true;
  const op = data.operatorPriceAdjustment;
  if (op && typeof op === 'object' && (positiveNumber(op.value) > 0 || op.waiveSetupFee === true)) return true;
  return [
    data.manualDiscount, data.result?.manualDiscount, data.engineResult?.manualDiscount,
    data.engineInputs?.manualDiscount, data.engineRequest?.options?.manualDiscount,
  ].some(Boolean);
}

function buildLiveRepricePayload(rawData) {
  const data = parseEstimateDataObj(rawData);
  if (!data || data.proposal?.enabled === true) return null;
  if (hasQuoteDiscount(data)) return { discounted: true };
  const fresh = {};
  if (data.engineRequest && typeof data.engineRequest === 'object') fresh.engineRequest = JSON.parse(JSON.stringify(data.engineRequest));
  if (data.engineInputs && typeof data.engineInputs === 'object') {
    fresh.engineInputs = JSON.parse(JSON.stringify(data.engineInputs));
    delete fresh.engineInputs.fleaSizeBasisStamp;
    if (fresh.engineInputs.services?.pest) delete fresh.engineInputs.services.pest.version;
  }
  return (fresh.engineRequest || fresh.engineInputs) ? { data, fresh } : null;
}

function toValidCents(val) {
  if (val === null || val === undefined || val === '') return 0;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.round(num * 100) : null;
}

function sameCents(a, b) {
  const ca = toValidCents(a);
  const cb = toValidCents(b);
  return ca !== null && cb !== null && ca === cb;
}

function totalsMatchLive(saved, live) {
  return ['annualTotal', 'monthlyTotal', 'onetimeTotal'].every((k) => sameCents(saved?.[k], live?.[k]));
}

function firstYearTotalsMatch(savedData, liveResult) {
  const sRec = firstDefined(savedData?.result?.recurring, savedData?.result?.results?.recurring, {});
  const lRec = liveResult?.recurring || {};
  const sY1 = firstDefined(sRec.year1, savedData?.result?.year1Total, sRec.totalAnnual);
  const lY1 = firstDefined(lRec.year1, liveResult?.year1Total, lRec.totalAnnual);
  const sFirst = firstDefined(savedData?.result?.firstVisitTotal, sRec.firstVisitTotal, sRec.initialFee);
  const lFirst = firstDefined(liveResult?.firstVisitTotal, lRec.firstVisitTotal, lRec.initialFee);
  return sameCents(sY1, lY1) && sameCents(sFirst, lFirst);
}

function hasNonStandardPestOptions(pestCfg) {
  if (!pestCfg || typeof pestCfg !== 'object') return false;
  return [
    pestCfg.initialRoachPriceOverride, pestCfg.priceOverride, pestCfg.customPrice,
    pestCfg.overridePrice, pestCfg.initialFeeOverride, pestCfg.includeInitialRoach,
    pestCfg.roachActivity, pestCfg.hasRoachActivity, pestCfg.roachSeverity,
  ].some((v) => v !== undefined && v !== null && v !== false && v !== '');
}

function isStandardResidentialPestOnly(v1Input) {
  const { isCommercialProperty, normalizePropertyType, RESIDENTIAL_PROPERTY_TYPES } = require('./pricing-engine/commercial-helpers');
  if (isCommercialProperty(v1Input || {}, { services: v1Input?.services })) return false;
  const rawType = v1Input?.propertyType;
  if (rawType && !RESIDENTIAL_PROPERTY_TYPES.has(normalizePropertyType(rawType))) return false;
  const enabled = Object.entries(v1Input?.services || {})
    .filter(([, cfg]) => cfg === true || (cfg && typeof cfg === 'object' && cfg.enabled !== false))
    .map(([k]) => k);
  return enabled.length === 1 && enabled[0] === 'pest' && !hasNonStandardPestOptions(v1Input?.services?.pest);
}

function hasOnlyStandardPestLineItem(rawEngineResult) {
  const items = Array.isArray(rawEngineResult?.lineItems) ? rawEngineResult.lineItems : [];
  return items.length === 1 && items[0]?.service === 'pest_control' && !items[0]?.autoFiredFromRecurringPest;
}

function savedTotalsFromEstimate(est) {
  return { annualTotal: est.annual_total, monthlyTotal: est.monthly_total, onetimeTotal: est.onetime_total };
}

async function recomputeWithUnattendedSettings(fresh, opts) {
  const persistence = require('./admin-estimate-persistence');
  const pricingEngine = require('./pricing-engine');
  const dbBridge = require('./pricing-engine/db-bridge');
  const baseOpts = { database: opts?.database || db, replaySavedPricingKnobs: false, needsSync: () => false };
  let captured = null;
  try {
    await persistence.serverRecomputeFromEstimateData(fresh, {
      ...baseOpts, withTrustedCatalogPricing: opts?.withTrustedCatalogPricing,
      generateEstimate: (input) => { captured = input; throw Object.assign(new Error('capture'), { failClosed: true }); },
    });
  } catch (err) {
    if (!captured) throw err;
  }
  if (!captured) return { recomputed: false, reason: 'NO_INPUTS' };
  if (!isStandardResidentialPestOnly(captured)) return { recomputed: false, reason: 'UNSUPPORTED_AUTO_SERVICE' };
  if (opts?.recomputeFn) return opts.recomputeFn(fresh, opts);
  const priced = await dbBridge.withSettingsForUnattendedPrice(() => pricingEngine.generateEstimate(captured));
  if (priced?.priced !== true) return { recomputed: false, reason: `PRICING_SETTINGS_${priced?.reason || 'UNAVAILABLE'}`, infrastructureError: true };
  if (!hasOnlyStandardPestLineItem(priced.value)) return { recomputed: false, reason: 'UNSUPPORTED_AUTO_SERVICE' };
  return persistence.serverRecomputeFromEstimateData(fresh, {
    ...baseOpts, withTrustedCatalogPricing: async () => captured, generateEstimate: () => priced.value,
  });
}

function classifyPricingFailure(res, opts) {
  if (!res) return { ok: false, reason: 'price_unverifiable' };
  if (res.infrastructureError || res.reason === 'ENGINE_ERROR') {
    if (opts?.throwOnOutage) throw Object.assign(new Error('Second-Look live pricing unavailable'), { code: 'PRICING_OUTAGE' });
    return { ok: false, reason: 'pricing_outage', infrastructureError: true };
  }
  if (res.reason === 'UNSUPPORTED_AUTO_SERVICE') return { ok: false, reason: 'unsupported_auto_service' };
  if (res.rawEngineResult && !hasOnlyStandardPestLineItem(res.rawEngineResult)) return { ok: false, reason: 'unsupported_auto_service' };
  const live = res.recomputed ? res.serverTotals : null;
  if (!live || Math.max(positiveNumber(live.annualTotal), positiveNumber(live.onetimeTotal)) <= 0) return { ok: false, reason: 'price_unverifiable' };
  return null;
}

function isDeterministicPricingRejection(err) {
  return Boolean(err?.failClosed === true || (err?.statusCode >= 400 && err?.statusCode < 500));
}

// Verifies an expired quote's saved totals match CURRENT live DB-backed standard residential pest pricing.
async function verifySecondLookCurrentPricing(est, opts) {
  if (est?.pricing_authority !== 'SERVER') return { ok: false, reason: 'pricing_authority_required' };
  const built = buildLiveRepricePayload(est.estimate_data);
  if (!built) return { ok: false, reason: 'price_unverifiable' };
  if (built.discounted) return { ok: false, reason: 'discounted_quote' };
  let res;
  try { res = await recomputeWithUnattendedSettings(built.fresh, opts); } catch (err) {
    if (isDeterministicPricingRejection(err)) return { ok: false, reason: 'price_unverifiable' };
    res = { infrastructureError: true };
  }
  const failure = classifyPricingFailure(res, opts);
  if (failure) return failure;
  const blobTotals = require('./admin-estimate-persistence').deriveTotalsFromEstimateData(built.data);
  const matched = totalsMatchLive(savedTotalsFromEstimate(est), res.serverTotals)
    && totalsMatchLive(blobTotals, res.serverTotals)
    && firstYearTotalsMatch(built.data, res.serverResult);
  return matched ? { ok: true } : { ok: false, reason: 'price_outdated' };
}

function timestampMs(val) {
  if (val == null || val === '') return null;
  const ms = val instanceof Date ? val.getTime() : new Date(val).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function sameEstimatePricingSnapshot(a, b) {
  if (!a || !b || a.pricing_authority !== b.pricing_authority) return false;
  if (!totalsMatchLive(savedTotalsFromEstimate(a), savedTotalsFromEstimate(b))) return false;
  if (timestampMs(a.updated_at) !== timestampMs(b.updated_at)) return false;
  const aBuilt = buildLiveRepricePayload(a.estimate_data);
  const bBuilt = buildLiveRepricePayload(b.estimate_data);
  return Boolean(aBuilt?.fresh && bBuilt?.fresh && JSON.stringify(aBuilt.fresh) === JSON.stringify(bBuilt.fresh));
}

// Reuses lead-staleness.js::staleLeadScope so autonomous Win-Back skips leads with future callbacks,
// recent non-shared-phone activity, or recent quote-wizard repeats.
async function autoWinbackLeadQuietBlock(conn, lead, now, windowDays = 14) {
  const nextFollowUpMs = timestampMs(lead?.next_follow_up_at);
  const clock = resolveClock(now);
  if (nextFollowUpMs !== null && nextFollowUpMs > clock.getTime()) return 'active_follow_up';
  const cutoff = new Date(clock.getTime() - positiveNumber(windowDays || 14) * 86400000);
  const { staleLeadScope } = require('./lead-staleness');
  const quiet = await staleLeadScope(conn('leads').where('leads.id', lead.id), {
    now: clock, cutoff, excludeSoftDeleted: true,
  }).first('leads.id');
  return quiet ? null : 'active_follow_up';
}

// Bidirectional guard for onetime-plan-offer.js (reservations + provider handoffs) while GATE_FOLLOWUP_EMAILS_AUTO=true.
async function planOfferCrossQueueGuard(trx, email, now = new Date()) {
  if (followupEmailsAutoLive() !== true) return null;
  const hit = await hasRecentCrossQueueMarketingEmail(trx, email, now, {
    ownTemplates: ['nurture.plan_offer', 'nurture.plan_offer_reminder'],
    otherSendTables: ['estimate_second_look_sends', 'lead_followup_winback_sends'],
    cooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
  });
  return hit ? { reason: 'CROSS_QUEUE_COOLDOWN', retryable: true } : null;
}

function checkAutoSecondLookGates(requireAutoGate) {
  if (!requireAutoGate) return { ok: true };
  if (estimateSecondLookLive() !== true) return { ok: false, reason: 'second_look_gate_disabled' };
  if (followupEmailsAutoLive() !== true) return { ok: false, reason: 'auto_followup_gate_disabled' };
  return { ok: true };
}

async function lockWeeklySecondLookCap(trx, weeklyCap) {
  if (weeklyCap > 0 && typeof trx.raw === 'function') {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', ['estimate-second-look-weekly-cap']);
  }
}

async function checkSecondLookCrossQueue(conn, email, ctx, throwOnError) {
  if (!(ctx.crossQueueCooldownDays > 0)) return { ok: true };
  try {
    const recent = await hasRecentCrossQueueMarketingEmail(conn, email, ctx.clock || new Date(), {
      ownTemplates: ['estimate.second_look'],
      otherSendTable: 'lead_followup_winback_sends',
      cooldownDays: ctx.crossQueueCooldownDays,
    });
    return recent ? { ok: false, reason: 'cross_queue_cooldown' } : { ok: true };
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[estimate-second-look] cross-queue cooldown lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return { ok: false, reason: 'cross_queue_check_failed' };
  }
}

async function checkAutoSecondLookClaimGuards(trx, est, ctx, isCurrentPrice, precheckedEst) {
  const gateCheck = checkAutoSecondLookGates(ctx.requireAutoGate);
  if (!gateCheck.ok) return gateCheck;
  if (ctx.weeklyCap > 0 && await countWeeklySecondLookUsed(trx, ctx.clock) >= ctx.weeklyCap) return { ok: false, reason: 'weekly_cap_reached' };
  if (ctx.requireCurrentPrice) {
    if (!isCurrentPrice()) return { ok: false, reason: 'price_review_required' };
    if (!sameEstimatePricingSnapshot(precheckedEst, est)) return { ok: false, reason: 'estimate_modified_during_claim' };
  }
  return { ok: true };
}

function summarizeBatchCounts(res, extra) {
  return { ...extra, sent: Number(res?.sent || 0), skippedCount: Number(res?.skipped || 0), failed: Number(res?.failed || 0) };
}

async function runAutoSecondLook(conn, clock, deps, pinnedNow) {
  if (estimateSecondLookLive() !== true) return { skipped: 'queue_gate_off', sent: 0, skippedCount: 0, failed: 0 };
  const used = await countWeeklySecondLookUsed(conn, clock);
  const remaining = Math.max(0, MAX_WEEKLY_AUTO_SECOND_LOOK - used);
  if (remaining <= 0) return { skipped: 'weekly_cap_reached', weeklyUsed: used, sent: 0, skippedCount: 0, failed: 0 };

  const secondLook = deps.secondLook || require('./estimate-second-look');
  const listed = await secondLook.listSecondLookCandidates({
    limit: remaining, now: clock, onlyCurrentPrice: true, crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
  });
  const ids = (listed?.candidates || []).map((c) => c.estimateId).filter(Boolean).slice(0, remaining);
  if (!ids.length) return { skipped: 'no_candidates', weeklyUsed: used, sent: 0, skippedCount: 0, failed: 0 };

  const res = await secondLook.approveAndSendSecondLook({
    estimateIds: ids, performedBy: AUTO_SECOND_LOOK_ACTOR, now: pinnedNow,
    requireCurrentPrice: true, weeklyCap: MAX_WEEKLY_AUTO_SECOND_LOOK,
    crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS, requireAutoGate: true,
  });
  return summarizeBatchCounts(res, { batchKey: res?.batchKey || null, weeklyUsedBefore: used, attempted: ids.length });
}

async function runAutoWinback(conn, clock, deps, pinnedNow) {
  if (leadFollowupWinbackLive() !== true) return { skipped: 'queue_gate_off', sent: 0, skippedCount: 0, failed: 0 };
  const winback = deps.winback || require('./lead-followup-queue');
  const queue = await winback.getFollowUpQueue({
    now: clock, winbackLimit: winback.MAX_WINBACK_BATCH, conn,
    crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS, requireQuietLead: true,
  });
  const leadIds = (queue?.winback || []).map((item) => item.leadId).filter(Boolean);
  if (!leadIds.length) {
    const skipped = queue?.counts?.winbackWeeklyRemaining === 0 ? 'weekly_cap_reached' : 'no_candidates';
    return { skipped, sent: 0, skippedCount: 0, failed: 0 };
  }

  const res = await winback.approveAndSendWinback({
    leadIds, actor: AUTO_WINBACK_ACTOR, now: pinnedNow, conn,
    crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS, requireAutoGate: true,
  });
  return summarizeBatchCounts(res, { attempted: leadIds.length });
}

async function runGuardedPass(label, fn, errors) {
  try {
    return await fn();
  } catch (err) {
    const code = err?.code || err?.name || 'error';
    logger.error(`[followup-emails-auto] ${label} pass failed: ${code}`);
    errors.push(`${label}:${code}`);
    return null;
  }
}

async function runWeeklyAutoFollowupEmails({ now = null, conn = db, deps = {} } = {}) {
  if (followupEmailsAutoLive() !== true) return { ok: true, skipped: 'gate_off', secondLook: null, winback: null };
  const clock = resolveClock(now);
  if (isClosedCompanyHoliday(clock)) return { ok: true, skipped: 'company_holiday', secondLook: null, winback: null };
  const pinnedNow = now != null ? clock : undefined;
  const errors = [];
  const secondLookResult = await runGuardedPass('second_look', () => runAutoSecondLook(conn, clock, deps, pinnedNow), errors);
  const winbackResult = followupEmailsAutoLive() === true
    ? await runGuardedPass('winback', () => runAutoWinback(conn, clock, deps, pinnedNow), errors)
    : { skipped: 'gate_off', sent: 0, skippedCount: 0, failed: 0 };
  if (secondLookResult?.failed > 0) errors.push(`second_look:failed_${secondLookResult.failed}`);
  if (winbackResult?.failed > 0) errors.push(`winback:failed_${winbackResult.failed}`);
  if (errors.length) {
    const err = new Error(`followup-emails-auto partial failure (${errors.join(', ')})`);
    err.secondLook = secondLookResult;
    err.winback = winbackResult;
    throw err;
  }
  return { ok: true, secondLook: secondLookResult, winback: winbackResult };
}

async function runAutoFollowupEmailsTick({ now = null, runExclusiveFn = runExclusive, runWeeklyFn = runWeeklyAutoFollowupEmails } = {}) {
  if (followupEmailsAutoLive() !== true) return { ok: true, skipped: 'gate_off' };
  const explicitNow = now != null;
  const clock = resolveClock(now);
  if (!isAutoFollowupWeekday(clock)) return { ok: true, skipped: 'not_scheduled_day' };
  if (isClosedCompanyHoliday(clock)) return { ok: true, skipped: 'company_holiday' };
  return runExclusiveFn('followup-emails-auto-weekly', async () => {
    const res = await runWeeklyFn(explicitNow ? { now } : {});
    logger.info(`[followup-emails-auto] weekly run: secondLook=${res?.secondLook?.sent || 0}, winback=${res?.winback?.sent || 0}`);
    return res;
  });
}

module.exports = {
  MAX_WEEKLY_AUTO_SECOND_LOOK, WEEKLY_WINDOW_DAYS, CROSS_QUEUE_COOLDOWN_DAYS, CLOSED_HOLIDAY_KEYS,
  CROSS_QUEUE_EMAIL_TEMPLATES, ACTIVE_EMAIL_STATUSES, AUTO_SECOND_LOOK_ACTOR, AUTO_WINBACK_ACTOR,
  positiveNumber, isAutoFollowupWeekday, isClosedCompanyHoliday, countWeeklySecondLookUsed, hasRecentCrossQueueMarketingEmail,
  planOfferCrossQueueGuard, checkAutoSecondLookGates, autoWinbackLeadQuietBlock,
  verifySecondLookCurrentPricing, sameEstimatePricingSnapshot,
  lockWeeklySecondLookCap, checkSecondLookCrossQueue, checkAutoSecondLookClaimGuards,
  runWeeklyAutoFollowupEmails, runAutoFollowupEmailsTick,
};
